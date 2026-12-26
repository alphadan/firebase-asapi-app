// functions/alphabetApi.js
import express from "express";
import cors from "cors";
import admin from "firebase-admin";
import { getFirestore } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import { defineSecret } from "firebase-functions/params";
import { getApps, initializeApp } from "firebase-admin/app";

if (getApps().length === 0) {
  initializeApp();
}
const db = getFirestore();
const SHOPPERAPPROVED_TOKEN = defineSecret("SHOPPERAPPROVED_TOKEN");
const app = express();

// CORS CONFIG
const allowedOrigins = [
  "http://localhost:3000",
  "http://localhost:5173",
  "https://fir-asapi.web.app",
  "https://www.alphabetsigns.com",
];

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error("Not allowed by CORS"));
    }
  },
  methods: ["GET", "POST"],
  allowedHeaders: ["Content-Type"],
}));

app.use(express.json());

// === ENDPOINT: Fetch & Insert Reviews ===
app.post("/fetchAndInsertReviews", async (req, res) => {
  const { from, to } = req.body;
  const token = SHOPPERAPPROVED_TOKEN.value();

  if (!from || !to) return res.status(400).json({ error: "Dates required" });

  try {
    const urls = [
      `https://api.shopperapproved.com/reviews/23071?token=${token}&from=${from}&to=${to}&xml=false`,
      `https://api.shopperapproved.com/products/reviews/23071?token=${token}&from=${from}&to=${to}&xml=false`
    ];

    const responses = await Promise.all(urls.map(url => fetch(url)));
    const [orderRaw, productRaw] = await Promise.all(responses.map(r => r.json()));
    
    const orderEntries = Object.entries(orderRaw);
    const productEntries = Object.entries(productRaw);

    if ((orderEntries.length + productEntries.length) > 490) {
      return res.status(413).json({ error: "Too many reviews for one batch." });
    }

    const statsRef = db.collection("reviewstats").doc("XeMc8VdY9hdiBqX5kLjJ");
    const snap = await statsRef.get();
    let currentCount = snap.exists ? (snap.data()?.reviewscount || 0) : 0;

    const batch = db.batch();
    const processedOrderIds = new Set();

    const processEntries = (entries, type) => {
      for (const [key, review] of entries) {
        const orderId = (review.order_id || "").toString().trim();
        if (type === "order" && orderId && processedOrderIds.has(orderId)) continue;
        if (!review.comments?.trim() && !review.heading?.trim()) continue;

        currentCount++;
        if (orderId) processedOrderIds.add(orderId);

        batch.set(db.collection("reviews").doc(), {
          reviewid: currentCount.toString(),
          reviewindex: currentCount,
          reviewmerchantreviewid: key.toString(),
          reviewnickname: ((name) => {
            const original = name || "Anonymous";
            const parts = original.trim().split(/\s+/);
            const first = parts[0].charAt(0).toUpperCase() + parts[0].slice(1).toLowerCase();
            return parts.length > 1 ? `${first} ${parts[parts.length - 1].charAt(0).toUpperCase()}` : first;
          })(review.display_name).substring(0, 30),
          revieworderid: orderId.substring(0, 50),
          reviewcreatedate: new Date(review.review_date || review.date || Date.now()).toISOString().split("T")[0],
          reviewpageid: (review.product_id || review.productId || "").toString().substring(0, 50),
          reviewoverallrating: Math.min(Math.max(Number(review.rating ?? review.star ?? 5), 0), 5),
          reviewcomments: (review.comments || "").substring(0, 2000),
          reviewheadline: (review.heading || review.comments || "").substring(0, 200),
          reviewstatus: "Approved",
          reviewconfirmstatus: "Verified Buyer",
          reviewresponse: null,
          reviewtype: type, 
        });
      }
    };

    processEntries(productEntries, "product");
    processEntries(orderEntries, "order");

    batch.set(statsRef, {
      reviewscount: currentCount,
      lastquerydate: to,
      lastupdated: new Date().toISOString().split("T")[0],
    }, { merge: true });

    await batch.commit();
    res.json({ success: true, total: currentCount });
  } catch (error) {
    logger.error("Fetch Error", error);
    res.status(500).json({ error: "Failed to fetch reviews" });
  }
});

// === ENDPOINT: Read Documents ===
app.get("/readDocuments", async (req, res) => {
  const { folder, field, value } = req.query;
  if (!folder) return res.status(400).json({ error: "folder required" });
  try {
    let query = db.collection(folder);
    if (field && value !== undefined) {
      const queryValue = value && !isNaN(value) ? Number(value) : value;
      query = query.where(field, "==", queryValue);
    }
    const snapshot = await query.get();
    res.json({ 
      success: true, 
      count: snapshot.docs.length, 
      data: snapshot.docs.map(d => ({id: d.id, ...d.data()})) 
    });
  } catch (error) {
    logger.error(`Read error in ${folder}`, error);
    res.status(500).json({ error: "Read failed" });
  }
});

// === ENDPOINT: Product Summary ===
app.get("/prodSummary", async (req, res) => {
  const { productcode } = req.query;
  const token = SHOPPERAPPROVED_TOKEN.value();
  try {
    const response = await fetch(`https://api.shopperapproved.com/aggregates/products/23071/${productcode}?token=${token}&xml=false`);
    const data = await response.json();
    res.json({
      total_reviews: data.product_totals?.total_reviews || 0,
      average_rating: parseFloat(data.product_totals?.average_rating || 0).toFixed(1),
    });
  } catch (error) {
    res.status(500).json({ error: "Summary failed" });
  }
});

// === ENDPOINT: Read Product Reviews (Full DB Count logic) ===
app.get("/readProductReviews", async (req, res) => {
  let { prodcode } = req.query;
  const sortParam = String(req.query.sort || req.query.SORT || "desc").toLowerCase();

  if (prodcode) prodcode = decodeURIComponent(prodcode).trim();
  if (!prodcode) return res.status(400).json({ error: "prodcode required" });

  try {
    const reviewsRef = db.collection("reviews");
    const baseQuery = reviewsRef.where("reviewpageid", "==", prodcode);
    const sortDir = (sortParam === "asc") ? "asc" : "desc";

    // 1. Fetch DATA (24 newest) and ALL COUNTS in parallel for maximum speed
    // We check for both Numbers and Strings to handle legacy database entries
    const [dataSnapshot, totalSnap, n4Snap, n5Snap, s4Snap, s5Snap] = await Promise.all([
      baseQuery.orderBy("reviewindex", sortDir).limit(24).get(),
      baseQuery.count().get(),
      baseQuery.where("reviewoverallrating", "==", 4).count().get(),   // Number 4
      baseQuery.where("reviewoverallrating", "==", 5).count().get(),   // Number 5
      baseQuery.where("reviewoverallrating", "==", "4").count().get(), // String "4"
      baseQuery.where("reviewoverallrating", "==", "5").count().get()  // String "5"
    ]);

    const total_database_count = totalSnap.data().count;
    const total_good_count = 
        n4Snap.data().count + n5Snap.data().count + 
        s4Snap.data().count + s5Snap.data().count;

    // 2. Map data with full ISO dates and clean ratings/headlines for SEO
    const reviews_list = dataSnapshot.docs.map((doc) => {
      const data = doc.data();
      let dateObj;
      try {
        dateObj = new Date(data.reviewcreatedate || Date.now());
        if (isNaN(dateObj.getTime())) dateObj = new Date();
      } catch (e) {
        dateObj = new Date();
      }

      return {
        id: doc.id,
        ...data,
        // Standardize for SEO
        reviewcreatedate: dateObj.toISOString(), 
        reviewoverallrating: Number(data.reviewoverallrating || 5),
        reviewheadline: (data.reviewheadline && data.reviewheadline.length > 2) 
          ? data.reviewheadline 
          : (data.reviewcomments ? data.reviewcomments.substring(0, 60) + '...' : 'Verified Review')
      };
    });

    // 3. Calculate average based on the total counts if possible, 
    // but for simplicity here we use the sample or assume DB stats
    const totalSum = reviews_list.reduce((sum, r) => sum + r.reviewoverallrating, 0);
    const average_rating = reviews_list.length > 0 ? Number((totalSum / reviews_list.length).toFixed(1)) : 0;

    res.set("Cache-Control", "public, max-age=3600, s-maxage=3600");

    res.json({
      success: true,
      prodcode,
      total_reviews: total_database_count, // Whole database
      num_good: total_good_count,          // Whole database (4+ stars)
      average_rating,                      // Sample average
      reviews: reviews_list                // Latest 24 items
    });

  } catch (error) {
    logger.error("Product Review API Error", error);
    res.status(500).json({ error: error.message });
  }
});

app.get("/", (req, res) => res.json({ message: "Ready" }));

export default app;
