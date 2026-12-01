// Machine learning helpers. Everything runs inside Lambda in milliseconds (no GPU / SageMaker).

const r2 = (n) => Math.round(n * 100) / 100;
const dowOf = (date) => new Date(date + "T00:00:00Z").getUTCDay();
const addDays = (date, n) => {
  const d = new Date(date + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// Sales done by fractional hour t (e.g. 14.5 = half past two).
export function soldBy(hourly, t) {
  const h = Math.floor(t);
  let s = 0;
  for (let i = 0; i < Math.min(h, 24); i++) s += hourly[i];
  if (h < 24) s += hourly[h] * (t - h);
  return s;
}

// Solve (XᵀX + λI) w = Xᵀy with Gaussian elimination. Intercept is not penalised.
export function ridgeFit(X, y, lambda = 1) {
  const n = X.length, p = X[0].length;
  // standardise features (except intercept column 0) so λ treats them equally
  const mu = Array(p).fill(0), sd = Array(p).fill(1);
  for (let j = 1; j < p; j++) {
    mu[j] = X.reduce((a, r) => a + r[j], 0) / n;
    sd[j] = Math.sqrt(X.reduce((a, r) => a + (r[j] - mu[j]) ** 2, 0) / n) || 1;
  }
  const Z = X.map((r) => r.map((v, j) => (j === 0 ? 1 : (v - mu[j]) / sd[j])));
  const A = Array.from({ length: p }, (_, i) => Array.from({ length: p }, (_, j) =>
    Z.reduce((a, r) => a + r[i] * r[j], 0) + (i === j && i > 0 ? lambda : 0)));
  const b = Array.from({ length: p }, (_, i) => Z.reduce((a, r, k) => a + r[i] * y[k], 0));
  for (let c = 0; c < p; c++) {                       // elimination with partial pivoting
    let piv = c;
    for (let r = c + 1; r < p; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    [A[c], A[piv]] = [A[piv], A[c]]; [b[c], b[piv]] = [b[piv], b[c]];
    if (Math.abs(A[c][c]) < 1e-12) continue;
    for (let r = 0; r < p; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let k = c; k < p; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  const w = b.map((v, i) => (Math.abs(A[i][i]) < 1e-12 ? 0 : v / A[i][i]));
  return (x) => x.reduce((a, v, j) => a + w[j] * (j === 0 ? 1 : (v - mu[j]) / sd[j]), 0);
}

// ======================================================================
// Long-range turnover forecast: 1, 3, 6, 12 months ahead, from monthly history.
//   Model: seasonal trend regression on log(litres):  log y = a + b·t + s[month]
//   (ridge-regularised so it still works with 12–24 months of data)
//   Baseline: seasonal naive (same month last year × recent growth).
//   Back-test: train on all but the last 6 months, predict those 6, compare errors (MAPE).
// ======================================================================
const monthAdd = (ym, n) => { const [y, m] = ym.split("-").map(Number); const d = new Date(Date.UTC(y, m - 1 + n, 1)); return d.toISOString().slice(0, 7); };
const monthIdx = (ym) => Number(ym.slice(5, 7)) - 1;

function seasonalTrend(series) {
  const X = series.map((p, i) => [1, i, ...Array.from({ length: 12 }, (_, k) => (monthIdx(p.month) === k ? 1 : 0))]);
  const f = ridgeFit(X, series.map((p) => Math.log(Math.max(p.value, 1))), 0.3);
  const resid = series.map((p, i) => Math.log(Math.max(p.value, 1)) - f(X[i]));
  const sigma = Math.sqrt(resid.reduce((a, r) => a + r * r, 0) / Math.max(1, resid.length - 3));
  const n = series.length, last = series[n - 1].month;
  return { sigma, predict: (h) => { const m = monthAdd(last, h); return Math.exp(f([1, n - 1 + h, ...Array.from({ length: 12 }, (_, k) => (monthIdx(m) === k ? 1 : 0))])); } };
}

function seasonalNaive(series) {
  const n = series.length;
  const last12 = series.slice(-12).reduce((a, p) => a + p.value, 0);
  const prev12 = series.slice(-24, -12).reduce((a, p) => a + p.value, 0);
  const growth = n >= 24 && prev12 > 0 ? last12 / prev12 : 1;
  return { predict: (h) => { const src = series[n - 12 + ((h - 1) % 12)]; return (src ? src.value : series[n - 1].value) * growth ** Math.ceil(h / 12); } };
}

function backtest(series, maker, k = 6) {
  if (series.length < 12 + k) return null;
  const train = series.slice(0, -k), test = series.slice(-k);
  const m = maker(train);
  return r2(100 * test.reduce((a, p, i) => a + Math.abs(m.predict(i + 1) - p.value) / p.value, 0) / k);
}

// history: [{month:"2025-01", litres:{MS:..,HSD:..}}]   economics: {products:[{id,rate,margin}], opexPerMonth, feePct}
export function forecastMonths(history, economics, horizon = 12) {
  const hist = [...history].filter((h) => /^\d{4}-\d{2}$/.test(h.month)).sort((a, b) => a.month.localeCompare(b.month));
  if (hist.length < 12) return { enoughData: false, needMonths: 12 - hist.length, history: hist };
  const products = economics.products;
  const perProduct = {}, models = [];
  for (const p of products) {
    const series = hist.map((h) => ({ month: h.month, value: Number(h.litres?.[p.id] || 0) }));
    if (series.every((s) => s.value === 0)) continue;
    const errST = backtest(series, seasonalTrend), errSN = backtest(series, seasonalNaive);
    const useST = errSN === null || errST === null || errST <= errSN;
    const model = useST ? seasonalTrend(series) : seasonalNaive(series);
    // Honest uncertainty: never narrower than the back-test error.
    const sigma = Math.max(useST ? model.sigma : seasonalTrend(series).sigma, ((useST ? errST : errSN) ?? 5) / 100);
    perProduct[p.id] = { model, sigma };
    models.push({ product: p.id, chosen: useST ? "Seasonal trend regression" : "Seasonal naive", seasonalTrendMape: errST, seasonalNaiveMape: errSN });
  }
  const last = hist[hist.length - 1].month;
  const months = [];
  for (let h = 1; h <= horizon; h++) {
    const month = monthAdd(last, h);
    let revenue = 0, gross = 0, litres = 0, var2 = 0;
    const byProduct = {};
    for (const p of products) {
      const pp = perProduct[p.id];
      if (!pp) continue;
      const l = pp.model.predict(h);
      byProduct[p.id] = Math.round(l);
      litres += l; revenue += l * p.rate; gross += l * p.margin;
      var2 += (l * p.rate * pp.sigma) ** 2;
    }
    const opex = economics.opexPerMonth + revenue * economics.feePct / 100;
    months.push({
      month, litres: Math.round(litres), byProduct, revenue: Math.round(revenue), grossProfit: Math.round(gross),
      opex: Math.round(opex), netProfit: Math.round(gross - opex), revSigma: Math.sqrt(var2) * Math.sqrt(1 + h / 12)
    });
  }
  const sumTo = (n) => {
    const ms = months.slice(0, n);
    const revenue = ms.reduce((a, m) => a + m.revenue, 0);
    const sd = ms.reduce((a, m) => a + m.revSigma, 0);   // errors in nearby months move together → add, don't root-sum
    const gm = revenue ? ms.reduce((a, m) => a + m.grossProfit, 0) / revenue : 0;
    const opex = ms.reduce((a, m) => a + m.opex, 0);
    return {
      months: n, litres: ms.reduce((a, m) => a + m.litres, 0), revenue, revenueLow: Math.round(revenue - 1.28 * sd), revenueHigh: Math.round(revenue + 1.28 * sd),
      grossProfit: ms.reduce((a, m) => a + m.grossProfit, 0), netProfit: ms.reduce((a, m) => a + m.netProfit, 0),
      netLow: Math.round((revenue - 1.28 * sd) * gm - opex), netHigh: Math.round((revenue + 1.28 * sd) * gm - opex)
    };
  };
  const last12 = hist.slice(-12), prev12 = hist.slice(-24, -12);
  const litresOf = (arr) => arr.reduce((a, h) => a + products.reduce((b, p) => b + Number(h.litres?.[p.id] || 0), 0), 0);
  return {
    enoughData: true, lastActual: last, history: hist, models,
    months: months.map(({ revSigma, ...m }) => ({ ...m, low: Math.round(m.revenue - 1.28 * revSigma), high: Math.round(m.revenue + 1.28 * revSigma) })),
    totals: [1, 3, 6, 12].filter((n) => n <= horizon).map(sumTo),
    yoyGrowthPct: prev12.length === 12 ? r2(100 * (litresOf(last12) / litresOf(prev12) - 1)) : null,
    assumptions: "Today's retail rates, dealer commission and monthly expenses stay the same."
  };
}

// Demo: 24 months of monthly sales with ~6%/yr growth, festive (Oct–Nov) and monsoon (Jul–Aug) seasonality.
export function demoMonthlyHistory(lastMonth, base = { MS: 48000, HSD: 80000 }, seed = 11) {
  let s = seed; const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const season = [1.0, 0.96, 1.03, 1.02, 1.05, 1.02, 0.92, 0.9, 0.97, 1.08, 1.1, 1.03];
  const out = [];
  for (let i = 23; i >= 0; i--) {
    const month = monthAdd(lastMonth, -i);
    const growth = 1.06 ** (-i / 12);
    const k = season[monthIdx(month)] * growth;
    out.push({ month, litres: { MS: Math.round(base.MS * k * (0.97 + rand() * 0.06)), HSD: Math.round(base.HSD * k * (0.97 + rand() * 0.06)) } });
  }
  return out;
}
