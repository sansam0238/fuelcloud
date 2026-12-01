// Festival offers & promotions for the pump owner.
//   • A festival calendar (kept in AWS SSM Parameter Store in the cloud, so it can be updated
//     without redeploying code; this built-in list is the fallback).
//   • The owner creates offers by hand ("fill 10 L petrol → free umbrella").
//   • Staff record how many gifts they gave in each shift closing.
//   • FuelCloud measures each offer: gifts given, giveaway cost, extra litres sold vs the
//     week before, extra gross profit and the offer's ROI.
import { ValidationError, isDate, addDays, dateRange } from "./recon.mjs";

// Lunar-calendar dates are approximate and vary by region; the owner can add their own events.
export const DEFAULT_FESTIVALS = [
  { date: "2026-12-25", name: "Christmas" },
  { date: "2027-01-01", name: "New Year" },
  { date: "2027-01-13", name: "Lohri" },
  { date: "2027-01-15", name: "Makar Sankranti / Pongal" },
  { date: "2027-01-26", name: "Republic Day" },
  { date: "2027-03-10", name: "Eid al-Fitr", approx: true },
  { date: "2027-03-22", name: "Holi", approx: true },
  { date: "2027-06-01", name: "Monsoon season starts", approx: true },
  { date: "2027-08-15", name: "Independence Day" },
  { date: "2027-08-17", name: "Raksha Bandhan", approx: true },
  { date: "2027-09-04", name: "Ganesh Chaturthi", approx: true },
  { date: "2027-09-12", name: "Onam", approx: true },
  { date: "2027-09-30", name: "Navratri begins", approx: true },
  { date: "2027-10-09", name: "Dussehra", approx: true },
  { date: "2027-10-26", name: "Diwali", approx: true },
  { date: "2027-11-14", name: "Guru Nanak Jayanti", approx: true },
  { date: "2027-12-25", name: "Christmas" }
];

// Ready-made ideas the owner can turn into an offer with one click.
export const OFFER_IDEAS = {
  "Christmas": [{ name: "Christmas treat", product: "ANY", minAmount: 500, vehicle: "4W", reward: "Free plum cake slice + Santa cap for kids", rewardCost: 40 }],
  "New Year": [{ name: "New Year free check-up", product: "ANY", minAmount: 1000, vehicle: "4W", reward: "Free tyre pressure + coolant top-up + 2027 calendar", rewardCost: 30 }],
  "Lohri": [{ name: "Lohri rewri pack", product: "MS", minLitres: 5, vehicle: "2W", reward: "Free rewri/gajak pack", rewardCost: 15 }],
  "Makar Sankranti / Pongal": [{ name: "Sankranti kite offer", product: "MS", minLitres: 5, vehicle: "2W", reward: "Free kite + til-gul pack", rewardCost: 15 }],
  "Republic Day": [{ name: "Republic Day badge", product: "ANY", minLitres: 3, vehicle: "ANY", reward: "Free tricolour badge / car flag", rewardCost: 10 }],
  "Holi": [{ name: "Holi seat-cover offer", product: "MS", minLitres: 10, vehicle: "2W", reward: "Free colour-proof seat cover", rewardCost: 45 }],
  "Monsoon season starts": [{ name: "Monsoon umbrella", product: "ANY", minLitres: 10, vehicle: "ANY", reward: "Free umbrella / raincoat", rewardCost: 80 },
    { name: "Monsoon wiper check", product: "ANY", minAmount: 1000, vehicle: "4W", reward: "Free wiper fluid top-up", rewardCost: 15 }],
  "Raksha Bandhan": [{ name: "Rakhi sweets", product: "ANY", minAmount: 300, vehicle: "ANY", reward: "Free sweet pack for sisters riding", rewardCost: 20 }],
  "Ganesh Chaturthi": [{ name: "Modak offer", product: "ANY", minAmount: 500, vehicle: "ANY", reward: "Free modak box", rewardCost: 30 }],
  "Diwali": [{ name: "Diwali sweet box", product: "ANY", minLitres: 10, vehicle: "ANY", reward: "Free sweet box", rewardCost: 60 },
    { name: "Diwali lucky draw", product: "ANY", minAmount: 1000, vehicle: "ANY", reward: "Lucky-draw coupon (scooter / TV prizes)", rewardCost: 25 }],
  "_trucks": [{ name: "Truckers' tea & breakfast", product: "HSD", minLitres: 100, vehicle: "TRUCK", reward: "Free tea + breakfast for driver and helper", rewardCost: 60 }],
  "_any": [{ name: "Free litre every ₹1,500", product: "ANY", minAmount: 1500, vehicle: "ANY", reward: "Coupon for 1 L free on next visit", rewardCost: 95 }]
};

export function upcomingFestivals(today, festivals = DEFAULT_FESTIVALS, days = 90) {
  const end = addDays(today, days);
  return festivals.filter((f) => f.date >= today && f.date <= end)
    .map((f) => ({ ...f, daysLeft: Math.round((Date.parse(f.date) - Date.parse(today)) / 864e5), ideas: OFFER_IDEAS[f.name] || OFFER_IDEAS._any }));
}

export function buildOffer(body, settings) {
  const name = String(body.name || "").trim().slice(0, 60);
  if (!name) throw new ValidationError("offer needs a name");
  if (!isDate(body.startDate) || !isDate(body.endDate) || body.endDate < body.startDate) throw new ValidationError("pick a valid start and end date");
  if (dateRange(body.startDate, body.endDate).length > 92) throw new ValidationError("an offer can run up to 3 months");
  const product = body.product === "ANY" || settings.products.some((p) => p.id === body.product) ? body.product : "ANY";
  const vehicle = ["ANY", "2W", "4W", "TRUCK"].includes(body.vehicle) ? body.vehicle : "ANY";
  const n = (v) => (v === "" || v === undefined || v === null ? null : Number(v));
  const minLitres = n(body.minLitres), minAmount = n(body.minAmount), rewardCost = n(body.rewardCost) ?? 0, stock = n(body.stock);
  if ((minLitres === null && minAmount === null) || [minLitres, minAmount, rewardCost, stock].some((v) => v !== null && (!Number.isFinite(v) || v < 0)))
    throw new ValidationError("set a minimum litres or amount, and costs as positive numbers");
  return {
    date: body.startDate, name, startDate: body.startDate, endDate: body.endDate, festival: String(body.festival || "").slice(0, 40),
    product, vehicle, minLitres, minAmount, reward: String(body.reward || "").slice(0, 80), rewardCost, stock, active: body.active !== false
  };
}

export const offerLabel = (o) => `${o.vehicle === "ANY" ? "" : o.vehicle + ": "}${o.minLitres !== null ? `${o.minLitres} L+` : `₹${o.minAmount}+`}${o.product === "ANY" ? "" : " " + o.product} → ${o.reward}`;

export function activeOffers(offers, date) {
  return offers.filter((o) => o.active !== false && o.startDate <= date && o.endDate >= date);
}

// Validates gift counts typed in a shift closing: {offerId: count}
export function cleanRedemptions(raw, offers, date) {
  if (!raw || typeof raw !== "object") return undefined;
  const live = activeOffers(offers, date);
  const out = {};
  for (const [id, v] of Object.entries(raw)) {
    if (v === "" || v === null || v === undefined) continue;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > 5000) throw new ValidationError("gift count must be a whole number");
    if (!live.find((o) => o.id === id)) throw new ValidationError("that offer is not running on this date");
    if (n > 0) out[id] = n;
  }
  return Object.keys(out).length ? out : undefined;
}

// Offer performance: compares the offer period with the same number of days just before it.
export function offerReport(offer, shifts, settings) {
  const days = dateRange(offer.startDate, offer.endDate);
  const before = dateRange(addDays(offer.startDate, -days.length), addDays(offer.startDate, -1));
  const litresOn = (dates) => {
    const set = new Set(dates);
    return shifts.filter((s) => set.has(s.date)).flatMap((s) => s.readings)
      .filter((r) => offer.product === "ANY" || r.product === offer.product).reduce((a, r) => a + r.litres, 0);
  };
  const daysWithData = (dates) => new Set(shifts.filter((s) => dates.includes(s.date)).map((s) => s.date)).size;
  const dOffer = daysWithData(days), dBefore = daysWithData(before);
  const perDayOffer = dOffer ? litresOn(days) / dOffer : null;
  const perDayBefore = dBefore ? litresOn(before) / dBefore : null;
  const redemptions = shifts.filter((s) => days.includes(s.date)).reduce((a, s) => a + (s.offers?.[offer.id] || 0), 0);
  const cost = redemptions * (offer.rewardCost || 0);
  const margin = offer.product === "ANY"
    ? settings.products.reduce((a, p) => a + (p.margin ?? 3), 0) / settings.products.length
    : settings.products.find((p) => p.id === offer.product)?.margin ?? 3;
  const extraLitres = perDayOffer !== null && perDayBefore !== null ? (perDayOffer - perDayBefore) * dOffer : null;
  const extraProfit = extraLitres !== null ? extraLitres * margin : null;
  return {
    id: offer.id, daysRun: dOffer, redemptions, giveawayCost: Math.round(cost),
    stockLeft: offer.stock !== null && offer.stock !== undefined ? offer.stock - redemptions : null,
    litresPerDayBefore: perDayBefore !== null ? Math.round(perDayBefore) : null,
    litresPerDayDuring: perDayOffer !== null ? Math.round(perDayOffer) : null,
    upliftPct: perDayBefore ? Math.round(1000 * (perDayOffer / perDayBefore - 1)) / 10 : null,
    extraLitres: extraLitres !== null ? Math.round(extraLitres) : null,
    extraGrossProfit: extraProfit !== null ? Math.round(extraProfit) : null,
    netGain: extraProfit !== null ? Math.round(extraProfit - cost) : null,
    breakEvenExtraLitres: Math.round(cost / margin),
    roi: extraProfit !== null && cost > 0 ? Math.round(100 * (extraProfit - cost) / cost) / 100 : null
  };
}
