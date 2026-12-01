// Parses a UPI / bank account statement exported as CSV (PhonePe Business, Paytm for Business,
// BharatPe, or a bank's "download statement" file). Column names differ between providers, so
// columns are found by their header text.
import { ValidationError } from "./recon.mjs";

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

export function splitCsvLine(line) {
  const out = []; let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") { out.push(cur.trim()); cur = ""; }
    else cur += c;
  }
  out.push(cur.trim());
  return out;
}

// Returns "YYYY-MM-DD" or null. Accepts 2026-12-01, 01-12-2026, 01/12/2026, 01 Dec 2026, 1-Dec-26.
export function parseDate(s) {
  s = String(s || "").trim();
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return fmt(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/);
  if (m) return fmt(year(m[3]), +m[2], +m[1]);
  m = s.match(/^(\d{1,2})[\s-]([A-Za-z]{3})[A-Za-z]*[\s-,]+(\d{2,4})/);
  if (m && MONTHS[m[2].toLowerCase()]) return fmt(year(m[3]), MONTHS[m[2].toLowerCase()], +m[1]);
  return null;
}
const year = (y) => (y.length === 2 ? 2000 + +y : +y);
function fmt(y, mo, d) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

// "14:05", "2:05 PM", "14:05:33" → [h, m, s]
export function parseTime(s) {
  const m = String(s || "").match(/(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?/);
  if (!m) return null;
  let h = +m[1];
  if (m[4]) { const pm = m[4].toLowerCase() === "pm"; if (pm && h < 12) h += 12; if (!pm && h === 12) h = 0; }
  return [h, +m[2], +(m[3] || 0)];
}

const amountOf = (s) => {
  const n = Number(String(s || "").replace(/[₹,\s]|INR|Rs\.?|Cr/gi, ""));
  return Number.isFinite(n) ? n : NaN;
};

export function parseStatement(text, upiFee = 5) {
  const lines = String(text || "").replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim());
  // Header = first line that names both a date column and an amount column (banks put a title above it).
  let hi = lines.findIndex((l) => /date/i.test(l) && /(amount|credit|deposit)/i.test(l));
  if (hi < 0) throw new ValidationError("Could not find the header row (needs a Date column and an Amount/Credit column)");
  const head = splitCsvLine(lines[hi]).map((h) => h.toLowerCase());
  const find = (re, not) => head.findIndex((h) => re.test(h) && !(not && not.test(h)));
  const cDate = find(/date/, /value date/) >= 0 ? find(/date/, /value date/) : find(/date/);
  const cTime = find(/time/, /date/);
  const cAmt = find(/credit|deposit/) >= 0 ? find(/credit|deposit/) : find(/amount/);
  const cRef = find(/utr|rrn|ref|transaction id|txn id/);
  const cStatus = find(/status/);
  const cType = find(/^type$|dr\/cr|cr\/dr|debit\/credit/);

  const rows = []; let skipped = 0;
  for (const line of lines.slice(hi + 1)) {
    const c = splitCsvLine(line);
    if (c.length < 2) { skipped++; continue; }
    const date = parseDate(c[cDate]);
    const amount = amountOf(c[cAmt]);
    if (!date || !(amount > 0)) { skipped++; continue; }
    if (cStatus >= 0 && c[cStatus] && !/succ|complete|credit|paid|settled/i.test(c[cStatus])) { skipped++; continue; }
    if (cType >= 0 && c[cType] && /^(dr|debit)/i.test(c[cType])) { skipped++; continue; }
    const t = parseTime(cTime >= 0 ? c[cTime] : c[cDate]) || [12, 0, 0];
    const ts = new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), t[0], t[1], t[2]) - 5.5 * 3600e3).toISOString();
    const ref = (cRef >= 0 && c[cRef] ? c[cRef] : `${date}${t.join("")}${amount}`).replace(/[^A-Za-z0-9-]/g, "").slice(0, 40);
    rows.push({ date, ts, hour: t[0], amount: Math.round(amount * 100) / 100, ref, fee: amount > 2000 ? upiFee : 0 });
  }
  if (!rows.length) throw new ValidationError("No successful credit payments found in the file");
  return { rows, skipped, columns: { date: head[cDate], time: head[cTime] ?? null, amount: head[cAmt], ref: head[cRef] ?? null } };
}

// Daily check: UPI the bank actually received vs UPI the staff wrote in shift closings.
export function upiCheck(settings, upiRows, shifts, dates) {
  return dates.map((date) => {
    const st = upiRows.filter((r) => r.date === date);
    const statement = Math.round(st.reduce((a, r) => a + r.amount, 0));
    const entered = Math.round(shifts.filter((s) => s.date === date).reduce((a, s) => a + (s.upi || 0), 0));
    const has = st.length > 0;
    const diff = has ? statement - entered : null;
    return {
      date, payments: st.length, statement: has ? statement : null, entered, difference: diff,
      over2000: st.filter((r) => r.amount > 2000).length, fees: st.reduce((a, r) => a + (r.fee || 0), 0),
      status: !has ? "no-statement" : Math.abs(diff) > settings.cashToleranceRs ? "flag" : "ok"
    };
  });
}

// Sample statement for demos: built from the pump's own shift UPI totals for a day,
// with one ₹1,200 "payment" missing — the classic fake-payment-screenshot fraud.
export function sampleStatement(date, upiTotal, seed = 3) {
  let s = seed; const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const pays = []; let left = Math.round(upiTotal) - 1200;
  while (left > 0) {
    const a = Math.min(left, rand() < 0.6 ? [100, 150, 200, 250, 300, 500][Math.floor(rand() * 6)] : Math.round(500 + rand() * 3500));
    pays.push(a); left -= a;
  }
  const lines = ["Merchant Settlement Statement - SAMPLE (demo data)", "Transaction Date,Transaction Time,Description,UTR / Reference No,Credit Amount (INR),Status"];
  pays.forEach((a, i) => {
    const mins = Math.floor((i / pays.length) * 1380 + 30);
    const hh = String(Math.floor(mins / 60)).padStart(2, "0"), mm = String(mins % 60).padStart(2, "0");
    const [y, mo, d] = date.split("-");
    lines.push(`${d}-${mo}-${y},${hh}:${mm}:${String(Math.floor(rand() * 60)).padStart(2, "0")},UPI/P2M/Fuel,${(6e11 + Math.floor(rand() * 9e10)).toString()},"${a.toLocaleString("en-IN")}.00",SUCCESS`);
  });
  lines.push(`${date.slice(8)}-${date.slice(5, 7)}-${date.slice(0, 4)},23:58:10,UPI/P2M/Fuel,612345678901,"900.00",FAILED`);
  return lines.join("\n") + "\n";
}
