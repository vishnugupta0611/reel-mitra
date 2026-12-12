const crypto = require("crypto");

const env = String(process.env.CASHFREE_ENV || "sandbox").toLowerCase();
const baseUrl = process.env.CASHFREE_BASE_URL ||
  (env === "production" ? "https://api.cashfree.com/pg" : "https://sandbox.cashfree.com/pg");
const apiVersion = process.env.CASHFREE_API_VERSION || "2025-01-01";

function isCashfreeConfigured() {
  return Boolean(process.env.CASHFREE_APP_ID && process.env.CASHFREE_SECRET_KEY);
}

async function cashfreeRequest(method, path, body) {
  if (!isCashfreeConfigured()) {
    const error = new Error("Cashfree credentials are not configured in .env");
    error.statusCode = 503;
    throw error;
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      "x-client-id": process.env.CASHFREE_APP_ID,
      "x-client-secret": process.env.CASHFREE_SECRET_KEY,
      "x-api-version": apiVersion,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!response.ok) {
    const error = new Error(data.message || data.error_description || `Cashfree API failed (${response.status})`);
    error.statusCode = response.status >= 500 ? 502 : response.status;
    error.cashfreeError = data;
    throw error;
  }
  return data;
}

function verifyWebhookSignature(rawBody, signature, timestamp) {
  const secret = process.env.CASHFREE_SECRET_KEY;
  if (!secret || !rawBody || !signature || !timestamp) return false;
  const expected = crypto.createHmac("sha256", secret)
    .update(`${timestamp}${rawBody}`)
    .digest("base64");
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(signature)));
}

const Cashfree = {
  createOrder: (payload) => cashfreeRequest("POST", "/orders", payload),
  fetchOrder: (orderId) => cashfreeRequest("GET", `/orders/${encodeURIComponent(orderId)}`),
  fetchPayments: (orderId) => cashfreeRequest("GET", `/orders/${encodeURIComponent(orderId)}/payments`),
  splitAfterPayment: (orderId, payload) => cashfreeRequest("POST", `/easy-split/orders/${encodeURIComponent(orderId)}/split`, payload),
  fetchSplit: (orderId) => cashfreeRequest("GET", `/easy-split/orders/${encodeURIComponent(orderId)}`),
  fetchVendorSettlements: (vendorId) => cashfreeRequest("GET", `/easy-split/vendors/${encodeURIComponent(vendorId)}/settlements`),
  createVendor: (payload) => cashfreeRequest("POST", "/easy-split/vendors", payload),
  fetchVendor: (vendorId) => cashfreeRequest("GET", `/easy-split/vendors/${encodeURIComponent(vendorId)}`),
  async uploadVendorDocument(vendorId, { docType, docValue, file, filename, contentType }) {
    if (!isCashfreeConfigured()) throw Object.assign(new Error("Cashfree credentials are not configured in .env"), { statusCode: 503 });
    const form = new FormData();
    form.append("doc_type", docType);
    if (docValue) form.append("doc_value", docValue);
    if (file) form.append("file", new Blob([file], { type: contentType || "application/octet-stream" }), filename || "document");
    const response = await fetch(`${baseUrl}/easy-split/vendor-docs/${encodeURIComponent(vendorId)}`, {
      method: "POST",
      headers: { "x-client-id": process.env.CASHFREE_APP_ID, "x-client-secret": process.env.CASHFREE_SECRET_KEY, "x-api-version": apiVersion, Accept: "application/json" },
      body: form,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(data.message || `Cashfree document upload failed (${response.status})`), { statusCode: response.status, cashfreeError: data });
    return data;
  },
};

module.exports = { Cashfree, cashfreeRequest, verifyWebhookSignature, isCashfreeConfigured, env, apiVersion };
