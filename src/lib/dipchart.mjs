// Dip chart: converts a dip-stick reading (cm of fuel in the tank) into litres.
// Underground fuel tanks in India are horizontal cylinders, so volume is not linear in height.
// If the pump uploads its official calibration chart, that is used; otherwise we compute
// the volume from the tank geometry (diameter + capacity).

// Volume of liquid in a horizontal cylinder filled to height h:
//   A(h) = r² · acos((r − h)/r) − (r − h) · √(2rh − h²)      (cross-section area)
//   V(h) = A(h) · length
export function geometricLitres(tank, cm) {
  const D = Number(tank.diameterCm);
  if (!(D > 0)) return null;
  const r = D / 2;
  const h = Math.min(Math.max(cm, 0), D);
  const lengthCm = (tank.capacity * 1000) / (Math.PI * r * r);   // 1 L = 1000 cm³
  const area = r * r * Math.acos((r - h) / r) - (r - h) * Math.sqrt(2 * r * h - h * h);
  return Math.round((area * lengthCm) / 1000 * 100) / 100;
}

// Linear interpolation between the two nearest rows of an uploaded chart [[cm, litres], ...]
export function chartLitres(chart, cm) {
  if (!Array.isArray(chart) || chart.length < 2) return null;
  const rows = [...chart].sort((a, b) => a[0] - b[0]);
  if (cm <= rows[0][0]) return rows[0][1];
  if (cm >= rows[rows.length - 1][0]) return rows[rows.length - 1][1];
  for (let i = 1; i < rows.length; i++) {
    const [c1, l1] = rows[i - 1], [c2, l2] = rows[i];
    if (cm <= c2) return Math.round((l1 + ((cm - c1) / (c2 - c1)) * (l2 - l1)) * 100) / 100;
  }
  return null;
}

export function cmToLitres(tank, cm) {
  return chartLitres(tank.dipChart, cm) ?? geometricLitres(tank, cm);
}

// Parses "cm,litres" lines (copied from the printed calibration chart / Excel).
export function parseChartCsv(text) {
  const rows = String(text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    .map((l) => l.split(/[,\t; ]+/).map(Number))
    .filter((r) => r.length >= 2 && Number.isFinite(r[0]) && Number.isFinite(r[1]));
  return rows.map((r) => [r[0], r[1]]);
}
