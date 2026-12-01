// Google Cloud adapters, tested against small in-memory stand-ins of the Firestore / Storage / Pub/Sub APIs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { firestoreDoc, gcsBackend, pubsubNotifier, tokenService, hashPassword, visionLines } from "../gcp/adapters.mjs";
import { handler, processImport, todayIST } from "../src/index.mjs";
import { setClient } from "../src/lib/db.mjs";
import { setTestVerifier } from "../src/lib/auth.mjs";
import { setSnsClient } from "../src/lib/summary.mjs";
import { useStorageBackend, useLocalBucket } from "../src/lib/storage.mjs";
import { parseRegister } from "../src/lib/ocr.mjs";
import { DEFAULT_SETTINGS } from "../src/lib/recon.mjs";

// Minimal Firestore: collection().doc().collection().doc().get/set/delete, where(>=,<,<=).orderBy().get()
function fakeFirestore() {
  const docs = new Map();             // path → data
  const col = (path) => ({
    doc: (id) => {
      const p = `${path}/${id}`;
      if (id.includes("/")) throw new Error("bad doc id " + id);
      return {
        collection: (c) => col(`${p}/${c}`),
        get: async () => ({ exists: docs.has(p), data: () => (docs.has(p) ? structuredClone(docs.get(p)) : undefined) }),
        set: async (d) => {
          for (const v of Object.values(d)) if (Array.isArray(v) && v.some(Array.isArray)) throw new Error("Firestore: nested arrays are not supported");
          if (Object.values(d).includes(undefined)) throw new Error("undefined value");
          docs.set(p, structuredClone(d));
        },
        delete: async () => { docs.delete(p); }
      };
    },
    where(field, op, val, filters = []) { return query(path, [...filters, [field, op, val]]); }
  });
  const query = (path, filters) => ({
    where: (f, o, v) => query(path, [...filters, [f, o, v]]),
    orderBy: (f) => ({
      get: async () => {
        const ops = { ">=": (a, b) => a >= b, "<": (a, b) => a < b, "<=": (a, b) => a <= b };
        const rows = [...docs].filter(([p]) => p.startsWith(path + "/") && !p.slice(path.length + 1).includes("/"))
          .map(([, d]) => d).filter((d) => filters.every(([ff, o, v]) => ops[o](d[ff], v)))
          .sort((a, b) => (a[f] < b[f] ? -1 : 1));
        return { docs: rows.map((d) => ({ data: () => structuredClone(d) })) };
      }
    })
  });
  return { docs, collection: col };
}
const fakeTimestamp = { fromMillis: (ms) => ({ seconds: Math.floor(ms / 1000) }) };

test("GCP: Firestore adapter runs the whole app (demo, dashboard, forecast, offers, dip charts)", async () => {
  process.env.TABLE_NAME = "firestore";
  const fs = fakeFirestore();
  const puts = [];
  setClient(firestoreDoc(fs, { Timestamp: fakeTimestamp, onPut: (i) => puts.push(i.kind) }));
  const sent = [];
  setSnsClient({ send: async (c) => { sent.push(c.input); return { MessageId: "m" }; } });
  const users = { owner: { role: "owner", pumpId: "pump1", ...hashPassword("pw-owner") }, staff1: { role: "staff", pumpId: "pump1", ...hashPassword("pw-staff") } };
  const tok = tokenService("secret-123", users);
  setTestVerifier((t) => tok.verify(t));
  const owner = tok.login("owner", "pw-owner").idToken, staff = tok.login("staff1", "pw-staff").idToken;
  const call = (method, path, token, body, q) => handler({
    rawPath: path, requestContext: { http: { method } }, queryStringParameters: q,
    headers: token ? { authorization: "Bearer " + token } : {}, body: body ? JSON.stringify(body) : undefined
  }).then((r) => ({ status: r.statusCode, data: (r.headers["content-type"] || "").includes("json") ? JSON.parse(r.body) : r.body }));

  assert.equal((await call("GET", "/api/me", staff)).data.role, "staff");
  assert.equal((await call("GET", "/api/dashboard", staff)).status, 401);
  assert.equal((await call("POST", "/api/demo-seed", owner)).status, 201);
  assert.ok(puts.includes("SHIFT"));
  const dash = await call("GET", "/api/dashboard", owner);
  assert.equal(dash.status, 200); assert.ok(dash.data.alerts.length >= 2);
  const f = await call("GET", "/api/forecast", owner);
  assert.ok(f.data.enoughData); assert.equal(f.data.totals.length, 4);
  assert.equal((await call("GET", "/api/business", owner)).status, 200);
  const offers = await call("GET", "/api/offers", owner);
  assert.ok(offers.data.offers.length >= 1);
  // settings with a dip chart (arrays inside arrays) survive the round trip
  const me = (await call("GET", "/api/me", owner)).data;
  const tanks = me.settings.tanks.map((t, i) => (i === 0 ? { ...t, dipChart: "0,0\n100,7000\n200,15000" } : t));
  assert.equal((await call("PUT", "/api/settings", owner, { ...me.settings, tanks })).status, 200);
  const back = (await call("GET", "/api/me", owner)).data.settings.tanks[0].dipChart;
  assert.deepEqual(back[1], [100, 7000]);
  // stored as one document per item under the pump's partition
  assert.ok([...fs.docs.keys()].some((k) => k.startsWith("partitions/PUMP%23pump1/items/SHIFT%23")));
  const entries = await call("GET", "/api/entries", owner, null, { date: todayIST() });
  const sk = entries.data.shifts[0]?.sk;
  if (sk) assert.equal((await call("DELETE", "/api/entries", owner, null, { sk })).status, 200);
});

test("GCP: tokens — wrong password, tampering, refresh", () => {
  const users = { owner: { role: "owner", pumpId: "p9", ...hashPassword("good") } };
  const t = tokenService("k", users);
  assert.equal(t.login("owner", "bad"), null);
  assert.equal(t.login("nobody", "good"), null);
  const s = t.login("owner", "good");
  return t.verify(s.idToken).then(async (c) => {
    assert.equal(c["custom:pumpId"], "p9"); assert.deepEqual(c["cognito:groups"], ["owner"]);
    const [h, b, sig] = s.idToken.split(".");
    const forged = Buffer.from(JSON.stringify({ ...c, "custom:pumpId": "other" })).toString("base64url");
    await assert.rejects(t.verify(`${h}.${forged}.${sig}`));
    await assert.rejects(t.verify(s.refreshToken));                // refresh token is not an id token
    assert.ok(t.refresh(s.refreshToken).idToken);
    await assert.rejects(tokenService("other-key", users).verify(s.idToken));
  });
});

test("GCP: Cloud Storage backend + Pub/Sub alert on UPI mismatch", async () => {
  process.env.TABLE_NAME = "firestore"; process.env.TOPIC_ARN = "fuelcloud-alerts";
  setClient(firestoreDoc(fakeFirestore(), { Timestamp: fakeTimestamp }));
  const files = new Map();
  const bucket = { file: (k) => ({
    getSignedUrl: async (o) => [`https://storage.googleapis.com/b/${k}?X-Goog-Signature=x&action=${o.action}`],
    download: async () => [Buffer.from(files.get(k))],
    save: async (t) => { files.set(k, t); }
  }) };
  useLocalBucket(null);
  useStorageBackend(gcsBackend(bucket));
  const published = [];
  const pubsub = { topic: (name) => ({ publishMessage: async (m) => { published.push({ name, ...m }); return "id-" + published.length; } }) };
  setSnsClient(pubsubNotifier(pubsub, "fuelcloud-alerts"));
  setTestVerifier(async () => ({ "cognito:username": "owner", "cognito:groups": ["owner"], "custom:pumpId": "pump1" }));
  const call = (method, path, body) => handler({ rawPath: path, requestContext: { http: { method } }, headers: { authorization: "Bearer x" }, body: body ? JSON.stringify(body) : undefined })
    .then((r) => ({ status: r.statusCode, data: (r.headers["content-type"] || "").includes("json") ? JSON.parse(r.body) : r.body }));
  await call("POST", "/api/demo-seed");
  const up = await call("POST", "/api/upload-url", { fileName: "stmt.csv" });
  assert.ok(up.data.url.includes("action=write"));
  files.set(up.data.key, (await call("GET", "/api/upi-sample")).data);
  const r = await processImport("pump1", up.data.key);          // what the Pub/Sub push to /tasks/import runs
  assert.equal(r.flagged, 1);
  assert.ok(published.some((p) => p.name === "fuelcloud-alerts" && /UPI mismatch/.test(p.json.subject)));
  const rep = await call("POST", "/api/monthly-report");
  assert.ok(files.get(rep.data.key).includes("Gross profit")); assert.ok(rep.data.url.includes("action=read"));
  useStorageBackend(null);
});

test("GCP: Cloud Vision words → register lines → readings", () => {
  // two rows, Vision splits numbers into words and marks spaces / line ends
  const word = (t, x, y, br) => ({ confidence: 0.93, boundingBox: { vertices: [{ x, y }, { x: x + 80, y }, { x: x + 80, y: y + 30 }, { x, y: y + 30 }] },
    symbols: [...t].map((ch, i) => ({ text: ch, property: i === t.length - 1 && br ? { detectedBreak: { type: br } } : undefined })) });
  const ann = { pages: [{ width: 1000, height: 1400, blocks: [{ paragraphs: [{ words: [
    word("N1", 50, 200, "SPACE"), word("123456.5", 200, 200, "SPACE"), word("124180.0", 400, 200, "SPACE"), word("5", 600, 200, "LINE_BREAK"),
    word("Cash", 50, 600, "SPACE"), word("1,63,440", 200, 600, "LINE_BREAK")
  ] }] }] }] };
  const lines = visionLines(ann);
  assert.deepEqual(lines.map((l) => l.text), ["N1 123456.5 124180.0 5", "Cash 1,63,440"]);
  const r = parseRegister(lines, DEFAULT_SETTINGS);
  assert.equal(r.readings[0].nozzleId, "N1"); assert.equal(r.readings[0].close, 124180);
  assert.equal(r.payments.cash, 163440);
});
