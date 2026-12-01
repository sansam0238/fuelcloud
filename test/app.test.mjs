// Run: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SETTINGS as S, buildShift, buildDip, reconcileStock, reconcileCash, buildDashboard, ValidationError } from "../src/lib/recon.mjs";
import { demoData } from "../src/lib/demo.mjs";
import { handler, todayIST } from "../src/index.mjs";
import { setClient } from "../src/lib/db.mjs";
import { setTestVerifier } from "../src/lib/auth.mjs";
import { memoryDynamo, memorySns, fakeVerify } from "../local/mock.mjs";
import { geometricLitres, chartLitres, parseChartCsv } from "../src/lib/dipchart.mjs";
import { setSnsClient } from "../src/lib/summary.mjs";
import { dailySummary } from "../src/index.mjs";

test("shift computes litres, amount and cash difference", () => {
  const s = buildShift({ date: "2026-11-10", shift: "Morning", readings: [
    { nozzleId: "N1", open: 1000, close: 1105, testing: 5 },   // 100 L petrol
    { nozzleId: "N3", open: 500, close: 700 }                  // 200 L diesel
  ], cash: 20000, upi: 9000 }, S);
  assert.equal(s.readings[0].litres, 100);
  assert.equal(s.expected, 100 * 104.5 + 200 * 92.3);  // 28910
  assert.equal(s.collected, 29000);
  assert.equal(s.difference, 90);
});

test("rejects closing reading below opening", () => {
  assert.throws(() => buildShift({ date: "2026-11-10", shift: "M", readings: [{ nozzleId: "N1", open: 10, close: 5 }] }, S), ValidationError);
});

test("stock reconciliation flags a loss and passes a normal day", () => {
  const dips = [
    { date: "2026-11-09", tankId: "T1", litres: 10000 },
    { date: "2026-11-10", tankId: "T1", litres: 7000 },   // expected 10000+0-1000 = 9000 -> 2000 L missing
    { date: "2026-11-11", tankId: "T1", litres: 6002 }    // expected 7000-1000 = 6000 -> +2 L ok
  ];
  const mk = (date) => buildShift({ date, shift: "M", readings: [{ nozzleId: "N1", open: 0, close: 1000 }] }, S);
  const rows = reconcileStock(S, dips, [], [mk("2026-11-10"), mk("2026-11-11")], ["2026-11-10", "2026-11-11"]).filter((r) => r.tankId === "T1");
  assert.equal(rows[0].variance, -2000);
  assert.equal(rows[0].status, "flag");
  assert.equal(rows[1].status, "ok");
});

test("missing dip is reported as incomplete, not as a loss", () => {
  const rows = reconcileStock(S, [{ date: "2026-11-10", tankId: "T1", litres: 5 }], [], [], ["2026-11-10"]);
  assert.equal(rows.find((r) => r.tankId === "T1").status, "incomplete");
});

test("dip chart: horizontal cylinder geometry and calibration chart", () => {
  const tank = { capacity: 15000, diameterCm: 200 };
  assert.equal(geometricLitres(tank, 0), 0);
  assert.equal(geometricLitres(tank, 100), 7500);          // half full by height = half volume
  assert.equal(geometricLitres(tank, 200), 15000);
  assert.ok(geometricLitres(tank, 50) < 3750);              // curved tank: quarter height < quarter volume
  const chart = parseChartCsv("0,0\n100,7000\n200,15000");
  assert.equal(chartLitres(chart, 50), 3500);               // linear between chart rows
  const d = buildDip({ date: "2026-11-10", tankId: "T1", cm: 100 }, S);
  assert.deepEqual([d.cm, d.litres], [100, 7500]);
  assert.throws(() => buildDip({ date: "2026-11-10", tankId: "T1", cm: 250 }, S), ValidationError);
});

test("DSR columns and cumulative variation", () => {
  const dips = [
    { date: "2026-11-09", tankId: "T1", litres: 10000 },
    { date: "2026-11-10", tankId: "T1", litres: 8990 },
    { date: "2026-11-11", tankId: "T1", litres: 7985 }
  ];
  const mk = (date) => buildShift({ date, shift: "M", readings: [{ nozzleId: "N1", open: 0, close: 1005, testing: 5 }] }, S);
  const rows = reconcileStock(S, dips, [], [mk("2026-11-10"), mk("2026-11-11")], ["2026-11-10", "2026-11-11"]).filter((r) => r.tankId === "T1");
  assert.equal(rows[0].grossMeterSales, 1005);
  assert.equal(rows[0].pumpTest, 5);
  assert.equal(rows[0].sales, 1000);
  assert.equal(rows[0].salesByDip, 1010);
  assert.equal(rows[0].variance, -10);
  assert.equal(rows[1].cumulative, -15);
});

test("demo data: alerts, smart insights and forecast all find the planted problems", () => {
  const today = "2026-11-11";
  const d = demoData(S, today);
  const dash = buildDashboard(S, d.dips, d.receipts, d.shifts, today);
  const variance = dash.alerts.filter((a) => a.type === "variance");
  assert.equal(variance.length, 1, JSON.stringify(dash.alerts));           // one-day petrol loss
  assert.ok(variance[0].text.includes("T1"));
  const trend = dash.insights.find((i) => i.kind === "trend");
  assert.ok(trend && trend.tankId === "T2", JSON.stringify(dash.insights)); // slow diesel leak inside tolerance
  const person = dash.insights.find((i) => i.kind === "attendant");
  assert.ok(person && person.title.startsWith("Suresh"));
  assert.equal(reconcileCash(S, d.shifts).filter((c) => c.status === "flag").length, 3);
  for (const t of dash.forecast.tanks) {
    assert.ok(t.enoughData && t.next.length === 7);
    assert.ok(t.accuracyPct > 80, `accuracy ${t.accuracyPct}`);
  }
  assert.ok(dash.tanks.every((t) => t.stock > 0));
});

test("API end to end: roles, multi-tenancy, validation", async () => {
  process.env.TABLE_NAME = "t";
  const mem = memoryDynamo();
  setClient(mem);
  setTestVerifier(async (tok) => tok === "other" ? { "cognito:username": "x", "cognito:groups": ["owner"], "custom:pumpId": "pump2" } : fakeVerify(tok));
  const call = (method, path, token, body, q) => handler({
    rawPath: path, requestContext: { http: { method } }, queryStringParameters: q,
    headers: token ? { authorization: "Bearer " + token } : {}, body: body ? JSON.stringify(body) : undefined
  }).then((r) => ({ status: r.statusCode, data: r.headers["content-type"].includes("json") ? JSON.parse(r.body) : r.body }));

  assert.equal((await call("GET", "/")).status, 200);
  assert.equal((await call("GET", "/api/me")).status, 401);
  assert.equal((await call("GET", "/api/dashboard", "staff")).status, 401);      // staff cannot see dashboard
  const today = todayIST();
  assert.equal((await call("POST", "/api/dip", "staff", { date: today, tankId: "T1", litres: 99999 })).status, 400);
  assert.equal((await call("POST", "/api/dip", "staff", { date: today, tankId: "T1", litres: 8000 })).status, 201);
  const sh = await call("POST", "/api/shift", "staff", { date: today, shift: "Morning", readings: [{ nozzleId: "N1", open: 1, close: 101 }], cash: 10450 });
  assert.equal(sh.status, 201);

  const staffView = await call("GET", "/api/entries", "staff", null, { date: today });
  assert.equal(staffView.data.shifts[0].expected, undefined);                  // money hidden from staff
  const ownerView = await call("GET", "/api/entries", "owner", null, { date: today });
  assert.equal(ownerView.data.shifts[0].expected, 10450);

  const other = await call("GET", "/api/entries", "other", null, { date: today });  // different pump
  assert.equal(other.data.shifts.length, 0);

  assert.equal((await call("POST", "/api/demo-seed", "owner")).status, 201);
  const dash = await call("GET", "/api/dashboard", "owner");
  assert.equal(dash.status, 200);
  assert.ok(dash.data.alerts.length >= 2);
  const rec = await call("GET", "/api/reconcile", "owner", null, {});
  assert.equal(rec.status, 200);
  assert.ok(rec.data.stock.length > 0);
  assert.equal((await call("GET", "/lib/dipchart.js")).status, 200);

  // nightly summary goes through SNS for every registered pump
  const sns = memorySns();
  setSnsClient(sns);
  process.env.TOPIC_ARN = "arn:test";
  const now = await call("POST", "/api/send-summary", "owner");
  assert.equal(now.status, 200);
  assert.ok(now.data.message.includes("SMART INSIGHTS"));
  assert.equal((await call("POST", "/api/send-summary", "staff")).status, 401);
  const nightly = await dailySummary();
  assert.deepEqual(nightly.map((n) => n.pumpId).sort(), ["pump1", "pump2"]);
  assert.equal(sns.sent.length, 3);
});

// ---------------------------------------------------------------- statement import, forecast, business
import { parseStatement, upiCheck, sampleStatement, parseDate } from "../src/lib/upicsv.mjs";
import { ridgeFit, forecastMonths, demoMonthlyHistory } from "../src/lib/ml.mjs";
import { pumpPnL } from "../src/lib/business.mjs";
import { useLocalBucket } from "../src/lib/storage.mjs";
import { processImport, streamAlerts } from "../src/index.mjs";

test("UPI statement parser: header detection, formats, failed rows skipped", () => {
  assert.equal(parseDate("01-12-2026"), "2026-12-01");
  assert.equal(parseDate("1 Dec 2026"), "2026-12-01");
  assert.equal(parseDate("2026/12/01"), "2026-12-01");
  const csv = 'Bank XYZ statement\nTxn Date,Time,Narration,RRN,Credit,Status\n"01/12/2026","2:05 PM",UPI,111,"2,500.00",Success\n01/12/2026,14:10,UPI,112,300,FAILED\n01/12/2026,23:59,UPI,113,₹100,SUCCESS\n';
  const r = parseStatement(csv);
  assert.equal(r.rows.length, 2); assert.equal(r.skipped, 1);
  assert.equal(r.rows[0].amount, 2500); assert.equal(r.rows[0].hour, 14); assert.equal(r.rows[0].fee, 5);
  assert.equal(r.rows[0].ts, "2026-12-01T08:35:00.000Z");
  assert.throws(() => parseStatement("a,b\n1,2"), ValidationError);
});

test("sample statement is short by exactly ₹1,200 against shift entries", () => {
  const rows = parseStatement(sampleStatement("2026-11-30", 150000)).rows;
  const [c] = upiCheck(S, rows, [{ date: "2026-11-30", upi: 150000 }], ["2026-11-30"]);
  assert.equal(c.difference, -1200); assert.equal(c.status, "flag");
});

test("ridge regression recovers a linear relationship", () => {
  const X = [], y = [];
  for (let i = 0; i < 30; i++) { const a = i, b = (i * 7) % 5; X.push([1, a, b]); y.push(10 + 3 * a - 2 * b); }
  const f = ridgeFit(X, y, 0.001);
  assert.ok(Math.abs(f([1, 40, 2]) - (10 + 120 - 4)) < 0.5);
});

test("turnover forecast: beats seasonal-naive, sensible 12-month totals and ranges", () => {
  const hist = demoMonthlyHistory("2026-11");
  const f = forecastMonths(hist, { products: [{ id: "MS", rate: 104.5, margin: 4 }, { id: "HSD", rate: 92.3, margin: 2.8 }], opexPerMonth: 180000, feePct: 0.15 });
  assert.ok(f.enoughData);
  assert.deepEqual(f.totals.map((t) => t.months), [1, 3, 6, 12]);
  for (const m of f.models) assert.ok(m.seasonalTrendMape < m.seasonalNaiveMape);
  const last12 = hist.slice(-12).reduce((a, h) => a + h.litres.MS * 104.5 + h.litres.HSD * 92.3, 0);
  const y1 = f.totals[3];
  assert.ok(y1.revenue > last12 && y1.revenue < last12 * 1.15, "next year grows modestly");
  assert.ok(y1.revenueLow < y1.revenue && y1.revenue < y1.revenueHigh);
  assert.ok(f.months[9].revenue > f.months[7].revenue, "festive season (Oct) above monsoon (Aug)");
  assert.equal(forecastMonths(hist.slice(0, 8), { products: [], opexPerMonth: 0, feePct: 0 }).enoughData, false);
});

test("P&L: gross profit = litres × commission; break-even and leakage", () => {
  const d = demoData(S, "2026-11-30");
  const stock = reconcileStock(S, d.dips, d.receipts, d.shifts, [...new Set(d.shifts.map((s) => s.date))]);
  const b = pumpPnL(S, d.shifts, stock, 21, { mdr: 1000, count: 0, upiOver2000: 0, byMode: {} });
  const ms = b.products.find((p) => p.id === "MS");
  assert.equal(ms.grossProfit, Math.round(ms.litres * 4));
  assert.equal(b.grossProfit, b.revenue - b.cogs);
  assert.ok(b.breakEvenLitresPerDay > 0 && b.breakEvenLitresPerDay < b.litresPerDay);
  assert.ok(b.leakage.fuelLossLitres > 0 && b.leakage.cashShort > 1000);
});

test("cloud pipeline: presigned upload → queue import → mismatch alert; stream alert; forecast; report", async () => {
  process.env.TABLE_NAME = "t"; process.env.TOPIC_ARN = "arn:test";
  setClient(memoryDynamo()); setTestVerifier(fakeVerify);
  const sns = memorySns(); setSnsClient(sns);
  const bucket = new Map(); useLocalBucket(bucket);
  const call = (method, path, token, body, q) => handler({
    rawPath: path, requestContext: { http: { method } }, queryStringParameters: q, headers: { authorization: "Bearer " + token }, body: body ? JSON.stringify(body) : undefined
  }).then((r) => ({ status: r.statusCode, data: (r.headers["content-type"] || "").includes("json") ? JSON.parse(r.body) : r.body }));
  assert.equal((await call("POST", "/api/demo-seed", "owner")).status, 201);
  assert.equal((await call("POST", "/api/upload-url", "staff", { fileName: "a.csv" })).status, 401);
  assert.equal((await call("POST", "/api/upload-url", "owner", { fileName: "a.pdf" })).status, 400);
  const up = await call("POST", "/api/upload-url", "owner", { fileName: "stmt.csv" });
  assert.ok(up.data.key.startsWith("uploads/pump1/"));
  bucket.set(up.data.key, (await call("GET", "/api/upi-sample", "owner")).data);
  // what the SQS-triggered Lambda receives:
  const { importFromQueue } = await import("../src/index.mjs");
  await importFromQueue({ Records: [{ body: JSON.stringify({ Records: [{ s3: { object: { key: encodeURIComponent(up.data.key) } } }] }) }] });
  const imports = await call("GET", "/api/imports", "owner");
  assert.equal(imports.data[0].status, "done"); assert.equal(imports.data[0].flagged, 1);
  assert.ok(sns.sent.some((m) => /UPI mismatch/.test(m.Subject)));
  const rec = await call("GET", "/api/reconcile", "owner");
  assert.ok(rec.data.upi.some((u) => u.difference === -1200));
  // DynamoDB Streams → instant alert for a short shift (non-demo)
  await streamAlerts({ Records: [{ dynamodb: { NewImage: { pk: { S: "PUMP#pump1" }, kind: { S: "SHIFT" }, by: { S: "staff" }, date: { S: "2026-12-01" }, shift: { S: "Morning" },
    difference: { N: "-500" }, expected: { N: "10000" }, collected: { N: "9500" } } } }] });
  assert.ok(sns.sent.some((m) => /SHORT ₹500/.test(m.Subject)));
  const f = await call("GET", "/api/forecast", "owner");
  assert.equal(f.status, 200); assert.ok(f.data.enoughData);
  const saved = await call("PUT", "/api/months", "owner", { months: [{ month: "2024-01", litres: { MS: 40000, HSD: 70000 } }] });
  assert.equal(saved.data.saved, 1);
  assert.equal((await call("PUT", "/api/months", "owner", { months: [{ month: "Jan", litres: {} }] })).status, 400);
  const rep = await call("POST", "/api/monthly-report", "owner");
  assert.ok(bucket.get(rep.data.key).includes("Gross profit"));
  const biz = await call("GET", "/api/business", "owner");
  assert.equal(biz.data.payment.fromStatementDays, 1);
});

// ---------------------------------------------------------------- offers & marketing
import { buildOffer, offerReport, upcomingFestivals, cleanRedemptions } from "../src/lib/offers.mjs";
import { demoOffers } from "../src/lib/demo.mjs";

test("offers: validation, festival planner, ROI that can be negative", () => {
  assert.throws(() => buildOffer({ name: "x", startDate: "2026-12-10", endDate: "2026-12-01", minLitres: 10 }, S), ValidationError);
  assert.throws(() => buildOffer({ name: "x", startDate: "2026-12-01", endDate: "2026-12-05" }, S), ValidationError);
  const o = buildOffer({ name: "Umbrella", startDate: "2026-12-01", endDate: "2026-12-05", minLitres: 10, reward: "Umbrella", rewardCost: 80, product: "MS" }, S);
  assert.equal(o.product, "MS");
  const fest = upcomingFestivals("2026-12-01");
  assert.equal(fest[0].name, "Christmas"); assert.equal(fest[0].daysLeft, 24); assert.ok(fest[0].ideas.length);
  const d = demoData(S, "2026-11-30");
  const [truck] = demoOffers(S, "2026-11-30");
  const r = offerReport(truck, d.shifts, S);
  assert.ok(r.upliftPct > 4, "diesel up during the offer");
  assert.ok(r.redemptions > 0);
  assert.equal(r.netGain, r.extraGrossProfit - r.giveawayCost);
  assert.throws(() => cleanRedemptions({ nope: 3 }, [{ ...truck, id: truck.id }], truck.startDate), ValidationError);
  assert.deepEqual(cleanRedemptions({ [truck.id]: "5" }, [truck], truck.startDate), { [truck.id]: 5 });
});

test("API: offers CRUD, staff sees running offers, gift counts saved on shifts", async () => {
  process.env.TABLE_NAME = "t"; setClient(memoryDynamo()); setTestVerifier(fakeVerify);
  const call = (method, path, token, body, q) => handler({ rawPath: path, requestContext: { http: { method } }, queryStringParameters: q,
    headers: { authorization: "Bearer " + token }, body: body ? JSON.stringify(body) : undefined }).then((r) => ({ status: r.statusCode, data: JSON.parse(r.body) }));
  const today = todayIST();
  const made = await call("POST", "/api/offers", "owner", { name: "Tea", startDate: today, endDate: today, product: "HSD", vehicle: "TRUCK", minLitres: 100, reward: "Tea", rewardCost: 20 });
  assert.equal(made.status, 201);
  assert.equal((await call("POST", "/api/offers", "staff", { name: "x" })).status, 401);
  const staffView = await call("GET", "/api/offers", "staff");
  assert.equal(staffView.data.active.length, 1); assert.equal(staffView.data.offers, undefined);
  const id = staffView.data.active[0].id;
  const sh = await call("POST", "/api/shift", "staff", { date: today, shift: "Morning", readings: [{ nozzleId: "N3", open: 0, close: 500 }], offers: { [id]: 7 } });
  assert.equal(sh.status, 201); assert.deepEqual(sh.data.offers, { [id]: 7 });
  const owner = await call("GET", "/api/offers", "owner");
  assert.equal(owner.data.offers[0].report.redemptions, 7);
  assert.equal(owner.data.offers[0].report.giveawayCost, 140);
  assert.ok(Array.isArray(owner.data.festivals));
  assert.equal((await call("DELETE", "/api/offers", "owner", null, { sk: made.data.sk })).status, 200);
});

// ---------------------------------------------------------------- OCR (Textract) & IoT sensors
import { parseRegister, SAMPLE_REGISTER_LINES, setTextractStub } from "../src/lib/ocr.mjs";
import { sensorFromMessage } from "../src/index.mjs";

test("OCR: register photo text → readings that balance; handwriting slips fixed", () => {
  const lines = SAMPLE_REGISTER_LINES.map((l) => (l.text.startsWith("N1 ") ? { ...l, text: "NI  I23456.5  124180.O  5" } : l));
  const r = parseRegister(lines, S);
  assert.equal(r.readings.length, 4);
  assert.deepEqual([r.readings[0].open, r.readings[0].close, r.readings[0].testing], [123456.5, 124180, 5]);
  assert.equal(r.payments.cash, 163440); assert.equal(r.attendant, "Ramesh");
  const sh = buildShift({ date: "2026-12-01", shift: "Morning", readings: r.readings, ...r.payments }, S);
  assert.ok(Math.abs(sh.difference) < 10, `difference ${sh.difference}`);
  assert.throws(() => parseRegister([{ text: "hello", top: 0.1 }], S), ValidationError);
});

test("API + IoT: photo OCR route, sensor readings, low-stock and water alerts (throttled)", async () => {
  process.env.TABLE_NAME = "t"; process.env.TOPIC_ARN = "arn:test";
  setClient(memoryDynamo()); setTestVerifier(fakeVerify);
  const sns = memorySns(); setSnsClient(sns);
  useLocalBucket(new Map()); setTextractStub(async () => SAMPLE_REGISTER_LINES);
  const call = (method, path, token, body) => handler({ rawPath: path, requestContext: { http: { method } }, headers: { authorization: "Bearer " + token }, body: body ? JSON.stringify(body) : undefined })
    .then((r) => ({ status: r.statusCode, data: JSON.parse(r.body) }));
  await call("GET", "/api/me", "owner");                        // registers pump1
  const up = await call("POST", "/api/ocr-url", "staff", { contentType: "image/jpeg" });
  assert.ok(up.data.key.startsWith("ocr/pump1/"));
  const ocr = await call("POST", "/api/ocr", "staff", { key: up.data.key });
  assert.equal(ocr.status, 200); assert.equal(ocr.data.readings.length, 4);
  assert.equal((await call("POST", "/api/ocr", "staff", { key: "ocr/pump2/x.jpg" })).status, 400);   // other tenant's photo
  const t0 = Date.now() - 60e3;
  const r1 = await sensorFromMessage({ pumpId: "pump1", tankId: "T1", litres: 9000, temperatureC: 30, waterMm: 4, ts: new Date(t0).toISOString() });
  assert.deepEqual(r1.alerts, []);
  const r2 = await sensorFromMessage({ pumpId: "pump1", tankId: "T1", litres: 2000, temperatureC: 30, waterMm: 25, ts: new Date(t0 + 5e3).toISOString() });
  assert.deepEqual(r2.alerts.sort(), ["low", "water"]);
  const r3 = await sensorFromMessage({ pumpId: "pump1", tankId: "T1", litres: 1990, waterMm: 26, ts: new Date(t0 + 10e3).toISOString() });
  assert.deepEqual(r3.alerts, [], "no repeat alert within an hour");
  assert.equal((await sensorFromMessage({ pumpId: "nope", tankId: "T1", litres: 5 })).ignored, true);
  const s = await call("GET", "/api/sensors", "owner");
  assert.equal(s.data.latest[0].litres, 1990);
  assert.equal(s.data.history.T1.length >= 1, true);
  assert.equal((await call("GET", "/api/sensors", "staff")).status, 401);
  assert.ok(sns.sent.some((m) => /WATER in T1/.test(m.Subject)));
});
