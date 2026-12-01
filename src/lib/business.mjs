// The pump's business numbers (P&L) for a period, in the terms an investor uses.
//   Revenue      = litres sold × retail rate
//   COGS         = litres × (retail rate − dealer commission)   (fuel bought from the oil company)
//   Gross profit = Revenue − COGS = litres × dealer commission
//   Gross margin = Gross profit ÷ Revenue
//   Operating expenses = salaries + electricity + maintenance + other + payment fees (MDR)
//   EBITDA / net operating profit = Gross profit − Operating expenses
//   Break-even  = litres per day needed so that gross profit covers operating expenses
//   Leakage     = fuel missing (stock variance) at cost + cash shortages
const r2 = (n) => Math.round(n * 100) / 100;

export function pumpPnL(settings, shifts, stockRows, days, payment) {
  const products = settings.products.map((p) => {
    const litres = shifts.flatMap((s) => s.readings).filter((r) => r.product === p.id).reduce((a, r) => a + r.litres, 0);
    const margin = p.margin ?? (p.id === "HSD" ? 2.8 : 4);
    return {
      id: p.id, name: p.name, litres: Math.round(litres), rate: p.rate, margin,
      revenue: Math.round(litres * p.rate), cogs: Math.round(litres * (p.rate - margin)), grossProfit: Math.round(litres * margin)
    };
  });
  const revenue = products.reduce((a, p) => a + p.revenue, 0);
  const grossProfit = products.reduce((a, p) => a + p.grossProfit, 0);
  const litres = products.reduce((a, p) => a + p.litres, 0);
  const scale = days / 30;
  const o = settings.opex || {};
  const opex = {
    salaries: Math.round((o.salaries ?? 120000) * scale),
    electricity: Math.round((o.electricity ?? 25000) * scale),
    maintenance: Math.round((o.maintenance ?? 15000) * scale),
    other: Math.round((o.other ?? 20000) * scale),
    paymentFees: Math.round(payment.mdr)
  };
  const totalOpex = Object.values(opex).reduce((a, b) => a + b, 0);
  const operatingProfit = grossProfit - totalOpex;
  const marginPerL = litres ? grossProfit / litres : 0;
  const breakEvenLitresPerDay = marginPerL ? Math.round(totalOpex / days / marginPerL) : null;

  const missing = stockRows.filter((r) => r.variance < 0);
  const fuelLossLitres = Math.round(-missing.reduce((a, r) => a + r.variance, 0));
  const costPerL = Object.fromEntries(products.map((p) => [p.id, p.rate - p.margin]));
  const fuelLossValue = Math.round(-missing.reduce((a, r) => a + r.variance * (costPerL[r.product] ?? 95), 0));
  const cashShort = Math.round(-shifts.filter((s) => s.difference < 0).reduce((a, s) => a + s.difference, 0));
  const leakage = fuelLossValue + cashShort;
  const subscription = (settings.subscriptionPerMonth ?? 999) * scale;

  return {
    days, litres, litresPerDay: Math.round(litres / days), revenue, cogs: revenue - grossProfit, grossProfit,
    grossMarginPct: revenue ? r2(100 * grossProfit / revenue) : 0, products, opex, totalOpex, operatingProfit,
    operatingMarginPct: revenue ? r2(100 * operatingProfit / revenue) : 0,
    breakEvenLitresPerDay, safetyMarginPct: breakEvenLitresPerDay ? r2(100 * (litres / days - breakEvenLitresPerDay) / (litres / days)) : null,
    payment: { ...payment, mdr: Math.round(payment.mdr) },
    leakage: { fuelLossLitres, fuelLossValue, cashShort, total: leakage, pctOfGrossProfit: grossProfit ? r2(100 * leakage / grossProfit) : 0 },
    fuelcloud: { subscription: Math.round(subscription), roi: subscription ? r2(leakage / subscription) : null }
  };
}
