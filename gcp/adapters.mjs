// Google Cloud adapters. The app's business code (src/) is cloud-neutral: it talks to a
// small set of interfaces (key-value store, object storage, notifications, OCR, token check).
// On AWS those are DynamoDB, S3, SNS, Textract and Cognito; here they are
// Firestore, Cloud Storage, Pub/Sub, Cloud Vision and our own signed tokens (secret in Secret Manager).
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

// ------------------------------------------------------------------ Firestore (NoSQL document database)
// Same single-table design as DynamoDB: one document per item, grouped by partition (one per pump):
//   partitions/{PUMP#pump1}/items/{SHIFT#2026-12-01#ab12cd34}
// The app sends DynamoDB-style Get/Put/Delete/Query commands; this turns them into Firestore calls.
// Firestore cannot store arrays inside arrays (e.g. dip charts), so non-scalar fields are kept as JSON text.
const enc = (s) => encodeURIComponent(String(s)).replace(/\./g, "%2E");
const isScalar = (v) => v === null || ["string", "number", "boolean"].includes(typeof v);

function toDoc(item, Timestamp) {
  const out = {}, json = [];
  for (const [k, v] of Object.entries(item)) {
    if (v === undefined) continue;
    if (isScalar(v)) out[k] = v; else { out[k] = JSON.stringify(v); json.push(k); }
  }
  if (json.length) out._json = json;
  if (typeof item.ttl === "number" && Timestamp) out.expireAt = Timestamp.fromMillis(item.ttl * 1000); // Firestore TTL policy deletes it
  return out;
}
function fromDoc(d) {
  if (!d) return undefined;
  const { _json = [], expireAt: _e, ...rest } = d;
  for (const k of _json) rest[k] = JSON.parse(rest[k]);
  return rest;
}

export function firestoreDoc(db, { Timestamp, onPut } = {}) {
  const items = (pk) => db.collection("partitions").doc(enc(pk)).collection("items");
  return {
    async send(cmd) {
      const n = cmd.constructor.name, i = cmd.input;
      if (n === "GetCommand") return { Item: fromDoc((await items(i.Key.pk).doc(enc(i.Key.sk)).get()).data()) };
      if (n === "PutCommand") {
        await items(i.Item.pk).doc(enc(i.Item.sk)).set(toDoc(i.Item, Timestamp));
        if (onPut) Promise.resolve(onPut(i.Item)).catch((e) => console.error("onPut failed", e));
        return {};
      }
      if (n === "DeleteCommand") { await items(i.Key.pk).doc(enc(i.Key.sk)).delete(); return {}; }
      if (n === "QueryCommand") {
        const v = i.ExpressionAttributeValues;
        const [lo, hi, hiOp] = v[":p"] !== undefined ? [v[":p"], v[":p"] + "￿", "<"] : [v[":a"], v[":b"], "<="];
        const snap = await items(v[":pk"]).where("sk", ">=", lo).where("sk", hiOp, hi).orderBy("sk").get();
        return { Items: snap.docs.map((d) => fromDoc(d.data())) };
      }
      throw new Error("firestore adapter: unsupported " + n);
    }
  };
}

// ------------------------------------------------------------------ Cloud Storage (object storage)
// Browser uploads/downloads go straight to the bucket with short-lived V4 signed URLs.
export function gcsBackend(bucket) {
  return {
    async uploadUrl(key, contentType = "text/csv") {
      const [url] = await bucket.file(key).getSignedUrl({ version: "v4", action: "write", expires: Date.now() + 5 * 60e3, contentType });
      return url;
    },
    async downloadUrl(key, seconds = 7 * 24 * 3600) {
      const [url] = await bucket.file(key).getSignedUrl({ version: "v4", action: "read", expires: Date.now() + Math.min(seconds, 7 * 24 * 3600) * 1000 });
      return url;
    },
    async getText(key) { const [buf] = await bucket.file(key).download(); return buf.toString("utf-8"); },
    async putText(key, text, contentType) { await bucket.file(key).save(text, { contentType, resumable: false }); }
  };
}

// ------------------------------------------------------------------ Pub/Sub (publish–subscribe messaging)
// The app "publishes an alert"; on GCP the alert goes to a Pub/Sub topic (subscribers: alerts pull subscription).
export function pubsubNotifier(pubsub, topicName) {
  const topic = pubsub.topic(topicName);
  return {
    async send(cmd) {
      const { Subject: subject, Message: message } = cmd.input;
      const id = await topic.publishMessage({ json: { subject, message, at: new Date().toISOString() }, attributes: { subject: String(subject).slice(0, 200) } });
      console.log(JSON.stringify({ alert: subject, pubsubMessageId: id }));
      return { MessageId: id };
    }
  };
}

// ------------------------------------------------------------------ Cloud Vision (OCR of the register photo)
// Rebuilds text lines from Vision's words/symbols (using its detected spaces and line breaks),
// with each line's position on the page, the same shape Textract's LINE blocks give.
const BREAK_SPACE = new Set(["SPACE", "SURE_SPACE", 1, 2]);
const BREAK_LINE = new Set(["EOL_SURE_SPACE", "LINE_BREAK", "HYPHEN", 3, 4, 5]);
export function visionReader(client, bucketName) {
  return async (key) => {
    const [r] = await client.documentTextDetection(`gs://${bucketName}/${key}`);
    if (r.error?.message) throw new Error(r.error.message);
    return visionLines(r.fullTextAnnotation);
  };
}
export function visionLines(ann) {
  const page = ann?.pages?.[0];
  if (!page) return [];
  const W = page.width || 1, H = page.height || 1;
  const out = [];
  let cur = null;
  const flush = () => {
    if (cur && cur.text.trim()) {
      out.push({ text: cur.text.trim(), conf: Math.round(Math.min(...cur.confs) * 100), top: cur.y0 / H, left: cur.x0 / W, height: (cur.y1 - cur.y0) / H });
    }
    cur = null;
  };
  for (const b of page.blocks || []) for (const p of b.paragraphs || []) {
    for (const w of p.words || []) {
      const vs = w.boundingBox?.vertices || [];
      const xs = vs.map((v) => v.x || 0), ys = vs.map((v) => v.y || 0);
      cur ??= { text: "", confs: [], x0: Infinity, y0: Infinity, y1: -Infinity };
      cur.x0 = Math.min(cur.x0, ...xs); cur.y0 = Math.min(cur.y0, ...ys); cur.y1 = Math.max(cur.y1, ...ys);
      cur.confs.push(w.confidence ?? 0.9);
      let endLine = false;
      for (const s of w.symbols || []) {
        cur.text += s.text;
        const br = s.property?.detectedBreak?.type;
        if (BREAK_SPACE.has(br)) cur.text += " ";
        if (BREAK_LINE.has(br)) endLine = true;
      }
      if (endLine) flush();
    }
    flush();
  }
  return out;
}

// ------------------------------------------------------------------ Login (users + signing key in Secret Manager)
// Users secret (JSON): { "owner": { "role": "owner", "pumpId": "pump1", "salt": "...", "hash": "..." }, ... }
// Passwords are stored only as scrypt hashes. Tokens are HMAC-SHA256 signed (JWT format), 12 h validity.
export function hashPassword(password, salt = randomBytes(16).toString("hex")) {
  return { salt, hash: scryptSync(String(password), salt, 32).toString("hex") };
}

const b64u = (b) => Buffer.from(b).toString("base64url");
export function tokenService(secret, users) {
  const sign = (claims, seconds) => {
    const head = b64u(JSON.stringify({ alg: "HS256", typ: "JWT" }));
    const body = b64u(JSON.stringify({ ...claims, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + seconds }));
    return `${head}.${body}.${createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url")}`;
  };
  const verifyRaw = (token) => {
    const [head, body, sig] = String(token).split(".");
    if (!sig) throw new Error("bad token");
    const good = createHmac("sha256", secret).update(`${head}.${body}`).digest();
    const got = Buffer.from(sig, "base64url");
    if (got.length !== good.length || !timingSafeEqual(got, good)) throw new Error("bad signature");
    const c = JSON.parse(Buffer.from(body, "base64url").toString());
    if (!c.exp || c.exp < Date.now() / 1000) throw new Error("expired");
    return c;
  };
  const idToken = (username) => {
    const u = users[username];
    return sign({ typ: "id", "cognito:username": username, "cognito:groups": [u.role], "custom:pumpId": u.pumpId }, 12 * 3600);
  };
  return {
    login(username, password) {
      const u = users[username];
      if (!u) return null;
      const { hash } = hashPassword(password, u.salt);
      if (!timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(u.hash, "hex"))) return null;
      return { idToken: idToken(username), refreshToken: sign({ typ: "refresh", sub: username }, 30 * 86400), expiresIn: 12 * 3600 };
    },
    refresh(refreshToken) {
      const c = verifyRaw(refreshToken);
      if (c.typ !== "refresh" || !users[c.sub]) throw new Error("bad refresh token");
      return { idToken: idToken(c.sub), expiresIn: 12 * 3600 };
    },
    // Same claim names as Cognito, so the app's role / pump checks work unchanged.
    async verify(token) {
      const c = verifyRaw(token);
      if (c.typ !== "id") throw new Error("not an id token");
      return c;
    }
  };
}
