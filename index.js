/**
 * Servidor PIX — Sensi FF
 * Roda em host GRÁTIS (Render/Railway). Não precisa do plano Blaze do Firebase.
 *
 * Env:
 *   MP_ACCESS_TOKEN          — token Mercado Pago
 *   FIREBASE_SERVICE_ACCOUNT — JSON da conta de serviço (string)
 *   PORT                     — automático no Render
 */
const express = require("express");
const admin = require("firebase-admin");
const { MercadoPagoConfig, Payment } = require("mercadopago");

const MP_ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN;
if (!MP_ACCESS_TOKEN) {
  console.error("Defina MP_ACCESS_TOKEN nas variáveis de ambiente do Render");
  process.exit(1);
}

function initFirebase() {
  if (admin.apps.length) return;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (raw) {
    const cred = JSON.parse(raw);
    admin.initializeApp({
      credential: admin.credential.cert(cred),
    });
    return;
  }
  // Local: arquivo serviceAccount.json na pasta server/
  try {
    // eslint-disable-next-line import/no-dynamic-require, global-require
    const cred = require("./serviceAccount.json");
    admin.initializeApp({
      credential: admin.credential.cert(cred),
    });
  } catch (e) {
    console.error(
      "Falta FIREBASE_SERVICE_ACCOUNT ou arquivo serviceAccount.json"
    );
    throw e;
  }
}

initFirebase();
const db = admin.firestore();

const PLANS = {
  monthly: { amount: 10.0, title: "Sensi FF VIP Mensal", days: 30 },
  lifetime: { amount: 200.0, title: "Sensi FF VIP Permanente", days: null },
};

function mpClient() {
  return new MercadoPagoConfig({ accessToken: MP_ACCESS_TOKEN });
}

async function requireUid(req) {
  const h = req.headers.authorization || "";
  const m = h.match(/^Bearer (.+)$/i);
  if (!m) throw new Error("Sem token de login");
  const decoded = await admin.auth().verifyIdToken(m[1]);
  return decoded.uid;
}

function cors(req, res) {
  res.set("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") {
    res.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.status(204).send("");
    return true;
  }
  return false;
}

async function liberarVip(order) {
  const plan = PLANS[order.planId];
  if (!plan) throw new Error("Plano inválido");

  const userRef = db.collection("users").doc(order.uid);
  const now = Date.now();
  let expiresAtMillis = null;
  if (plan.days) {
    const cur = await userRef.get();
    const curExp = (cur.exists && cur.data().expiresAtMillis) || 0;
    const base = Math.max(now, curExp);
    expiresAtMillis = base + plan.days * 24 * 60 * 60 * 1000;
  }

  await userRef.set(
    {
      plan: order.planId,
      expiresAtMillis: order.planId === "lifetime" ? null : expiresAtMillis,
      adsRemoved: true,
      vipUnlocked: true,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
}

const app = express();
app.use(express.json({ limit: "1mb" }));

app.get("/", (_req, res) => {
  res.json({ ok: true, service: "sensiff-pix" });
});

/** POST /createPixPayment */
app.post("/createPixPayment", async (req, res) => {
  if (cors(req, res)) return;
  try {
    const uid = await requireUid(req);
    const planId = (req.body && req.body.planId) || "";
    const plan = PLANS[planId];
    if (!plan) return res.status(400).json({ error: "planId inválido" });

    const orderRef = db.collection("orders").doc();
    const orderId = orderRef.id;

    await orderRef.set({
      uid,
      planId,
      status: "pending",
      amount: plan.amount,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    const payment = new Payment(mpClient());
    const result = await payment.create({
      body: {
        transaction_amount: plan.amount,
        description: plan.title,
        payment_method_id: "pix",
        payer: {
          email: (await admin.auth().getUser(uid)).email || "vip@sensiff.app",
        },
        external_reference: orderId,
        metadata: { uid, planId, orderId },
      },
    });

    const tx =
      (result.point_of_interaction &&
        result.point_of_interaction.transaction_data) ||
      {};

    await orderRef.update({
      mpPaymentId: String(result.id),
      status: result.status || "pending",
    });

    return res.json({
      orderId,
      amount: plan.amount,
      pixCopyPaste: tx.qr_code || null,
      qrCodeBase64: tx.qr_code_base64 || null,
      message:
        "QR Code gerado. Abra o app do seu banco, pague o PIX e depois toque em Pagamento concluído.",
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: String(e.message || e) });
  }
});

app.options("/createPixPayment", (req, res) => {
  cors(req, res);
});

/** POST /checkPixPayment */
app.post("/checkPixPayment", async (req, res) => {
  if (cors(req, res)) return;
  try {
    const uid = await requireUid(req);
    const orderId = (req.body && req.body.orderId) || "";
    if (!orderId) {
      return res.status(400).json({ paid: false, message: "Pedido inválido" });
    }

    const orderRef = db.collection("orders").doc(orderId);
    const orderSnap = await orderRef.get();
    if (!orderSnap.exists) {
      return res.json({ paid: false, message: "Pedido não encontrado." });
    }
    const order = orderSnap.data();
    if (order.uid !== uid) {
      return res
        .status(403)
        .json({ paid: false, message: "Pedido de outra conta." });
    }

    if (order.status === "paid") {
      return res.json({
        paid: true,
        message: "Pagamento já confirmado! VIP liberado.",
        planId: order.planId,
      });
    }

    const mpId = order.mpPaymentId;
    if (!mpId) {
      return res.json({ paid: false, message: "Pagamento ainda não gerado." });
    }

    const payment = new Payment(mpClient());
    const info = await payment.get({ id: mpId });
    const status = info && info.status;

    if (status === "approved") {
      await liberarVip(order);
      await orderRef.update({
        status: "paid",
        paidAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      return res.json({
        paid: true,
        message: "Pagamento confirmado! Benefícios VIP desbloqueados.",
        planId: order.planId,
      });
    }

    let msg =
      "Pagamento ainda não concluído. Pague o PIX no banco e tente de novo.";
    if (status === "rejected" || status === "cancelled") {
      msg = "Este PIX foi cancelado/recusado. Gere um novo pagamento.";
    } else if (status === "in_process" || status === "pending") {
      msg =
        "Ainda não recebemos o PIX. Confira no banco e toque de novo em Pagamento concluído.";
    }

    return res.json({
      paid: false,
      message: msg,
      status: status || "unknown",
    });
  } catch (e) {
    console.error(e);
    return res
      .status(500)
      .json({ paid: false, message: String(e.message || e) });
  }
});

app.options("/checkPixPayment", (req, res) => {
  cors(req, res);
});

/** Webhook Mercado Pago */
app.all("/mpWebhook", async (req, res) => {
  try {
    const paymentId =
      (req.query && req.query["data.id"]) ||
      (req.body && req.body.data && req.body.data.id) ||
      (req.body && req.body.id);

    if (!paymentId) return res.status(200).send("ignored");

    const payment = new Payment(mpClient());
    const info = await payment.get({ id: paymentId });
    if (!info || info.status !== "approved") {
      return res.status(200).send("not approved");
    }

    const orderId = info.external_reference;
    if (!orderId) return res.status(200).send("no order");

    const orderRef = db.collection("orders").doc(orderId);
    const orderSnap = await orderRef.get();
    if (!orderSnap.exists) return res.status(200).send("order missing");
    const order = orderSnap.data();
    if (order.status === "paid") return res.status(200).send("already");

    await liberarVip(order);
    await orderRef.update({
      status: "paid",
      paidAt: admin.firestore.FieldValue.serverTimestamp(),
      mpPaymentId: String(paymentId),
    });

    return res.status(200).send("ok");
  } catch (e) {
    console.error(e);
    return res.status(500).send("error");
  }
});

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => {
  console.log(`Sensi FF PIX server on :${port}`);
});
