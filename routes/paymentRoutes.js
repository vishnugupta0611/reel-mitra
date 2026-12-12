const express = require("express");
const router = express.Router();
const PaymentController = require("../controllers/paymentController");
const { authenticate } = require("../middlewares/authMiddleware");

// Public Cashfree webhook (secured via Cashfree signature headers)
router.post("/webhook", PaymentController.handleWebhook);

// Client payment routes
router.post("/create-order", authenticate, PaymentController.createOrder);
router.post("/verify", authenticate, PaymentController.verifyPayment);
router.post("/split", authenticate, PaymentController.queueSplit);
router.post("/refund", authenticate, PaymentController.queueRefund);
router.get("/:order_id/split-status", authenticate, PaymentController.splitStatus);

module.exports = router;
