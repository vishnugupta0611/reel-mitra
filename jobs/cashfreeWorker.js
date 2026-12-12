const db = require("../config/db");
const { Cashfree } = require("../config/cashfree");

async function claim(table, id) {
  const { rows } = await db.query(`UPDATE ${table} SET status='processing', attempts=attempts+1, updated_at=CURRENT_TIMESTAMP WHERE id=$1 AND status IN ('queued','requested','retry') RETURNING *`, [id]);
  return rows[0] || null;
}

async function processSplits() {
  const { rows } = await db.query("SELECT * FROM cashfree_split_jobs WHERE status IN ('queued','retry') AND next_attempt_at <= CURRENT_TIMESTAMP ORDER BY created_at LIMIT 10");
  for (const item of rows) {
    const job = await claim("cashfree_split_jobs", item.id); if (!job) continue;
    try {
      const result = await Cashfree.splitAfterPayment(job.cashfree_order_id, { split: [{ vendor_id: job.vendor_id, percentage: 80 }], disable_split: true });
      await db.query("UPDATE cashfree_split_jobs SET status='completed', cashfree_response=$1, updated_at=CURRENT_TIMESTAMP WHERE id=$2", [result, job.id]);
    } catch (error) {
      await db.query("UPDATE cashfree_split_jobs SET status=CASE WHEN attempts >= 8 THEN 'failed' ELSE 'retry' END, last_error=$1, next_attempt_at=CURRENT_TIMESTAMP + INTERVAL '5 minutes', updated_at=CURRENT_TIMESTAMP WHERE id=$2", [error.message, job.id]);
    }
  }
}

async function processRefunds() {
  const { rows } = await db.query("SELECT r.*, p.razorpay_order_id FROM cashfree_refunds r JOIN payments p ON p.id=r.payment_id WHERE r.status IN ('requested','retry') AND r.next_attempt_at <= CURRENT_TIMESTAMP ORDER BY r.created_at LIMIT 10");
  for (const item of rows) {
    const refund = await claim("cashfree_refunds", item.id); if (!refund) continue;
    try {
      const result = await Cashfree.refund(item.razorpay_order_id, { refund_amount: Number(refund.amount), refund_id: refund.refund_id, refund_note: "ReelMitra order refund" });
      await db.query("UPDATE cashfree_refunds SET status='submitted', provider_response=$1 WHERE id=$2", [result, refund.id]);
    } catch (error) {
      await db.query("UPDATE cashfree_refunds SET status=CASE WHEN attempts >= 8 THEN 'failed' ELSE 'retry' END, provider_response=$1, next_attempt_at=CURRENT_TIMESTAMP + INTERVAL '5 minutes' WHERE id=$2", [{ error: error.message }, refund.id]);
    }
  }
}

function startCashfreeWorker() { setInterval(() => Promise.allSettled([processSplits(), processRefunds()]), 15000); }
module.exports = { startCashfreeWorker, processSplits, processRefunds };
