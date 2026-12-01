// Photo of the handwritten shift register → meter readings and collections.
// Amazon Textract (cloud OCR, handles handwriting) reads the photo straight from S3;
// this module turns its text lines into form values. Staff always check before saving.
import { ValidationError } from "./recon.mjs";

let stub = null;                                   // offline mode / tests: fixed OCR lines
export function setTextractStub(fn) { stub = fn; }

// Returns [{text, top, left, conf}] for every LINE Textract found.
export async function readLines(bucket, key) {
  if (stub) return stub(key);
  const { TextractClient, DetectDocumentTextCommand } = await import("@aws-sdk/client-textract");
  const r = await new TextractClient({}).send(new DetectDocumentTextCommand({ Document: { S3Object: { Bucket: bucket, Name: key } } }));
  return (r.Blocks || []).filter((b) => b.BlockType === "LINE").map((b) => ({
    text: b.Text, conf: Math.round(b.Confidence), top: b.Geometry.BoundingBox.Top, left: b.Geometry.BoundingBox.Left,
    height: b.Geometry.BoundingBox.Height
  }));
}

const numbersIn = (s) => (String(s).replace(/(\d),(?=\d)/g, "$1").match(/\d+(?:\.\d+)?/g) || []).map(Number);

// Groups text lines that sit on the same row of the page (Textract may split a row into pieces).
function rows(lines) {
  const sorted = [...lines].sort((a, b) => a.top - b.top);
  const out = [];
  for (const l of sorted) {
    const row = out.find((r) => Math.abs(r.top - l.top) < Math.max(0.012, (l.height || 0.02) * 0.6));
    if (row) { row.parts.push(l); row.top = (row.top + l.top) / 2; } else out.push({ top: l.top, parts: [l] });
  }
  return out.map((r) => {
    const parts = r.parts.sort((a, b) => (a.left ?? 0) - (b.left ?? 0));
    return { text: parts.map((p) => p.text).join(" "), conf: Math.min(...parts.map((p) => p.conf ?? 99)) };
  });
}

// Handwriting fixes: "NI", "Nl", "N|" → N1; "O" inside numbers → 0.
const clean = (t) => String(t)
  .replace(/\b([Nn])\s*[Il|!]\b/g, "$11")
  .replace(/(\d)[Oo](?=\d|\.|\b)/g, "$10").replace(/\b[Oo](?=\d)/g, "0")
  .replace(/(?<=[\d.,])[Il|]|\b[Il|](?=[\d.,])/g, "1");

export function parseRegister(lines, settings) {
  const rs = rows(lines.map((l) => ({ ...l, text: clean(l.text) })));
  const readings = [], found = [];
  for (const n of settings.nozzles) {
    const num = n.id.replace(/\D/g, "");
    const re = new RegExp(`(^|\\b)(n|nz|nozzle|no\\.?)\\s*-?\\s*${num}\\b`, "i");
    const row = rs.find((r) => re.test(r.text));
    if (!row) continue;
    const nums = numbersIn(row.text.replace(re, " ")).filter((v) => v !== Number(num));
    const big = nums.filter((v) => v >= 100);
    if (big.length < 2) continue;
    const [open, close] = big.slice(0, 2).sort((a, b) => a - b);
    const small = nums.filter((v) => v < 100);
    readings.push({ nozzleId: n.id, open, close, testing: small.length ? small[small.length - 1] : 0, conf: row.conf });
    found.push(row.text);
  }
  const payments = {};
  const keys = { cash: /\bcash\b/i, upi: /\b(upi|gpay|phonepe|paytm)\b/i, card: /\b(card|pos|swipe)\b/i, credit: /\b(credit|fleet|udhar|udhaar)\b/i };
  for (const [k, re] of Object.entries(keys)) {
    const row = rs.find((r) => re.test(r.text));
    const nums = row ? numbersIn(row.text) : [];
    if (nums.length) payments[k] = nums[nums.length - 1];
  }
  let attendant = null;
  const att = rs.find((r) => /(attendant|staff|name|dsm)\s*[:\-]/i.test(r.text));
  if (att) attendant = att.text.split(/[:\-]/).slice(1).join(" ").trim().slice(0, 40) || null;
  if (!readings.length && !Object.keys(payments).length) throw new ValidationError("Couldn't find nozzle readings in the photo. Write each row as “N1  opening  closing” and try a clearer photo.");
  return { readings, payments, attendant, lines: rs.map((r) => r.text), minConfidence: Math.min(...readings.map((r) => r.conf), 100) };
}

// The sample register photo shipped with the app contains exactly these lines (used offline).
export const SAMPLE_REGISTER_LINES = [
  "FuelCloud Pump - Shift Register",
  "Date: 01/12/2026   Shift: Morning",
  "Attendant: Ramesh",
  "Nozzle   Opening   Closing   Test",
  "N1  123456.5  124180.0  5",
  "N2  160240.0  161012.5  0",
  "N3  174880.0  176230.0  5",
  "N4  211650.0  212905.5  0",
  "Cash  1,63,440",
  "UPI  1,71,200",
  "Card  38,500",
  "Credit  22,700"
].map((text, i) => ({ text, conf: 97, top: 0.06 + i * 0.07, left: 0.08, height: 0.03 }));
