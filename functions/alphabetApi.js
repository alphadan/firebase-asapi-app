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

// === ENDPOINT: Read Documents (Generic) ===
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
    res.json({ success: true, count: snapshot.docs.length, data: snapshot.docs.map(d => ({id: d.id, ...d.data()})) });
  } catch (error) {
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

// === ENDPOINT: Product Reviews (SEO & ISO DATE FIX) ===
app.get("/readProductReviews", async (req, res) => {
  let { prodcode } = req.query;
  if (prodcode) prodcode = decodeURIComponent(prodcode).trim();
  if (!prodcode) return res.status(400).json({ error: "prodcode required" });

  try {
    const snapshot = await db.collection("reviews")
      .where("reviewpageid", "==", prodcode)
      .orderBy("reviewid", "desc").get();

    const all_data = snapshot.docs.map((doc) => {
      const data = doc.data();
      return {
        id: doc.id,
        ...data,
        // FORCE ISO 8601 FORMAT
        reviewcreatedate: new Date(data.reviewcreatedate || Date.now()).toISOString()
      };
    });

    const total_reviews = all_data.length;
    const num_good = all_data.filter(r => Number(r.reviewoverallrating) >= 4).length;
    const totalSum = all_data.reduce((sum, r) => sum + Number(r.reviewoverallrating || 0), 0);

    res.json({
      success: true,
      prodcode,
      total_reviews,
      num_good,
      average_rating: total_reviews > 0 ? (totalSum / total_reviews).toFixed(1) : "0.0",
      full_list: all_data,
      display_list: all_data.slice(0, 24)
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/", (req, res) => res.json({ message: "Ready" }));

export default app;
