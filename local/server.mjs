// Run the whole app on your laptop without AWS:   npm run local
// Then open http://localhost:3000  (login owner/owner1234  or  staff/staff1234)
// DynamoDB, S3, SQS and SNS are replaced by in-memory stand-ins, so it also works offline
// (a backup demo if the internet fails during the presentation).
import http from "node:http";
import { handler, processImport } from "../src/index.mjs";
import { setClient } from "../src/lib/db.mjs";
import { setTestVerifier } from "../src/lib/auth.mjs";
import { setSnsClient } from "../src/lib/summary.mjs";
import { useLocalBucket } from "../src/lib/storage.mjs";
import { setTextractStub, SAMPLE_REGISTER_LINES } from "../src/lib/ocr.mjs";
import { sensorFromMessage } from "../src/index.mjs";
import { memoryDynamo, memorySns, fakeVerify, USERS } from "./mock.mjs";

process.env.TABLE_NAME = "local";
process.env.TOPIC_ARN = "local-topic";
setClient(memoryDynamo());
setTestVerifier(fakeVerify);
const sns = memorySns();
setSnsClient(sns);
const bucket = new Map();
useLocalBucket(bucket);
setTextractStub(async () => SAMPLE_REGISTER_LINES);   // offline: no Textract, return the sample register's text

const PORT = process.env.PORT || 3000;
http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const url = new URL(req.url, "http://x");
  const body = Buffer.concat(chunks).toString();
  let out;
  if (url.pathname === "/local-upload" && req.method === "PUT") {
    // Stand-in for: browser → S3 → (S3 event) → SQS → import Lambda
    const key = url.searchParams.get("key");
    bucket.set(key, body);
    const pumpId = key.split("/")[1];
    if (key.startsWith("uploads/")) setTimeout(() => processImport(pumpId, key).catch((e) => console.error(e)), 400);
    out = { statusCode: 200, headers: {}, body: "" };
  } else if (url.pathname === "/local-download") {
    const text = bucket.get(url.searchParams.get("key"));
    out = text === undefined ? { statusCode: 404, body: "not found" } : { statusCode: 200, headers: { "content-type": "text/csv", "content-disposition": "attachment" }, body: text };
  } else if (url.pathname === "/local-iot" && req.method === "POST") {
    // Stand-in for: device → AWS IoT Core (MQTT) → topic rule → SensorFunction
    const m = JSON.parse(body || "{}");
    await sensorFromMessage(m);
    out = { statusCode: 200, headers: { "content-type": "application/json" }, body: "{\"ok\":true}" };
  } else if (url.pathname === "/api/login" || url.pathname === "/api/refresh") {
    const b = JSON.parse(body || "{}");
    const u = USERS[b.username];
    out = u && u.password === b.password
      ? { statusCode: 200, body: JSON.stringify({ idToken: "user:" + b.username, refreshToken: "user:" + b.username }) }
      : url.pathname === "/api/refresh"
        ? { statusCode: 200, body: JSON.stringify({ idToken: b.refreshToken }) }
        : { statusCode: 401, body: JSON.stringify({ error: "Wrong username or password" }) };
    out.headers = { "content-type": "application/json" };
  } else {
    out = await handler({
      rawPath: url.pathname,
      requestContext: { http: { method: req.method } },
      queryStringParameters: Object.fromEntries(url.searchParams),
      headers: req.headers,
      body
    });
  }
  res.writeHead(out.statusCode, out.headers || {});
  res.end(out.isBase64Encoded ? Buffer.from(out.body, "base64") : out.body);
}).listen(PORT, () => console.log(`FuelCloud (offline mode) on http://localhost:${PORT}  — login owner/owner1234 or staff/staff1234`));
