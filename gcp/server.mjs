// FuelCloud on Google Cloud: one container on Cloud Run (serverless, scales 0 → N).
//   Firestore        – database (same single-table design as DynamoDB)
//   Cloud Storage    – statement uploads, register photos, monthly reports (signed URLs)
//   Pub/Sub          – event bus: upload events, shift events, IoT sensor readings, owner alerts (+ dead-letter topic)
//   Cloud Scheduler  – nightly summary 9 PM IST, monthly report
//   Cloud Vision     – OCR of the handwritten register photo
//   Secret Manager   – token signing key, users, task token
//   Cloud Build + Artifact Registry – builds this container from source on every deploy
//   Cloud Logging / Monitoring – logs, uptime check
// Everything is created by scripts/deploy-gcp.sh.
import http from "node:http";
import { Firestore, Timestamp } from "@google-cloud/firestore";
import { Storage } from "@google-cloud/storage";
import { PubSub } from "@google-cloud/pubsub";
import { firestoreDoc, gcsBackend, pubsubNotifier, visionReader, tokenService } from "./adapters.mjs";
import { handler, processImport, sensorFromMessage, streamAlerts, dailySummary, monthlyReport } from "../src/index.mjs";
import { setClient } from "../src/lib/db.mjs";
import { setTestVerifier } from "../src/lib/auth.mjs";
import { setSnsClient } from "../src/lib/summary.mjs";
import { useStorageBackend } from "../src/lib/storage.mjs";
import { setTextractStub } from "../src/lib/ocr.mjs";

const env = (k) => { if (!process.env[k]) { console.error(`Missing environment variable ${k}`); process.exit(1); } return process.env[k]; };
const BUCKET = env("BUCKET_NAME");
const TASK_TOKEN = env("TASK_TOKEN");
const SHIFTS_TOPIC = process.env.SHIFTS_TOPIC || "fuelcloud-shifts";
process.env.CLOUD = "gcp";
process.env.TABLE_NAME = "firestore";
process.env.TOPIC_ARN = process.env.ALERTS_TOPIC || "fuelcloud-alerts";

const pubsub = new PubSub();
const firestore = new Firestore({ ignoreUndefinedProperties: true });
const storage = new Storage();

// New shift saved → event on Pub/Sub (like DynamoDB Streams) → /tasks/shift-alert checks the cash difference.
setClient(firestoreDoc(firestore, {
  Timestamp,
  onPut: (item) => item.kind === "SHIFT" && item.by !== "demo"
    ? pubsub.topic(SHIFTS_TOPIC).publishMessage({ json: item }) : null
}));
useStorageBackend(gcsBackend(storage.bucket(BUCKET)));
setSnsClient(pubsubNotifier(pubsub, process.env.TOPIC_ARN));
let vision = null;
setTextractStub(async (key) => {
  if (!vision) { const { ImageAnnotatorClient } = await import("@google-cloud/vision"); vision = new ImageAnnotatorClient(); }
  return visionReader(vision, BUCKET)(key);
});

let users = {};
try { users = JSON.parse(env("USERS_JSON")); } catch { console.error("USERS_JSON secret is not valid JSON"); }
const tokens = tokenService(env("JWT_SECRET"), users);
setTestVerifier((t) => tokens.verify(t));

const reply = (statusCode, obj) => ({ statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(obj) });
const pubsubData = (body) => { const m = JSON.parse(body || "{}").message || {}; return { attributes: m.attributes || {}, data: m.data ? JSON.parse(Buffer.from(m.data, "base64").toString()) : {} }; };

// Background jobs: called by Pub/Sub push subscriptions and Cloud Scheduler, protected by a secret token.
// A non-2xx answer makes Pub/Sub retry (with backoff), and after 5 tries the message goes to the dead-letter topic.
const tasks = {
  "/tasks/import": async (body) => {
    const { attributes: a } = pubsubData(body);
    const key = a.objectId || "";
    const m = key.match(/^uploads\/([^/]+)\//);
    if (a.eventType && a.eventType !== "OBJECT_FINALIZE") return { skipped: a.eventType };
    if (!m) return { skipped: key };
    const r = await processImport(m[1], key);
    console.log(JSON.stringify({ import: key, status: r.status, rows: r.rows, flagged: r.flagged }));
    return { status: r.status };
  },
  "/tasks/sensor": async (body) => sensorFromMessage(pubsubData(body).data),
  "/tasks/shift-alert": async (body) => {
    const { marshall } = await import("@aws-sdk/util-dynamodb");
    const item = pubsubData(body).data;
    await streamAlerts({ Records: [{ dynamodb: { NewImage: marshall(item, { removeUndefinedValues: true }) } }] });
    return { ok: true };
  },
  "/tasks/daily-summary": async () => ({ results: await dailySummary() }),
  "/tasks/monthly-report": async () => ({ results: await monthlyReport() })
};

const PORT = process.env.PORT || 8080;
http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const url = new URL(req.url, "http://x");
  const body = Buffer.concat(chunks).toString();
  let out;
  try {
    if (tasks[url.pathname] && req.method === "POST") {
      if ((req.headers["x-task-token"] || url.searchParams.get("token")) !== TASK_TOKEN) out = reply(403, { error: "forbidden" });
      else out = reply(200, await tasks[url.pathname](body));
    } else if (url.pathname === "/api/login" && req.method === "POST") {
      const b = JSON.parse(body || "{}");
      const t = tokens.login(String(b.username || "").trim(), String(b.password || ""));
      out = t ? reply(200, t) : reply(401, { error: "Wrong username or password" });
    } else if (url.pathname === "/api/refresh" && req.method === "POST") {
      try { out = reply(200, tokens.refresh(JSON.parse(body || "{}").refreshToken)); } catch { out = reply(401, { error: "Session expired, please log in again" }); }
    } else if (url.pathname === "/api/new-password") {
      out = reply(400, { error: "Not used on Google Cloud" });
    } else {
      out = await handler({
        rawPath: url.pathname,
        requestContext: { http: { method: req.method } },
        queryStringParameters: Object.fromEntries(url.searchParams),
        headers: req.headers,
        body
      });
    }
  } catch (err) {
    console.error(JSON.stringify({ path: url.pathname, error: err.message, stack: err.stack }));
    out = reply(500, { error: "Something went wrong" });
  }
  res.writeHead(out.statusCode, out.headers || {});
  res.end(out.isBase64Encoded ? Buffer.from(out.body, "base64") : out.body);
}).listen(PORT, () => console.log(JSON.stringify({ msg: "FuelCloud on Cloud Run", port: PORT, bucket: BUCKET })));
