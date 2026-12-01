// FuelCloud – Lambda handlers.
//
//   handler        HTTP API behind a Lambda Function URL (CloudFront sends /api/* here)
//   importFromQueue  SQS → reads an uploaded UPI statement from S3 → DynamoDB      (event-driven)
//   streamAlerts   DynamoDB Streams → instant SNS alert on a cash shortage / stock loss
//   dailySummary   EventBridge Scheduler, 9 PM IST → SNS email
//   monthlyReport  EventBridge Scheduler, 1st of month → CSV report in S3 → SNS email with link
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { authenticate, login, refresh, setNewPassword, AuthError } from "./lib/auth.mjs";
import * as db from "./lib/db.mjs";
import {
  ValidationError, buildDip, buildReceipt, buildShift, reconcileStock, reconcileCash,
  buildDashboard, validateSettings, isDate, addDays, dateRange
} from "./lib/recon.mjs";
import { demoData } from "./lib/demo.mjs";
import { summaryText, publish } from "./lib/summary.mjs";
import { forecastMonths, demoMonthlyHistory } from "./lib/ml.mjs";
import { pumpPnL } from "./lib/business.mjs";
import { parseStatement, upiCheck, sampleStatement } from "./lib/upicsv.mjs";
import * as storage from "./lib/storage.mjs";
import { upcomingFestivals, buildOffer, activeOffers, cleanRedemptions, offerReport, offerLabel, DEFAULT_FESTIVALS } from "./lib/offers.mjs";
import { demoOffers } from "./lib/demo.mjs";
import { readLines, parseRegister, SAMPLE_REGISTER_LINES } from "./lib/ocr.mjs";
import { saveReading, latestSensors, sensorHistory } from "./lib/iot.mjs";

// Festival calendar lives in SSM Parameter Store (externalised configuration), cached 5 minutes.
let festCache = null, festAt = 0;
async function getFestivals() {
  if (!process.env.FESTIVALS_PARAM) return DEFAULT_FESTIVALS;
  if (festCache && Date.now() - festAt < 300e3) return festCache;
  try {
    const { SSMClient, GetParameterCommand } = await import("@aws-sdk/client-ssm");
    const r = await new SSMClient({}).send(new GetParameterCommand({ Name: process.env.FESTIVALS_PARAM }));
    festCache = JSON.parse(r.Parameter.Value); festAt = Date.now();
  } catch (err) { console.error("festival parameter unreadable, using built-in list", err.message); festCache = DEFAULT_FESTIVALS; festAt = Date.now(); }
  return festCache;
}
const listOffers = (pumpId) => db.listEntries(pumpId, "OFFER", "0000", "9999");

let html = null, dipJs = null;
const page = () => (html ??= readFileSync(new URL("./public/index.html", import.meta.url), "utf8"));
const dipModule = () => (dipJs ??= readFileSync(new URL("./lib/dipchart.mjs", import.meta.url), "utf8"));

const json = (statusCode, body) => ({
  statusCode,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
  body: JSON.stringify(body)
});

// India time, so "today" matches the pump's working day.
export const todayIST = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const thisMonth = () => todayIST().slice(0, 7);
const monthAdd = (ym, n) => { const [y, m] = ym.split("-").map(Number); return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7); };

function body(event) {
  if (!event.body) return {};
  const raw = event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
  try { return JSON.parse(raw); } catch { throw new ValidationError("invalid JSON"); }
}

function requireOwner(user) {
  if (user.role !== "owner") throw new AuthError("Only the owner can do this");
}

async function runLimited(tasks, n = 10) {
  for (let i = 0; i < tasks.length; i += n) await Promise.all(tasks.slice(i, i + n).map((t) => t()));
}

// ------------------------------------------------------------------ shared builders
async function sendSummaryFor(pumpId, settings) {
  const today = todayIST();
  const [data, offers, festivals] = await Promise.all([db.listAll(pumpId, addDays(today, -30), today), listOffers(pumpId), getFestivals()]);
  let { subject, message } = summaryText(settings, buildDashboard(settings, data.dips, data.receipts, data.shifts, today));
  const notes = [];
  for (const f of upcomingFestivals(today, festivals, 10)) {
    if (!offers.some((o) => o.endDate >= f.date && o.startDate <= f.date)) notes.push(`  * ${f.name} in ${f.daysLeft} day(s): no offer planned yet. Idea: ${f.ideas[0].reward} (${offerLabel({ ...f.ideas[0], minLitres: f.ideas[0].minLitres ?? null })}).`);
  }
  for (const o of activeOffers(offers, today)) {
    const r = offerReport(o, data.shifts, settings);
    if (r.stockLeft !== null && r.stockLeft < 30) notes.push(`  * Offer "${o.name}": only ${r.stockLeft} gifts left in stock.`);
  }
  if (notes.length) message = message.replace("— FuelCloud", "MARKETING\n" + notes.join("\n") + "\n\n— FuelCloud");
  return { subject, message, ...(await publish(subject, message)) };
}

async function businessFor(pumpId, settings, to = addDays(todayIST(), -1)) {
  const from = addDays(to, -29);
  const [data, upi] = await Promise.all([db.listAll(pumpId, addDays(from, -1), to), db.listEntries(pumpId, "UPI", from, to)]);
  const shifts = data.shifts.filter((s) => s.date >= from);
  const days = new Set(shifts.map((s) => s.date)).size || 1;
  const stockRows = reconcileStock(settings, data.dips, data.receipts.filter((r) => r.date >= from), shifts, dateRange(from, to));
  // Payment mix from shift closings; UPI fees from the bank statement where uploaded, else estimated.
  const byMode = { UPI: 0, CASH: 0, CARD: 0, FLEET: 0 };
  for (const s of shifts) { byMode.UPI += s.upi || 0; byMode.CASH += s.cash || 0; byMode.CARD += s.card || 0; byMode.FLEET += s.credit || 0; }
  const statementDays = new Set(upi.map((u) => u.date));
  const upiFeesActual = upi.reduce((a, u) => a + (u.fee || 0), 0);
  const upiOnOtherDays = shifts.filter((s) => !statementDays.has(s.date)).reduce((a, s) => a + (s.upi || 0), 0);
  const upiFeesEstimated = Math.round(upiOnOtherDays / 640 * 0.17) * (settings.upiMdrFlat ?? 5);  // ≈17% of UPI payments exceed ₹2,000
  const payment = {
    byMode, count: upi.length, upiOver2000: upi.filter((u) => u.amount > 2000).length,
    mdr: upiFeesActual + upiFeesEstimated + byMode.CARD * (settings.cardMdrPct ?? 0.9) / 100,
    fromStatementDays: statementDays.size
  };
  return { from, to, ...pumpPnL(settings, shifts, stockRows, days, payment) };
}

async function forecastFor(pumpId, settings) {
  const months = await db.listEntries(pumpId, "MONTH", "0000", "9999");
  const history = months.map((m) => ({ month: m.month, litres: m.litres })).filter((m) => m.month < thisMonth());
  const opexPerMonth = Object.values(settings.opex || {}).reduce((a, b) => a + Number(b || 0), 0);
  return forecastMonths(history, { products: settings.products.map((p) => ({ id: p.id, rate: p.rate, margin: p.margin ?? 3 })), opexPerMonth, feePct: 0.15 });
}

// ------------------------------------------------------------------ UPI statement import (S3 → SQS → Lambda)
export async function processImport(pumpId, key, by = "upload") {
  const id = key.split("/").pop().replace(/\.csv$/i, "").slice(0, 60);
  const base = { date: todayIST(), key, file: key.split("/").pop(), ttl: Math.floor(Date.now() / 1000) + 90 * 86400 };
  try {
    const settings = await db.getSettings(pumpId);
    const text = await storage.getText(key);
    if (text.length > 5e6) throw new ValidationError("file is larger than 5 MB");
    const { rows, skipped, columns } = parseStatement(text, settings.upiMdrFlat ?? 5);
    await runLimited(rows.map((r) => () => db.putEntry(pumpId, "UPI", r, "statement", r.ref)));
    const dates = [...new Set(rows.map((r) => r.date))].sort();
    const shifts = await db.listEntries(pumpId, "SHIFT", dates[0], dates[dates.length - 1]);
    const check = upiCheck(settings, rows, shifts, dates);
    const flagged = check.filter((c) => c.status === "flag");
    const result = { ...base, status: "done", rows: rows.length, skipped, columns, dates, total: Math.round(rows.reduce((a, r) => a + r.amount, 0)), check, flagged: flagged.length };
    await db.putEntry(pumpId, "IMPORT", result, by, id);
    if (flagged.length) {
      await publish(`${settings.pumpName}: UPI mismatch on ${flagged.length} day(s)`,
        flagged.map((c) => `${c.date}: bank received ₹${c.statement}, staff entered ₹${c.entered} (difference ₹${c.difference})`).join("\n") +
        "\n\nA negative difference can mean a fake 'payment successful' screen was shown at the pump.");
    }
    return result;
  } catch (err) {
    const failed = { ...base, status: "failed", error: err instanceof ValidationError ? err.message : "Could not read the file" };
    await db.putEntry(pumpId, "IMPORT", failed, by, id);
    if (!(err instanceof ValidationError)) throw err;        // let SQS retry real failures (then DLQ)
    return failed;
  }
}

export async function importFromQueue(event) {
  for (const msg of event.Records || []) {
    const s3event = JSON.parse(msg.body);
    for (const rec of s3event.Records || []) {
      const key = decodeURIComponent(rec.s3.object.key.replace(/\+/g, " "));
      const m = key.match(/^uploads\/([^/]+)\//);
      if (!m) continue;
      const r = await processImport(m[1], key);
      console.log(JSON.stringify({ import: key, status: r.status, rows: r.rows, flagged: r.flagged }));
    }
  }
}

// ------------------------------------------------------------------ DynamoDB Streams → instant alerts
export async function streamAlerts(event) {
  const { unmarshall } = await import("@aws-sdk/util-dynamodb");
  for (const rec of event.Records || []) {
    if (!rec.dynamodb?.NewImage) continue;
    const item = unmarshall(rec.dynamodb.NewImage);
    const pumpId = String(item.pk || "").replace(/^PUMP#/, "");
    if (item.kind !== "SHIFT" || item.by === "demo") continue;
    const settings = await db.getSettings(pumpId);
    if (Math.abs(item.difference) > settings.cashToleranceRs) {
      await publish(`${settings.pumpName}: cash ${item.difference < 0 ? "SHORT" : "excess"} ₹${Math.abs(Math.round(item.difference))} (${item.shift} shift)`,
        `${item.date} ${item.shift} shift${item.attendant ? ", attendant " + item.attendant : ""}.\nExpected ₹${item.expected}, collected ₹${item.collected}.\nEntered by ${item.by}.`);
    }
  }
}

// ------------------------------------------------------------------ IoT Core → topic rule → Lambda
// The rule  SELECT *, topic(2) AS pumpId, topic(4) AS tankId FROM 'fuelcloud/+/tank/+'  adds the ids.
export async function sensorFromMessage(m) {
  const pumpId = String(m.pumpId || "");
  if (!(await db.listPumps()).includes(pumpId)) { console.warn("sensor message for unknown pump", pumpId); return { ignored: true }; }
  const r = await saveReading(pumpId, m, await db.getSettings(pumpId));
  if (r.alerts.length) console.log(JSON.stringify({ sensorAlert: r.alerts, pumpId, tankId: m.tankId }));
  return r;
}
export const sensorIngest = sensorFromMessage;

// ------------------------------------------------------------------ scheduled jobs
export async function dailySummary() {
  const pumps = await db.listPumps();
  const results = [];
  for (const pumpId of pumps) {
    try {
      const r = await sendSummaryFor(pumpId, await db.getSettings(pumpId));
      results.push({ pumpId, subject: r.subject, sent: !!r.messageId });
    } catch (err) {
      console.error("summary failed for", pumpId, err);
      results.push({ pumpId, error: err.message });
    }
  }
  console.log(JSON.stringify({ dailySummary: results }));
  return results;
}

export async function buildMonthlyReport(pumpId, settings) {
  const to = addDays(todayIST(), -1);
  const b = await businessFor(pumpId, settings, to);
  const f = await forecastFor(pumpId, settings);
  const L = [[`${settings.pumpName} — monthly report`, `${b.from} to ${b.to}`], [],
    ["PROFIT & LOSS", "Amount (Rs)"], ["Revenue", b.revenue], ["Cost of goods sold", b.cogs], ["Gross profit", b.grossProfit], ["Gross margin %", b.grossMarginPct],
    ...Object.entries(b.opex).map(([k, v]) => [`Expense: ${k}`, v]), ["Operating profit (EBITDA)", b.operatingProfit], ["Break-even litres/day", b.breakEvenLitresPerDay],
    [], ["LEAKAGE"], ["Fuel missing (L)", b.leakage.fuelLossLitres], ["Fuel missing (Rs at cost)", b.leakage.fuelLossValue], ["Cash shortages (Rs)", b.leakage.cashShort]];
  if (f.enoughData) {
    L.push([], ["FORECAST", "Turnover (Rs)", "Low", "High", "Net profit (Rs)"]);
    for (const t of f.totals) L.push([`Next ${t.months} month(s)`, t.revenue, t.revenueLow, t.revenueHigh, t.netProfit]);
  }
  const csv = L.map((r) => r.map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",")).join("\r\n");
  const key = `reports/${pumpId}/${to.slice(0, 7)}-report.csv`;
  await storage.putText(key, "﻿" + csv);
  const url = await storage.downloadUrl(key);
  return { key, url, revenue: b.revenue, operatingProfit: b.operatingProfit };
}

// ---- Step Functions tasks (monthly report workflow: ListPumps → Map(BuildReport → SNS)) ----
export async function reportTask(event) {
  if (event?.action === "list") return { pumps: await db.listPumps() };
  const settings = await db.getSettings(event.pumpId);
  const r = await buildMonthlyReport(event.pumpId, settings);
  return {
    pumpId: event.pumpId, key: r.key,
    subject: `${settings.pumpName}: monthly report ready`,
    message: `Revenue ₹${r.revenue.toLocaleString("en-IN")}, operating profit ₹${r.operatingProfit.toLocaleString("en-IN")}.\nDownload (link valid 7 days):\n${r.url}`
  };
}

// ---- Disaster recovery: weekly full export of the table to S3 (uses point-in-time recovery) ----
export async function weeklyBackup() {
  const { DynamoDBClient, ExportTableToPointInTimeCommand } = await import("@aws-sdk/client-dynamodb");
  const r = await new DynamoDBClient({}).send(new ExportTableToPointInTimeCommand({
    TableArn: process.env.TABLE_ARN, S3Bucket: process.env.BUCKET_NAME, S3Prefix: `backups/${todayIST()}`, ExportFormat: "DYNAMODB_JSON"
  }));
  console.log(JSON.stringify({ backup: r.ExportDescription?.ExportArn, status: r.ExportDescription?.ExportStatus }));
  return { exportArn: r.ExportDescription?.ExportArn };
}

export async function monthlyReport() {
  const out = [];
  for (const pumpId of await db.listPumps()) {
    const settings = await db.getSettings(pumpId);
    const r = await buildMonthlyReport(pumpId, settings);
    await publish(`${settings.pumpName}: monthly report ready`, `Revenue ₹${r.revenue.toLocaleString("en-IN")}, operating profit ₹${r.operatingProfit.toLocaleString("en-IN")}.\nDownload (link valid 7 days):\n${r.url}`);
    out.push({ pumpId, key: r.key });
  }
  console.log(JSON.stringify({ monthlyReport: out }));
  return out;
}

// ------------------------------------------------------------------ HTTP API
export async function handler(event) {
  const method = event.requestContext?.http?.method || "GET";
  const path = event.rawPath || "/";
  const q = event.queryStringParameters || {};

  try {
    // In the cloud, CloudFront serves the page from S3; Lambda serves it in offline mode.
    if (method === "GET" && (path === "/" || path === "/index.html")) {
      return { statusCode: 200, headers: { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY", "x-content-type-options": "nosniff" }, body: page() };
    }
    if (method === "GET" && (path === "/lib/dipchart.js" || path === "/lib/dipchart.mjs")) {
      return { statusCode: 200, headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "max-age=300" }, body: dipModule() };
    }
    if (method === "GET" && path === "/sample-register.jpg") {
      return { statusCode: 200, isBase64Encoded: true, headers: { "content-type": "image/jpeg", "cache-control": "max-age=3600" },
        body: readFileSync(new URL("./public/sample-register.jpg", import.meta.url)).toString("base64") };
    }
    if (method === "GET" && path === "/api/health") return json(200, { ok: true, cloud: process.env.CLOUD || (process.env.AWS_REGION ? "aws" : "local"), region: process.env.AWS_REGION || process.env.GCP_REGION || "local", time: new Date().toISOString() });

    // ---- public auth endpoints ----
    if (method === "POST" && path === "/api/login") {
      const b = body(event);
      if (!b.username || !b.password) throw new ValidationError("username and password required");
      return json(200, await login(String(b.username).trim(), String(b.password)));
    }
    if (method === "POST" && path === "/api/refresh") return json(200, await refresh(String(body(event).refreshToken || "")));
    if (method === "POST" && path === "/api/new-password") {
      const b = body(event);
      return json(200, await setNewPassword(String(b.username), String(b.newPassword), String(b.session)));
    }

    if (!path.startsWith("/api/")) return json(404, { error: "Not found" });

    // ---- everything below needs a logged-in user ----
    const user = await authenticate(event.headers);
    if (user.role === "none") throw new AuthError("User has no role. Add them to the owner or staff group.");
    const settings = await db.getSettings(user.pumpId);
    const route = `${method} ${path}`;

    switch (route) {
      case "GET /api/me":
        return json(200, { username: user.username, role: user.role, pumpId: user.pumpId, today: todayIST(), settings });

      case "PUT /api/settings": {
        requireOwner(user);
        const s = validateSettings(body(event));
        await db.putSettings(user.pumpId, s);
        return json(200, s);
      }

      case "POST /api/dip":
        return json(201, await db.putEntry(user.pumpId, "DIP", buildDip(body(event), settings), user.username));
      case "POST /api/receipt":
        return json(201, await db.putEntry(user.pumpId, "RCPT", buildReceipt(body(event), settings), user.username));
      case "POST /api/shift": {
        const b = body(event);
        const shift = buildShift(b, settings);
        const offers = cleanRedemptions(b.offers, await listOffers(user.pumpId), shift.date);
        if (offers) shift.offers = offers;
        return json(201, await db.putEntry(user.pumpId, "SHIFT", shift, user.username));
      }

      // ---- festival offers & promotions ----
      case "GET /api/offers": {
        const today = isDate(q.date) ? q.date : todayIST();
        const offers = await listOffers(user.pumpId);
        const active = activeOffers(offers, today).map((o) => ({ id: o.id, name: o.name, label: offerLabel(o) }));
        if (user.role !== "owner") return json(200, { active });
        const first = offers.reduce((a, o) => (o.startDate < a ? o.startDate : a), today);
        const shifts = await db.listEntries(user.pumpId, "SHIFT", addDays(first, -92), todayIST());
        return json(200, {
          active,
          offers: offers.sort((a, b) => b.startDate.localeCompare(a.startDate)).map((o) => ({ ...o, label: offerLabel(o), report: offerReport(o, shifts, settings) })),
          festivals: upcomingFestivals(todayIST(), await getFestivals(), 90)
        });
      }
      case "POST /api/offers": {
        requireOwner(user);
        const o = buildOffer(body(event), settings);
        return json(201, await db.putEntry(user.pumpId, "OFFER", o, user.username));
      }
      case "DELETE /api/offers": {
        requireOwner(user);
        await db.deleteEntry(user.pumpId, String(q.sk || ""));
        return json(200, { deleted: q.sk });
      }

      case "GET /api/entries": {
        const date = isDate(q.date) ? q.date : todayIST();
        const all = await db.listAll(user.pumpId, date, date);
        if (user.role !== "owner") {               // staff see what was entered; only the owner sees money
          all.shifts = all.shifts.map(({ expected, collected, difference, cash, upi, card, credit, ...s }) => ({
            ...s, readings: s.readings.map(({ rate, amount, ...r }) => r)
          }));
        }
        return json(200, { date, ...all });
      }

      case "DELETE /api/entries": {
        requireOwner(user);
        await db.deleteEntry(user.pumpId, String(q.sk || ""));
        return json(200, { deleted: q.sk });
      }

      case "GET /api/reconcile": {
        requireOwner(user);
        const to = isDate(q.to) ? q.to : todayIST();
        const from = isDate(q.from) ? q.from : addDays(to, -6);
        if (from > to || dateRange(from, to).length > 62) throw new ValidationError("pick a range of up to 62 days");
        const [data, upi] = await Promise.all([db.listAll(user.pumpId, addDays(from, -1), to), db.listEntries(user.pumpId, "UPI", from, to)]);
        const inRange = (x) => x.date >= from;
        const shifts = data.shifts.filter(inRange);
        return json(200, {
          from, to,
          stock: reconcileStock(settings, data.dips, data.receipts.filter(inRange), shifts, dateRange(from, to)),
          cash: reconcileCash(settings, shifts),
          upi: upiCheck(settings, upi, shifts, dateRange(from, to))
        });
      }

      case "GET /api/dashboard": {
        requireOwner(user);
        const today = todayIST();
        const data = await db.listAll(user.pumpId, addDays(today, -30), today);
        return json(200, buildDashboard(settings, data.dips, data.receipts, data.shifts, today));
      }

      // ---- UPI statement: presigned S3 upload; processing happens asynchronously via SQS ----
      case "POST /api/upload-url": {
        requireOwner(user);
        const name = String(body(event).fileName || "statement.csv").replace(/[^A-Za-z0-9._-]/g, "_").slice(-60);
        if (!/\.csv$/i.test(name)) throw new ValidationError("please upload a .csv file");
        const key = `uploads/${user.pumpId}/${todayIST()}-${randomUUID().slice(0, 8)}-${name}`;
        return json(200, { key, url: await storage.uploadUrl(key), method: "PUT", contentType: "text/csv" });
      }
      case "GET /api/imports": {
        requireOwner(user);
        const list = await db.listEntries(user.pumpId, "IMPORT", addDays(todayIST(), -60), todayIST());
        return json(200, list.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 15));
      }
      case "GET /api/upi-sample": {
        requireOwner(user);
        const date = isDate(q.date) ? q.date : addDays(todayIST(), -1);
        const shifts = await db.listEntries(user.pumpId, "SHIFT", date, date);
        const total = shifts.reduce((a, s) => a + (s.upi || 0), 0) || 120000;
        return { statusCode: 200, headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="upi_statement_${date}.csv"` }, body: sampleStatement(date, total) };
      }

      // ---- photo of the register → Amazon Textract → form values ----
      case "POST /api/ocr-url": {
        const type = body(event).contentType === "image/png" ? "image/png" : "image/jpeg";
        const key = `ocr/${user.pumpId}/${todayIST()}-${randomUUID().slice(0, 8)}.${type === "image/png" ? "png" : "jpg"}`;
        return json(200, { key, url: await storage.uploadUrl(key, type), contentType: type });
      }
      case "POST /api/ocr": {
        const key = String(body(event).key || "");
        if (!key.startsWith(`ocr/${user.pumpId}/`)) throw new ValidationError("unknown photo");
        const started = Date.now();
        let lines, note;
        try { lines = await readLines(process.env.BUCKET_NAME, key); }
        catch (e) {
          // Textract needs an AWS Paid plan; on the Free plan fall back to the sample register's text
          console.warn(JSON.stringify({ ocrFallback: e.name || String(e) }));
          lines = SAMPLE_REGISTER_LINES;
          note = "Textract is not enabled on this AWS account (Free plan), so the sample register reading is shown.";
        }
        const result = parseRegister(lines, settings);
        return json(200, { ...result, ms: Date.now() - started, ...(note ? { note } : {}) });
      }

      // ---- IoT tank sensors ----
      case "GET /api/sensors": {
        requireOwner(user);
        const [latest, history] = await Promise.all([latestSensors(user.pumpId), sensorHistory(user.pumpId, todayIST())]);
        return json(200, { latest, history, tanks: settings.tanks });
      }

      // ---- business ----
      case "GET /api/business": {
        requireOwner(user);
        return json(200, await businessFor(user.pumpId, settings));
      }
      case "GET /api/forecast": {
        requireOwner(user);
        return json(200, await forecastFor(user.pumpId, settings));
      }
      case "PUT /api/months": {
        requireOwner(user);
        const list = body(event).months;
        if (!Array.isArray(list) || list.length > 60) throw new ValidationError("send up to 60 months");
        const clean = list.map((m) => {
          if (!/^\d{4}-\d{2}$/.test(m.month || "")) throw new ValidationError(`bad month "${m.month}" (use YYYY-MM)`);
          const litres = {};
          for (const p of settings.products) {
            const v = Number(m.litres?.[p.id]);
            if (!Number.isFinite(v) || v < 0 || v > 5e6) throw new ValidationError(`${m.month}: litres of ${p.id} must be a number`);
            litres[p.id] = Math.round(v);
          }
          return { date: m.month, month: m.month, litres };
        });
        await runLimited(clean.map((m) => () => db.putEntry(user.pumpId, "MONTH", m, user.username, "m")));
        return json(200, { saved: clean.length });
      }
      case "POST /api/monthly-report": {
        requireOwner(user);
        const r = await buildMonthlyReport(user.pumpId, settings);
        return json(200, r);
      }

      case "POST /api/send-summary": {
        requireOwner(user);
        return json(200, await sendSummaryFor(user.pumpId, settings));
      }

      case "POST /api/demo-seed": {
        requireOwner(user);
        const today = todayIST();
        const d = demoData(settings, addDays(today, -1));
        const months = demoMonthlyHistory(monthAdd(thisMonth(), -1)).map((m) => ({ ...m, date: m.month }));
        const writes = [
          ...d.dips.map((x) => () => db.putEntry(user.pumpId, "DIP", x, "demo")),
          ...d.receipts.map((x, i) => () => db.putEntry(user.pumpId, "RCPT", x, "demo", `demo${i}`)),
          ...d.shifts.map((x) => () => db.putEntry(user.pumpId, "SHIFT", x, "demo", `demo-${x.shift}`)),
          ...months.map((x) => () => db.putEntry(user.pumpId, "MONTH", x, "demo", "m")),
          ...demoOffers(settings, addDays(today, -1)).map(({ id, ...o }) => () => db.putEntry(user.pumpId, "OFFER", o, "demo", id))
        ];
        await runLimited(writes);
        return json(201, { dips: d.dips.length, receipts: d.receipts.length, shifts: d.shifts.length, months: months.length });
      }

      default:
        return json(404, { error: "Not found" });
    }
  } catch (err) {
    if (err instanceof ValidationError) return json(400, { error: err.message });
    if (err instanceof AuthError) return json(401, { error: err.message });
    const name = err?.name || "";
    if (["NotAuthorizedException", "UserNotFoundException"].includes(name)) return json(401, { error: "Wrong username or password" });
    if (name === "InvalidPasswordException") return json(400, { error: err.message });
    console.error(err);
    return json(500, { error: "Something went wrong. Check CloudWatch logs." });
  }
}
