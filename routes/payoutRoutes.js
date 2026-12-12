const express = require("express");
const router = express.Router();
const PayoutController = require("../controllers/payoutController");
const PaymentController = require("../controllers/paymentController");
const { authenticate, requireRole } = require("../middlewares/authMiddleware");
const multer = require("multer");
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

// Public Cashfree Easy Split webhook
router.post("/webhook", PaymentController.handleWebhook);

// Logged-in editor withdrawal endpoints
router.use(authenticate, requireRole("editor", "admin"));
router.post("/vendors", PayoutController.createCashfreeVendor);
router.post("/vendors/documents", upload.single("file"), PayoutController.uploadCashfreeDocument);
router.get("/vendors/status", PayoutController.syncCashfreeVendor);
router.get("/vendors/settlements", PayoutController.listCashfreeSettlements);
router.post("/withdraw", PayoutController.withdraw);
router.get("/", PayoutController.listMyPayouts);
router.post("/:id/sync", PayoutController.syncPayoutStatus);

module.exports = router;
