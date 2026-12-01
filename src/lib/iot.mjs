// IoT tank gauges. A certified automatic tank gauge (ATG) publishes MQTT messages to
// AWS IoT Core on topic  fuelcloud/<pumpId>/tank/<tankId>;  an IoT topic rule invokes a Lambda
// that calls saveReading(). (In this project the gauge is simulated: scripts/tank-sensor.mjs.)
//
// Message: { litres? | levelCm?, temperatureC, waterMm, ts? }
//   waterMm: water collected at the tank bottom — above 20 mm risks contaminated fuel.
import * as db from "./db.mjs";
import { cmToLitres } from "./dipchart.mjs";
import { publish } from "./summary.mjs";

const r1 = (n) => Math.round(n * 10) / 10;
const WATER_LIMIT_MM = 20;
const ALERT_EVERY_MS = 60 * 60e3;          // at most one alert of each kind per tank per hour

export async function saveReading(pumpId, msg, settings, now = new Date()) {
  const tank = settings.tanks.find((t) => t.id === msg.tankId);
  if (!tank) throw new Error(`unknown tank ${msg.tankId}`);
  let litres = Number(msg.litres);
  if (!Number.isFinite(litres) && Number.isFinite(Number(msg.levelCm))) litres = cmToLitres(tank, Number(msg.levelCm));
  if (!Number.isFinite(litres) || litres < 0 || litres > tank.capacity * 1.02) throw new Error("bad level reading");
  const ts = msg.ts && !isNaN(Date.parse(msg.ts)) ? new Date(msg.ts).toISOString() : now.toISOString();
  const date = new Date(Date.parse(ts) + 5.5 * 3600e3).toISOString().slice(0, 10);
  const reading = {
    tankId: tank.id, product: tank.product, litres: Math.round(litres), pct: r1(100 * litres / tank.capacity),
    temperatureC: Number.isFinite(Number(msg.temperatureC)) ? r1(Number(msg.temperatureC)) : null,
    waterMm: Number.isFinite(Number(msg.waterMm)) ? r1(Number(msg.waterMm)) : null, ts
  };

  const [prev] = (await db.listEntries(pumpId, "SENSORLIVE", "0", "0")).filter((x) => x.tankId === tank.id);
  const lastAlert = { ...(prev?.lastAlert || {}) };
  const alerts = [];
  const due = (kind) => !lastAlert[kind] || Date.parse(ts) - Date.parse(lastAlert[kind]) > ALERT_EVERY_MS;
  if (reading.pct < settings.lowStockPct && due("low")) {
    alerts.push({ kind: "low", subject: `${settings.pumpName}: ${tank.id} ${tank.product} low (${reading.pct}%)`,
      message: `Tank sensor reports ${reading.litres.toLocaleString("en-IN")} L in ${tank.id} (${reading.pct}% of ${tank.capacity.toLocaleString("en-IN")} L). Order a tanker.` });
  }
  if (reading.waterMm !== null && reading.waterMm > WATER_LIMIT_MM && due("water")) {
    alerts.push({ kind: "water", subject: `${settings.pumpName}: WATER in ${tank.id} (${reading.waterMm} mm)`,
      message: `Tank sensor detects ${reading.waterMm} mm of water at the bottom of ${tank.id}. Stop sales from this tank, check for leakage/contamination, and inform the oil company.` });
  }
  for (const a of alerts) { await publish(a.subject, a.message); lastAlert[a.kind] = ts; }

  await db.putEntry(pumpId, "SENSORLIVE", { date: "0", ...reading, lastAlert }, "iot", tank.id);
  const hhmmss = new Date(Date.parse(ts) + 5.5 * 3600e3).toISOString().slice(11, 19);
  await db.putEntry(pumpId, "SENSOR", { date, ...reading, ttl: Math.floor(Date.parse(ts) / 1000) + 3 * 86400 }, "iot", `${hhmmss}-${tank.id}`);
  return { reading, alerts: alerts.map((a) => a.kind) };
}

export async function latestSensors(pumpId) {
  return (await db.listEntries(pumpId, "SENSORLIVE", "0", "0")).map(({ lastAlert, by, kind, id, sk, ...r }) => r);
}

export async function sensorHistory(pumpId, date) {
  const rows = await db.listEntries(pumpId, "SENSOR", date, date);
  const byTank = {};
  for (const r of rows.sort((a, b) => a.ts.localeCompare(b.ts))) (byTank[r.tankId] ??= []).push({ ts: r.ts, litres: r.litres });
  for (const k in byTank) byTank[k] = byTank[k].slice(-120);
  return byTank;
}
