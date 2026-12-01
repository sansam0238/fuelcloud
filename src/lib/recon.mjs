// Pure business logic: no AWS calls here, so it can be unit-tested on a laptop.
import { cmToLitres, parseChartCsv } from "./dipchart.mjs";
import { findInsights, forecastDemand } from "./analytics.mjs";

export const DEFAULT_SETTINGS = {
  pumpName: "My Fuel Station",
  tolerancePct: 0.5,        // allowed stock variance as % of litres sold (evaporation / temperature)
  cashToleranceRs: 100,     // allowed cash difference per shift
  lowStockPct: 20,          // warn when a tank is below this % of capacity
  reorderPct: 30,           // forecast: order a tanker before stock falls below this %
  // margin = dealer commission per litre paid by the oil company (≈ ₹3–4 petrol, ₹2–3 diesel)
  products: [
    { id: "MS", name: "Petrol (MS)", rate: 104.5, margin: 4.0 },
    { id: "HSD", name: "Diesel (HSD)", rate: 92.3, margin: 2.8 }
  ],
  opex: { salaries: 120000, electricity: 25000, maintenance: 15000, other: 20000 },  // per month, ₹
  upiMdrFlat: 5,            // ₹ per UPI fuel payment above ₹2,000 (NPCI, from 15 Oct 2026)
  cardMdrPct: 0.9,          // % per card payment
  subscriptionPerMonth: 999,  // FuelCloud price per pump
  tanks: [
    { id: "T1", product: "MS", capacity: 15000, diameterCm: 200 },
    { id: "T2", product: "HSD", capacity: 20000, diameterCm: 230 }
  ],
  nozzles: [
    { id: "N1", tankId: "T1" },
    { id: "N2", tankId: "T1" },
    { id: "N3", tankId: "T2" },
    { id: "N4", tankId: "T2" }
  ]
};

const r2 = (n) => Math.round(n * 100) / 100;

export function addDays(date, n) {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function dateRange(from, to) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

function num(v, field) {
  const n = Number(v);
  if (v === "" || v === null || v === undefined || !Number.isFinite(n)) {
    throw new ValidationError(`${field} must be a number`);
  }
  return n;
}

export class ValidationError extends Error {}

export function isDate(s) {
  return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s));
}

// ---------- validation + enrichment of entries ----------

export function buildDip(body, settings) {
  if (!isDate(body.date)) throw new ValidationError("date must be YYYY-MM-DD");
  const tank = settings.tanks.find((t) => t.id === body.tankId);
  if (!tank) throw new ValidationError("unknown tank");
  let litres, cm;
  if (body.cm !== undefined && body.cm !== "") {
    cm = num(body.cm, "dip (cm)");
    if (cm < 0 || (tank.diameterCm && cm > tank.diameterCm)) throw new ValidationError("dip must be between 0 and the tank diameter");
    litres = cmToLitres(tank, cm);
    if (litres === null) throw new ValidationError(`no dip chart or diameter set for ${tank.id}; enter litres instead`);
  } else {
    litres = num(body.litres, "litres");
  }
  if (litres < 0 || litres > tank.capacity) throw new ValidationError("litres must be between 0 and tank capacity");
  return { date: body.date, tankId: tank.id, litres, ...(cm !== undefined ? { cm } : {}) };
}

export function buildReceipt(body, settings) {
  if (!isDate(body.date)) throw new ValidationError("date must be YYYY-MM-DD");
  const tank = settings.tanks.find((t) => t.id === body.tankId);
  if (!tank) throw new ValidationError("unknown tank");
  const litres = num(body.litres, "litres");
  if (litres <= 0) throw new ValidationError("litres must be positive");
  return { date: body.date, tankId: tank.id, litres, invoiceNo: String(body.invoiceNo || "").slice(0, 40) };
}

export function buildShift(body, settings) {
  if (!isDate(body.date)) throw new ValidationError("date must be YYYY-MM-DD");
  const shift = String(body.shift || "").trim().slice(0, 20);
  if (!shift) throw new ValidationError("shift is required");
  if (!Array.isArray(body.readings) || body.readings.length === 0) throw new ValidationError("add at least one nozzle reading");

  const readings = body.readings.map((rd) => {
    const nozzle = settings.nozzles.find((n) => n.id === rd.nozzleId);
    if (!nozzle) throw new ValidationError(`unknown nozzle ${rd.nozzleId}`);
    const tank = settings.tanks.find((t) => t.id === nozzle.tankId);
    const product = settings.products.find((p) => p.id === tank?.product);
    if (!product) throw new ValidationError(`nozzle ${nozzle.id} is not linked to a product`);
    const open = num(rd.open, `${nozzle.id} opening`);
    const close = num(rd.close, `${nozzle.id} closing`);
    const testing = rd.testing === undefined || rd.testing === "" ? 0 : num(rd.testing, `${nozzle.id} testing`);
    if (close < open) throw new ValidationError(`${nozzle.id}: closing reading is less than opening`);
    if (testing < 0 || testing > close - open) throw new ValidationError(`${nozzle.id}: testing litres invalid`);
    const litres = r2(close - open - testing);
    return { nozzleId: nozzle.id, tankId: tank.id, product: product.id, open, close, testing, litres, rate: product.rate, amount: r2(litres * product.rate) };
  });

  const pay = {};
  for (const k of ["cash", "upi", "card", "credit"]) {
    pay[k] = body[k] === undefined || body[k] === "" ? 0 : num(body[k], k);
    if (pay[k] < 0) throw new ValidationError(`${k} cannot be negative`);
  }
  const expected = r2(readings.reduce((s, r) => s + r.amount, 0));
  const collected = r2(pay.cash + pay.upi + pay.card + pay.credit);
  return {
    date: body.date, shift, attendant: String(body.attendant || "").slice(0, 40),
    readings, ...pay, expected, collected, difference: r2(collected - expected)
  };
}

// ---------- reconciliation ----------

// DSR (Daily Stock Register), the format Indian pumps already use:
//   Total stock          = opening dip (yesterday's closing) + receipts
//   Net sales by meter   = Σ nozzle (closing − opening − pump test)
//   Book stock           = total stock − net meter sales
//   Sales by dip         = total stock − today's closing dip
//   Variation            = closing dip − book stock   (negative = fuel missing)
//   Cumulative variation = running total over the selected period
export function reconcileStock(settings, dips, receipts, shifts, dates) {
  const dip = new Map(dips.map((d) => [`${d.date}#${d.tankId}`, d.litres]));
  const rows = [];
  for (const tank of settings.tanks) {
    let cumulative = 0;
    for (const date of dates) {
      const opening = dip.get(`${addDays(date, -1)}#${tank.id}`);
      const actual = dip.get(`${date}#${tank.id}`);
      const rec = r2(receipts.filter((r) => r.date === date && r.tankId === tank.id).reduce((s, r) => s + r.litres, 0));
      const tankReadings = shifts.filter((s) => s.date === date).flatMap((s) => s.readings).filter((r) => r.tankId === tank.id);
      const sales = r2(tankReadings.reduce((s, r) => s + r.litres, 0));
      const pumpTest = r2(tankReadings.reduce((s, r) => s + (r.testing || 0), 0));
      const row = {
        date, tankId: tank.id, product: tank.product, opening: opening ?? null, receipts: rec,
        totalStock: opening === undefined ? null : r2(opening + rec),
        grossMeterSales: r2(sales + pumpTest), pumpTest, sales, actualClosing: actual ?? null
      };
      if (opening === undefined || actual === undefined) {
        rows.push({ ...row, status: "incomplete", note: opening === undefined ? "previous day dip missing" : "today's dip missing", cumulative: r2(cumulative) });
        continue;
      }
      const expected = r2(opening + rec - sales);
      const variance = r2(actual - expected);
      cumulative += variance;
      const pct = sales > 0 ? r2((variance / sales) * 100) : 0;
      const allowed = Math.max(sales * settings.tolerancePct / 100, 5); // at least 5 L for dip-stick reading error
      rows.push({
        ...row, expectedClosing: expected, salesByDip: r2(opening + rec - actual),
        variance, variancePct: pct, cumulative: r2(cumulative),
        status: Math.abs(variance) > allowed ? "flag" : "ok"
      });
    }
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date) || a.tankId.localeCompare(b.tankId));
}

export function reconcileCash(settings, shifts) {
  return shifts.map((s) => ({
    date: s.date, shift: s.shift, attendant: s.attendant,
    expected: s.expected, collected: s.collected, difference: s.difference,
    status: Math.abs(s.difference) > settings.cashToleranceRs ? "flag" : "ok"
  }));
}

// ---------- owner dashboard ----------

export function buildDashboard(settings, dips, receipts, shifts, today) {
  const week = dateRange(addDays(today, -6), today);
  const month = dateRange(addDays(today, -29), today);
  const productIds = settings.products.map((p) => p.id);

  const dailySales = week.map((date) => {
    const row = { date };
    for (const p of productIds) {
      row[p] = r2(shifts.filter((s) => s.date === date).flatMap((s) => s.readings)
        .filter((r) => r.product === p).reduce((a, r) => a + r.litres, 0));
    }
    row.amount = r2(shifts.filter((s) => s.date === date).reduce((a, s) => a + s.expected, 0));
    return row;
  });

  const todayShifts = shifts.filter((s) => s.date === today);
  const todayTotals = {
    amount: r2(todayShifts.reduce((a, s) => a + s.expected, 0)),
    collected: r2(todayShifts.reduce((a, s) => a + s.collected, 0)),
    shifts: todayShifts.length,
    byProduct: Object.fromEntries(productIds.map((p) => [p, dailySales[dailySales.length - 1][p]]))
  };

  // Current stock = latest dip, minus anything sold / plus received after that dip date.
  const tanks = settings.tanks.map((tank) => {
    const tankDips = dips.filter((d) => d.tankId === tank.id).sort((a, b) => a.date.localeCompare(b.date));
    const last = tankDips[tankDips.length - 1];
    let stock = null;
    if (last) {
      const after = (d) => d.date > last.date;
      const sold = shifts.filter(after).flatMap((s) => s.readings).filter((r) => r.tankId === tank.id).reduce((a, r) => a + r.litres, 0);
      const got = receipts.filter((r) => after(r) && r.tankId === tank.id).reduce((a, r) => a + r.litres, 0);
      stock = r2(last.litres - sold + got);
    }
    const avgDaily = r2(dailySales.reduce((a, d) => a + (shiftsLitresForTank(shifts, d.date, tank.id)), 0) / 7);
    const pct = stock === null ? null : r2((stock / tank.capacity) * 100);
    const tankRow = {
      tankId: tank.id, product: tank.product, capacity: tank.capacity, stock, pct,
      lastDipDate: last?.date ?? null, avgDailySales: avgDaily,
      daysLeft: stock !== null && avgDaily > 0 ? r2(stock / avgDaily) : null,
    };
    tankRow.lowStock = (pct !== null && pct < settings.lowStockPct) || (tankRow.daysLeft !== null && tankRow.daysLeft < 2);
    return tankRow;
  });

  const stockMonth = reconcileStock(settings, dips, receipts, shifts, month);
  const stock = stockMonth.filter((r) => r.date >= week[0]);
  const cashMonth = reconcileCash(settings, shifts.filter((s) => s.date >= month[0]));
  const cash = cashMonth.filter((c) => c.date >= week[0]);
  const forecast = forecastDemand(settings, shifts, tanks, today);
  for (const f of forecast.tanks) {
    const t = tanks.find((x) => x.tankId === f.tankId);
    if (t) t.orderBy = f.orderBy;
  }
  return {
    today, todayTotals, dailySales, tanks,
    insights: findInsights(settings, stockMonth, cashMonth, today),
    forecast,
    alerts: [
      ...tanks.filter((t) => t.lowStock).map((t) => ({ type: "stock", text: `${t.tankId} (${t.product}) is at ${t.pct}% — about ${t.daysLeft ?? "?"} days left. Order a tanker.` })),
      ...stock.filter((r) => r.status === "flag").map((r) => ({ type: "variance", text: `${r.date} ${r.tankId}: stock variance ${r.variance} L (${r.variancePct}% of sales)` })),
      ...cash.filter((c) => c.status === "flag").map((c) => ({ type: "cash", text: `${c.date} ${c.shift} shift${c.attendant ? " (" + c.attendant + ")" : ""}: cash ${c.difference < 0 ? "short" : "excess"} by ₹${Math.abs(c.difference)}` }))
    ]
  };
}

function shiftsLitresForTank(shifts, date, tankId) {
  return shifts.filter((s) => s.date === date).flatMap((s) => s.readings).filter((r) => r.tankId === tankId).reduce((a, r) => a + r.litres, 0);
}

export function validateSettings(body) {
  const s = { ...DEFAULT_SETTINGS, ...body };
  s.pumpName = String(s.pumpName || "").slice(0, 60) || DEFAULT_SETTINGS.pumpName;
  for (const k of ["tolerancePct", "cashToleranceRs", "lowStockPct", "reorderPct", "upiMdrFlat", "cardMdrPct", "subscriptionPerMonth"]) s[k] = num(s[k] ?? DEFAULT_SETTINGS[k], k);
  const o = { ...DEFAULT_SETTINGS.opex, ...(s.opex || {}) };
  s.opex = Object.fromEntries(Object.keys(DEFAULT_SETTINGS.opex).map((k) => [k, num(o[k], `monthly ${k}`)]));
  if (!Array.isArray(s.products) || !s.products.length) throw new ValidationError("at least one product needed");
  s.products = s.products.map((p) => ({
    id: String(p.id).slice(0, 10), name: String(p.name || p.id).slice(0, 40), rate: num(p.rate, `rate of ${p.id}`),
    margin: num(p.margin ?? (p.id === "HSD" ? 2.8 : 4), `dealer margin of ${p.id}`)
  }));
  s.tanks = (s.tanks || []).map((t) => {
    if (!s.products.find((p) => p.id === t.product)) throw new ValidationError(`tank ${t.id} has unknown product`);
    const out = { id: String(t.id).slice(0, 10), product: t.product, capacity: num(t.capacity, `capacity of ${t.id}`) };
    if (t.diameterCm !== undefined && t.diameterCm !== "" && t.diameterCm !== null) out.diameterCm = num(t.diameterCm, `diameter of ${t.id}`);
    const chart = typeof t.dipChart === "string" ? parseChartCsv(t.dipChart) : t.dipChart;
    if (Array.isArray(chart) && chart.length) {
      if (chart.length < 2 || chart.length > 600) throw new ValidationError(`dip chart for ${t.id} needs 2–600 rows`);
      out.dipChart = chart.map(([c, l]) => [num(c, "chart cm"), num(l, "chart litres")]).sort((a, b) => a[0] - b[0]);
    }
    return out;
  });
  s.nozzles = (s.nozzles || []).map((n) => {
    if (!s.tanks.find((t) => t.id === n.tankId)) throw new ValidationError(`nozzle ${n.id} has unknown tank`);
    return { id: String(n.id).slice(0, 10), tankId: n.tankId };
  });
  return s;
}
