const OrderModel = require("../models/orderModel");
const db = require("../config/db");
const PaymentModel = require("../models/paymentModel");
const PayoutModel = require("../models/payoutModel");
const PayoutAccountModel = require("../models/payoutAccountModel");
const { Cashfree, verifyWebhookSignature } = require("../config/cashfree");

function isUuid(val) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val || "");
}

function wrapRazorpayError(err, fallback = "Razorpay request failed") {
  if (err instanceof Error) return err;
  const msg = err?.error?.description || err?.description || fallback;
  const wrapped = new Error(msg);
  wrapped.statusCode = err?.statusCode || 502;
  return wrapped;
}

const PaymentController = {
  async splitStatus(req, res, next) {
    try {
      const order = await OrderModel.findById(req.params.order_id);
      if (!order || (order.client_id !== req.user.id && order.editor_user_id !== req.user.id && req.user.role !== "admin")) return res.status(404).json({ error: "Order not found" });
      const payment = await PaymentModel.findCapturedByOrderId(order.id);
      if (!payment) return res.status(404).json({ error: "No captured payment for order" });
      const split = await Cashfree.fetchSplit(payment.razorpay_order_id);
      return res.json({ order_id: order.id, split });
    } catch (e) { next(e); }
  },
  async queueSplit(req, res, next) {
    try { const order = await OrderModel.findById(req.body.order_id); if (!order || (order.client_id !== req.user.id && req.user.role !== "admin")) return res.status(404).json({ error: "Order not found" }); const payment = await PaymentModel.findCapturedByOrderId(order.id); if (!payment) return res.status(409).json({ error: "Payment must be captured before splitting" }); const account = await PayoutAccountModel.findCashfreeByEditorId(order.editor_id); if (!account || account.cashfree_vendor_status !== "ACTIVE") return res.status(409).json({ error: "Editor Cashfree vendor is not ACTIVE" }); if (Date.now() - new Date(payment.paid_at || payment.created_at).getTime() < 120000) return res.status(409).json({ error: "Cashfree requires two minutes after payment before splitting" }); const job = await PaymentModel.queueCashfreeSplit({ orderId: order.id, cashfreeOrderId: payment.razorpay_order_id, vendorId: account.cashfree_vendor_id }); return res.status(202).json({ message: "Split queued for Cashfree processing", job }); } catch (e) { next(e); }
  },
  async queueRefund(req, res, next) {
    try { const order = await OrderModel.findById(req.body.order_id); if (!order || (order.client_id !== req.user.id && req.user.role !== "admin")) return res.status(404).json({ error: "Order not found" }); const payment = await PaymentModel.findCapturedByOrderId(order.id); if (!payment) return res.status(409).json({ error: "Only captured payments can be refunded" }); const amount = Number(req.body.refund_amount || payment.amount); if (!Number.isFinite(amount) || amount <= 0 || amount > Number(payment.amount)) return res.status(400).json({ error: "Invalid refund amount" }); const refundId = String(req.body.refund_id || `refund_${order.id}_${Date.now()}`); const record = await PaymentModel.createRefundAtomically({ orderId: order.id, paymentId: payment.id, refundId, amount, capturedAmount: payment.amount }); return res.status(202).json({ message: "Refund queued for Cashfree processing", refund: record }); } catch (e) { next(e); }
  },
  /** Create a Cashfree Payment Gateway order using the DB-saved amount. */
  async createOrder(req, res, next) {
    try {
      const { order_id } = req.body;
      if (!order_id || !isUuid(order_id)) {
        return res.status(400).json({ error: "Valid order_id is required" });
      }

      const order = await OrderModel.findById(order_id);
      if (!order) {
        return res.status(404).json({ error: "Order not found" });
      }

      if (order.client_id !== req.user.id && req.user.role !== "admin") {
        return res.status(403).json({ error: "Only the order's client can initiate payment" });
      }

      const existingCaptured = await PaymentModel.findCapturedByOrderId(order.id);
      if (existingCaptured) {
        return res.status(409).json({ error: "Order has already been paid" });
      }

      if (!["pending", "pending_editor_review", "accepted", "payment_pending"].includes(order.status)) {
        return res.status(400).json({ error: `Cannot pay for order in '${order.status}' status` });
      }

      // Use saved amount from order (never trust frontend amount)
      const orderAmount = Number(order.amount ?? order.agreed_price ?? order.budget ?? 0);
      if (!Number.isFinite(orderAmount) || orderAmount <= 0) {
        return res.status(400).json({ error: "Order does not have a valid payable amount" });
      }

      const amountPaise = Math.round(orderAmount * 100);
      const currency = (order.currency || "INR").trim().toUpperCase();

      const cashfreeOrderId = `reelmitra_${order.id.replace(/-/g, "").slice(0, 24)}`;
      const cfOrder = await Cashfree.createOrder({
        order_id: cashfreeOrderId,
        order_amount: orderAmount,
        order_currency: currency,
        customer_details: {
          customer_id: order.client_id,
          customer_name: `${order.client_first_name || "Client"} ${order.client_last_name || ""}`.trim(),
          customer_email: order.client_email,
        },
        order_meta: {
          return_url: process.env.CASHFREE_RETURN_URL,
          notify_url: process.env.CASHFREE_NOTIFY_URL,
        },
      });

      const payment = await PaymentModel.create({
        orderId: order.id,
        payerId: req.user.id,
        razorpayOrderId: cfOrder.order_id || cashfreeOrderId,
        amount: orderAmount,
        currency,
        platformFee: Number(order.platform_fee || 0),
        editorAmount: Number(order.editor_amount || orderAmount),
        status: "created",
      });

      return res.status(201).json({
        message: "Cashfree order created",
        cashfree_order: cfOrder,
        payment_session_id: cfOrder.payment_session_id,
        payment,
      });
    } catch (error) {
      next(error);
    }
  },

  /**
   * Never trust frontend payment success. Verify payment status server-side with Cashfree.
   */
  async verifyPayment(req, res, next) {
    try {
      const { order_id } = req.body;

      if (!order_id) return res.status(400).json({ error: "order_id is required" });
      const paymentRecord = await PaymentModel.findByRazorpayOrderId(order_id);
      if (!paymentRecord) {
        return res.status(404).json({ error: "Payment record not found" });
      }

      if (paymentRecord.payer_id !== req.user.id && req.user.role !== "admin") {
        return res.status(403).json({ error: "Unauthorized access to this payment" });
      }

      const payments = await Cashfree.fetchPayments(order_id);
      const successful = payments.find((p) => p.payment_status === "SUCCESS");
      if (!successful) {
        return res.status(400).json({
          error: "Payment is not successful yet",
        });
      }

      const result = await PaymentModel.markCapturedAndCreateEarning({
        razorpayOrderId: order_id,
        razorpayPaymentId: successful.cf_payment_id || successful.payment_id || null,
        paymentMethod: successful.payment_group || null,
        paidAt: successful.payment_completion_time ? new Date(successful.payment_completion_time) : new Date(),
      });

      return res.json({
        message: result.alreadyCaptured
          ? "Payment already verified and captured"
          : "Payment verified and captured successfully",
        payment: result.payment,
        earning: result.earning,
      });
    } catch (error) {
      next(error);
    }
  },

  /**
   * Unified Razorpay Payment Gateway + RazorpayX Webhook Handler
   * Verifies x-razorpay-signature against raw JSON body and handles events idempotently.
   */
  async handleWebhook(req, res, next) {
    try {
      const signature = req.headers["x-webhook-signature"] || req.headers["x-cashfree-signature"];
      const timestamp = req.headers["x-webhook-timestamp"];
      const isValid = verifyWebhookSignature(req.rawBody, signature, timestamp);

      if (!isValid) {
        return res.status(400).json({ error: "Invalid webhook signature" });
      }

      const event = req.body?.type || req.body?.event || req.body?.event_name;
      const payload = req.body?.payload || {};

      // Cashfree webhook payloads differ by product/version; normalize the common order/refund/split fields.
      const orderId = req.body?.order_id || payload.order?.order_id || payload.payment?.order_id || payload.refund?.order_id || payload.split?.order_id;
      if (orderId && /payment|order/i.test(event || "")) {
        const payments = await Cashfree.fetchPayments(orderId).catch(() => []);
        const success = payments.find((p) => p.payment_status === "SUCCESS");
        if (success) {
          const existing = await PaymentModel.findByRazorpayOrderId(orderId);
          if (existing) await PaymentModel.markCapturedAndCreateEarning({ razorpayOrderId: orderId, razorpayPaymentId: success.cf_payment_id || success.payment_id, paymentMethod: success.payment_group || null, paidAt: new Date() });
        }
      }
      if (orderId && /split|settlement/i.test(event || "")) {
        await PaymentModel.updateSplitByCashfreeOrder(orderId, /fail|reject/i.test(event) ? "failed" : "completed", req.body);
      }
      if (orderId && /refund/i.test(event || "")) {
        const refundId = req.body?.refund_id || payload.refund?.refund_id;
        if (refundId) await db.query("UPDATE cashfree_refunds SET status=$1, provider_response=$2 WHERE refund_id=$3", [/fail|reject/i.test(event) ? "failed" : "processed", req.body, refundId]);
      }

      if (event === "payment.captured") {
        const entity = payload.payment?.entity;
        if (entity?.order_id && entity?.id) {
          const existing = await PaymentModel.findByRazorpayOrderId(entity.order_id);
          if (existing) {
            await PaymentModel.markCapturedAndCreateEarning({
              razorpayOrderId: entity.order_id,
              razorpayPaymentId: entity.id,
              paymentMethod: entity.method || null,
              paidAt: entity.created_at ? new Date(entity.created_at * 1000) : new Date(),
            });
          }
        }
      } else if (event === "payment.failed") {
        const entity = payload.payment?.entity;
        if (entity?.order_id) {
          await PaymentModel.markFailed({
            razorpayOrderId: entity.order_id,
            razorpayPaymentId: entity.id || null,
          });
        }
      } else if (event === "refund.processed" || event === "payment.refunded") {
        const refundEntity = payload.refund?.entity;
        const paymentEntity = payload.payment?.entity;
        const rzpPaymentId = refundEntity?.payment_id || paymentEntity?.id;
        if (rzpPaymentId) {
          await PaymentModel.markRefunded({ razorpayPaymentId: rzpPaymentId });
        }
      } else if (
        [
          "payout.queued",
          "payout.pending",
          "payout.processing",
          "payout.processed",
          "payout.failed",
          "payout.reversed",
          "payout.rejected",
        ].includes(event)
      ) {
        const entity = payload.payout?.entity;
        if (entity?.id) {
          const status = entity.status || event.split(".")[1];
          const failureReason =
            entity.status_details?.description ||
            entity.status_details?.reason ||
            entity.error?.description ||
            null;

          await PayoutModel.applyStatusUpdate({
            razorpayPayoutId: entity.id,
            fallbackId: isUuid(entity.reference_id) ? entity.reference_id : null,
            status,
            utr: entity.utr || null,
            failureReason,
          });
        }
      } else if (
        event === "fund_account.validation.completed" ||
        event === "fund_account.validation.failed"
      ) {
        const entity =
          payload["fund_account.validation"]?.entity || payload.fund_account_validation?.entity;
        if (entity?.id) {
          const results = entity.results || entity.validation_results || {};
          const failureReason =
            entity.error?.description ||
            entity.status_details?.description ||
            results.details ||
            null;

          await PayoutAccountModel.applyValidationResult({
            razorpayValidationId: entity.id,
            fallbackId: isUuid(entity.notes?.payout_account_id)
              ? entity.notes.payout_account_id
              : null,
            validationStatus: entity.status || (event.endsWith(".failed") ? "failed" : "completed"),
            resultAccountStatus: results.account_status || null,
            registeredName: results.registered_name || null,
            failureReason,
          });
        }
      }

      return res.json({ status: "ok", event: event || null });
    } catch (error) {
      next(error);
    }
  },
};

module.exports = PaymentController;
