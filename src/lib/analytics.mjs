// Smart insights and demand forecasting.
// These are lightweight statistical models (no training infrastructure needed), so they run
// inside the same Lambda in milliseconds and cost nothing extra.

const r2 = (n) => Math.round(n * 100) / 100;
const addDays = (date, n) => {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const dow = (date) => new Date(date + "T00:00:00Z").getUTCDay();
const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function median(a) {
  const s = [...a].sort((x, y) => x - y), m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// P(X >= k) for X ~ Binomial(n, 0.5): chance of seeing k or more "short" days by pure luck.
function binomTail(n, k) {
  let p = 0;
  for (let i = k; i <= n; i++) {
    let c = 1;
    for (let j = 0; j < i; j++) c = (c * (n - j)) / (j + 1);
    p += c / 2 ** n;
  }
  return p;
}

// ---------------------------------------------------------------- insights
export function findInsights(settings, stockRows, cashRows, today) {
  const out = [];
  const weekStart = addDays(today, -6);

  for (const tank of settings.tanks) {
    const rows = stockRows.filter((r) => r.tankId === tank.id && r.status !== "incomplete");
    const recent = rows.filter((r) => r.date >= weekStart);

    // 1) Slow leak / meter drift / pilferage — sign test on the last 7 days.
    //    Each day can be inside tolerance, but being short almost every day is not random.
    if (recent.length >= 5) {
      const short = recent.filter((r) => r.variance < 0).length;
      const total = r2(recent.reduce((a, r) => a + r.variance, 0));
      const sales = recent.reduce((a, r) => a + r.sales, 0);
      const p = binomTail(recent.length, short);
      const pct = sales > 0 ? r2((total / sales) * 100) : 0;
      if (p < 0.07 && total < 0 && Math.abs(pct) >= 0.1) {
        out.push({
          severity: recent.every((r) => r.status === "ok") ? "medium" : "high",
          kind: "trend", tankId: tank.id,
          title: `${tank.id} (${tank.product}): fuel short on ${short} of the last ${recent.length} days`,
          detail: `Total ${Math.abs(total)} L missing (${Math.abs(pct)}% of sales). ` +
            (recent.every((r) => r.status === "ok")
              ? "Every single day was within tolerance, so the normal check did not flag it, but a steady one-way loss is very unlikely to be chance"
              : "The loss is consistent across days, not a one-off") + ` (p = ${r2(p)}).`,
          action: "Check for a slow leak, get the nozzles calibrated, and verify the dip readings are taken correctly."
        });
      }
    }

    // 2) Statistical outlier — robust z-score (median / MAD) of daily variance % over 30 days.
    if (rows.length >= 8) {
      const vals = rows.map((r) => r.variancePct);
      const med = median(vals);
      const mad = median(vals.map((v) => Math.abs(v - med))) || 0.05;
      for (const r of recent) {
        const z = (0.6745 * (r.variancePct - med)) / mad;
        if (Math.abs(z) > 3.5 && r.status === "ok") {
          out.push({
            severity: "medium", kind: "outlier", tankId: tank.id,
            title: `${r.date} ${tank.id}: unusual variance for this tank`,
            detail: `Variance was ${r.variancePct}% while this tank is normally around ${r2(med)}%. It is within tolerance, but statistically unusual (score ${r2(z)}).`,
            action: "Recheck that day's dip and meter readings."
          });
        }
      }
    }
  }

  // 3) Repeat cash shortages by the same attendant over 30 days.
  const byPerson = new Map();
  for (const c of cashRows) {
    if (!c.attendant) continue;
    const p = byPerson.get(c.attendant) || { shifts: 0, short: 0, amount: 0 };
    p.shifts++;
    if (c.difference < -settings.cashToleranceRs) { p.short++; p.amount += -c.difference; }
    byPerson.set(c.attendant, p);
  }
  for (const [name, p] of byPerson) {
    if (p.short >= 2) {
      out.push({
        severity: p.short >= 3 ? "high" : "medium", kind: "attendant",
        title: `${name}: cash short in ${p.short} of ${p.shifts} shifts`,
        detail: `Total shortage ₹${r2(p.amount).toLocaleString("en-IN")} in the last 30 days.`,
        action: "Review those shifts' UPI/card slips with the attendant before deciding anything."
      });
    }
  }
  return out.sort((a, b) => (a.severity === "high" ? -1 : 1) - (b.severity === "high" ? -1 : 1));
}

// ---------------------------------------------------------------- forecast
// Model: 7-day moving average × day-of-week factor (weekly seasonality), learned per tank
// from up to 28 days of history. Back-tested on the last 7 days to report accuracy (MAPE).
export function forecastDemand(settings, shifts, tanks, today) {
  const history = (tankId) => {
    const m = new Map();
    for (const s of shifts) {
      if (s.date > today || s.date < addDays(today, -27)) continue;
      const l = s.readings.filter((r) => r.tankId === tankId).reduce((a, r) => a + r.litres, 0);
      m.set(s.date, (m.get(s.date) || 0) + l);
    }
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([date, litres]) => ({ date, litres }));
  };

  const predictFrom = (hist) => {
    if (hist.length < 3) return null;
    const last7 = hist.slice(-7);
    const base = last7.reduce((a, d) => a + d.litres, 0) / last7.length;
    const mean = hist.reduce((a, d) => a + d.litres, 0) / hist.length;
    const factor = Array(7).fill(1);
    if (hist.length >= 14 && mean > 0) {
      for (let k = 0; k < 7; k++) {
        const days = hist.filter((d) => dow(d.date) === k);
        if (days.length >= 2) factor[k] = Math.min(1.3, Math.max(0.7, days.reduce((a, d) => a + d.litres, 0) / days.length / mean));
      }
    }
    return (date) => base * factor[dow(date)];
  };

  const outTanks = [];
  for (const tank of settings.tanks) {
    const hist = history(tank.id);
    const predict = predictFrom(hist);
    const live = tanks.find((t) => t.tankId === tank.id);
    if (!predict) { outTanks.push({ tankId: tank.id, product: tank.product, enoughData: false }); continue; }

    // Back-test: forecast each of the last 7 days using only the days before it.
    const errs = [];
    for (const d of hist.slice(-7)) {
      const before = hist.filter((h) => h.date < d.date);
      const p = predictFrom(before);
      if (p && d.litres > 0) errs.push(Math.abs(p(d.date) - d.litres) / d.litres);
    }

    const next = [];
    let stock = live?.stock ?? null, orderBy = null;
    const reorderAt = (settings.reorderPct ?? 30) / 100 * tank.capacity;
    for (let i = 1; i <= 7; i++) {
      const date = addDays(today, i);
      const litres = Math.round(predict(date));
      if (stock !== null) {
        stock -= litres;
        if (orderBy === null && stock < reorderAt) orderBy = addDays(date, -1) < today ? today : addDays(date, -1);
      }
      next.push({ date, day: DAY[dow(date)], litres, projectedStock: stock === null ? null : Math.max(0, Math.round(stock)) });
    }
    outTanks.push({
      tankId: tank.id, product: tank.product, enoughData: true, next, orderBy,
      weekTotal: next.reduce((a, d) => a + d.litres, 0),
      accuracyPct: errs.length ? r2(100 - (errs.reduce((a, e) => a + e, 0) / errs.length) * 100) : null
    });
  }

  const products = settings.products.map((p) => {
    const litres = outTanks.filter((t) => t.product === p.id && t.enoughData).reduce((a, t) => a + t.weekTotal, 0);
    return { product: p.id, name: p.name, litres, revenue: Math.round(litres * p.rate) };
  });
  return { method: "7-day moving average × day-of-week seasonality", tanks: outTanks, products };
}
