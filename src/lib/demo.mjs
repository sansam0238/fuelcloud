// Generates 3 weeks of realistic sample data for presentations (no real pump data needed).
// Problems are planted on purpose so every feature has something to catch:
//   - a one-day stock loss on the petrol tank (4 days ago)        -> tolerance alert
//   - a slow leak on the diesel tank over the last 7 days,
//     each day inside tolerance                                   -> "smart insight" sign test
//   - one attendant short on cash in 3 evening shifts             -> attendant pattern
//   - higher sales on weekends                                    -> forecast seasonality
//   - a "truckers' tea & breakfast" offer in week 2 lifts diesel ~9% -> offer ROI report
import { addDays, buildShift } from "./recon.mjs";
import { geometricLitres } from "./dipchart.mjs";

const DAYS = 21;
const PROMO_FROM = 8, PROMO_TO = 14;
export const DEMO_OFFER_ID = "demo-truck";

// The demo offer that matches the uplift above (week 2 of the demo period).
export function demoOffers(settings, lastDay) {
  const start = addDays(lastDay, -DAYS);
  return [
    { id: DEMO_OFFER_ID, date: addDays(start, PROMO_FROM), name: "Truckers' tea & breakfast", startDate: addDays(start, PROMO_FROM), endDate: addDays(start, PROMO_TO),
      festival: "", product: "HSD", vehicle: "TRUCK", minLitres: 100, minAmount: null, reward: "Free tea + breakfast for driver and helper", rewardCost: 60, stock: null, active: true },
    { id: "demo-xmas", date: "2026-12-20", name: "Christmas treat", startDate: "2026-12-20", endDate: "2026-12-26", festival: "Christmas",
      product: "ANY", vehicle: "4W", minLitres: null, minAmount: 500, reward: "Free plum cake slice + Santa cap for kids", rewardCost: 40, stock: 600, active: true }
  ];
}

// Dip in cm for a given volume (inverse of the dip chart), for realistic display.
function litresToCm(tank, litres) {
  if (!tank.diameterCm) return undefined;
  let lo = 0, hi = tank.diameterCm;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    (geometricLitres(tank, mid) < litres ? (lo = mid) : (hi = mid));
  }
  return Math.round(lo * 10) / 10;
}

export function demoData(settings, today) {
  let seed = 42;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

  const dips = [], receipts = [], shifts = [];
  const meter = Object.fromEntries(settings.nozzles.map((n, i) => [n.id, 100000 + i * 37000]));
  const stock = Object.fromEntries(settings.tanks.map((t) => [t.id, Math.round(t.capacity * 0.6)]));
  const start = addDays(today, -DAYS);
  const dip = (date, t) => ({ date, tankId: t.id, litres: stock[t.id], ...(t.diameterCm ? { cm: litresToCm(t, stock[t.id]) } : {}) });
  for (const t of settings.tanks) dips.push(dip(start, t));
  const [petrol, diesel] = settings.tanks;

  for (let d = 1; d <= DAYS; d++) {
    const date = addDays(start, d);
    const weekday = new Date(date + "T00:00:00Z").getUTCDay();
    const weekend = weekday === 0 || weekday === 6 ? 1.15 : 1;
    const soldByTank = Object.fromEntries(settings.tanks.map((t) => [t.id, 0]));

    // Tanker arrives when stock drops below 35%
    for (const t of settings.tanks) {
      if (stock[t.id] < t.capacity * 0.35) {
        const litres = Math.round(t.capacity * 0.5 / 1000) * 1000;
        receipts.push({ date, tankId: t.id, litres, invoiceNo: `INV-${date.replaceAll("-", "")}-${t.id}` });
        stock[t.id] += litres;
      }
    }

    for (const shiftName of ["Morning", "Evening"]) {
      const readings = settings.nozzles.map((n) => {
        const tank = settings.tanks.find((t) => t.id === n.tankId);
        const base = tank.product === "HSD" ? 650 : 380;
        const promo = tank.product === "HSD" && d >= PROMO_FROM && d <= PROMO_TO ? 1.09 : 1;
        const litres = Math.round(base * weekend * promo * (0.85 + rand() * 0.3));
        const testing = rand() < 0.15 ? 5 : 0;
        const open = meter[n.id];
        meter[n.id] = open + litres + testing;
        soldByTank[tank.id] += litres;
        return { nozzleId: n.id, open, close: meter[n.id], testing };
      });
      const tmp = buildShift({ date, shift: shiftName, readings, cash: 0 }, settings);
      let due = tmp.expected;
      if (shiftName === "Evening" && d === DAYS - 2) due -= 850;   // planted shortages
      if (shiftName === "Evening" && d === DAYS - 7) due -= 420;
      if (shiftName === "Evening" && d === DAYS - 11) due -= 300;
      const upi = Math.round(due * 0.45), card = Math.round(due * 0.1), credit = Math.round(due * 0.08);
      const built = buildShift({
        date, shift: shiftName, attendant: shiftName === "Morning" ? "Ramesh" : "Suresh",
        readings, upi, card, credit, cash: Math.round(due - upi - card - credit)
      }, settings);
      if (d >= PROMO_FROM && d <= PROMO_TO) built.offers = { [DEMO_OFFER_ID]: 4 + Math.floor(rand() * 5) };
      shifts.push(built);
    }

    for (const t of settings.tanks) {
      const sold = soldByTank[t.id];
      stock[t.id] -= sold;
      let noise = (rand() - 0.5) * sold * 0.003;                      // ±0.15% normal dip/temperature noise
      if (t === petrol && d === DAYS - 3) noise = -sold * 0.02;        // one-day loss
      if (t === diesel && d > DAYS - 7) noise = -sold * (0.003 + rand() * 0.0015); // slow leak, inside 0.5%
      stock[t.id] = Math.round(stock[t.id] + noise);
      dips.push(dip(date, t));
    }
  }
  return { dips, receipts, shifts };
}
