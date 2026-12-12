const cashfree = window.Cashfree ? Cashfree({ mode: "sandbox" }) : null;
let paymentSessionId = null;
let currentRole = null;

const $ = (id) => document.getElementById(id);
const output = (id, value) => { $(id).textContent = typeof value === "string" ? value : JSON.stringify(value, null, 2); };
const authHeaders = () => {
  const raw = $("token").value.trim();
  return { "Content-Type": "application/json", Authorization: raw ? (raw.startsWith("Bearer ") ? raw : `Bearer ${raw}`) : "" };
};
async function login(role) {
  try {
    const email = $(role + "Email").value.trim();
    const password = $(role + "Password").value;
    const data = await api("/auth/login", { method: "POST", body: JSON.stringify({ email, password }) });
    currentRole = role;
    $("token").value = data.token;
    $("loadEditor").disabled = role !== "editor";
    $("loadEarnings").disabled = role !== "editor";
    output("loginOutput", data);
  } catch (e) { output("loginOutput", e.message); }
}
$("clientLoginBtn").onclick = () => login("client");
$("editorLoginBtn").onclick = () => login("editor");
$("loadEditor").onclick = async () => { try { output("editorOutput", await api("/editor/profile")); } catch (e) { output("editorOutput", e.message); } };
$("loadEarnings").onclick = async () => { try { output("editorOutput", await api("/editor/wallet")); } catch (e) { output("editorOutput", e.message); } };
document.querySelectorAll(".tab").forEach((button) => button.onclick = () => {
  document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
  document.querySelectorAll(".tabPanel").forEach((p) => p.classList.add("hidden"));
  button.classList.add("active"); $(button.dataset.tab).classList.remove("hidden");
});
async function api(path, options = {}) {
  const response = await fetch(`${$("baseUrl").value.replace(/\/$/, "")}${path}`, { ...options, headers: { ...authHeaders(), ...(options.headers || {}) } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${response.status}: ${body.error || body.message || JSON.stringify(body)}`);
  return body;
}

$("createOrder").onclick = async () => {
  try {
    const data = await api("/orders", { method: "POST", body: JSON.stringify({
      editor_id: $("editorId").value.trim(), category_id: $("categoryId").value.trim(),
      title: $("title").value.trim(), brief: $("brief").value.trim(),
      requested_deadline: $("deadline").value, amount: Number($("amount").value), currency: "INR"
    }) });
    $("orderId").value = data.order.id;
    output("orderOutput", data);
  } catch (e) { output("orderOutput", e.message); }
};

$("createPayment").onclick = async () => {
  try {
    const data = await api("/payments/create-order", { method: "POST", body: JSON.stringify({ order_id: $("orderId").value.trim() }) });
    paymentSessionId = data.payment_session_id;
    $("openCheckout").disabled = !paymentSessionId;
    $("verifyPayment").disabled = !paymentSessionId;
    $("queueSplit").disabled = !paymentSessionId;
    $("queueRefund").disabled = !paymentSessionId;
    output("paymentOutput", data);
  } catch (e) { output("paymentOutput", e.message); }
};

$("queueSplit").onclick = async () => { try { output("paymentOutput", await api("/payments/split", { method: "POST", body: JSON.stringify({ order_id: $("orderId").value.trim() }) })); } catch (e) { output("paymentOutput", e.message); } };
$("queueRefund").onclick = async () => { try { output("paymentOutput", await api("/payments/refund", { method: "POST", body: JSON.stringify({ order_id: $("orderId").value.trim() }) })); } catch (e) { output("paymentOutput", e.message); } };

$("openCheckout").onclick = async () => {
  if (!cashfree || !paymentSessionId) return output("paymentOutput", "Cashfree SDK or payment session is missing");
  try { await cashfree.checkout({ paymentSessionId, redirectTarget: "_modal" }); }
  catch (e) { output("paymentOutput", e.message || e); }
};

$("verifyPayment").onclick = async () => {
  try { output("paymentOutput", await api("/payments/verify", { method: "POST", body: JSON.stringify({ order_id: $("orderId").value.trim() }) })); }
  catch (e) { output("paymentOutput", e.message); }
};

$("loadOrder").onclick = async () => {
  try { output("statusOutput", await api(`/orders/${$("orderId").value.trim()}`)); }
  catch (e) { output("statusOutput", e.message); }
};

$("deadline").value = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
