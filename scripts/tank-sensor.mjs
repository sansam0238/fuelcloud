// Simulated automatic tank gauge (ATG) — the IoT device.
// Publishes each tank's fuel level, temperature and water level every few seconds.
//
//   Cloud (AWS IoT Core, MQTT topic fuelcloud/<pump>/tank/<tank>):
//       node scripts/tank-sensor.mjs --pump pump1
//   Google Cloud (Pub/Sub topic fuelcloud-sensors → push → Cloud Run), needs gcloud logged in:
//       node scripts/tank-sensor.mjs --gcp
//   Offline app:
//       node scripts/tank-sensor.mjs --local http://localhost:3000
//   Options: --every 5 (seconds)   --water (water appears in T2 after ~30 s: contamination alert)
//            --drain (fuel drops fast: low-stock alert)
import { createRequire } from "node:module";
const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith("--") ? [...a, [x.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : true]] : a), []));
const every = Number(args.every || 5) * 1000;
const pump = args.pump || "pump1";
const tanks = [{ id: "T1", product: "MS", capacity: 15000, litres: 9000 }, { id: "T2", product: "HSD", capacity: 20000, litres: 7600 }];

let send;
if (args.gcp) {
  const { execFile } = await import("node:child_process");
  console.log("Publishing to Google Cloud Pub/Sub topic fuelcloud-sensors");
  send = (tank, msg) => new Promise((ok, fail) => execFile("gcloud", ["pubsub", "topics", "publish", "fuelcloud-sensors",
    "--message", JSON.stringify({ ...msg, pumpId: pump, tankId: tank.id }), "--attribute", `pumpId=${pump},tankId=${tank.id}`],
    (err, out, errOut) => (err ? fail(new Error(errOut || err.message)) : ok())));
} else if (args.local) {
  const base = String(args.local).replace(/\/$/, "");
  send = (tank, msg) => fetch(base + "/local-iot", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...msg, pumpId: pump, tankId: tank.id }) }).then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); });
} else {
  const require = createRequire(new URL("../src/package.json", import.meta.url));
  const { IoTClient, DescribeEndpointCommand } = require("@aws-sdk/client-iot");
  const { IoTDataPlaneClient, PublishCommand } = require("@aws-sdk/client-iot-data-plane");
  const region = process.env.AWS_REGION || "ap-south-1";
  const { endpointAddress } = await new IoTClient({ region }).send(new DescribeEndpointCommand({ endpointType: "iot:Data-ATS" }));
  const iot = new IoTDataPlaneClient({ region, endpoint: `https://${endpointAddress}` });
  console.log(`Connected to AWS IoT Core: ${endpointAddress}`);
  send = (tank, msg) => iot.send(new PublishCommand({ topic: `fuelcloud/${pump}/tank/${tank.id}`, qos: 1, contentType: "application/json", payload: Buffer.from(JSON.stringify(msg)) }));
}

let tick = 0;
console.log(`Tank gauge for ${pump}: sending every ${every / 1000}s. Ctrl+C to stop.`);
async function loop() {
  tick++;
  for (const t of tanks) {
    const sale = (t.product === "HSD" ? 24 : 15) * (0.6 + Math.random() * 0.8) * (args.drain ? 12 : 1);
    t.litres = Math.max(0, t.litres - sale);
    const msg = {
      litres: Math.round(t.litres),
      temperatureC: Math.round((29 + Math.sin(tick / 10) * 1.5 + Math.random() * 0.4) * 10) / 10,
      waterMm: args.water && t.id === "T2" && tick > 6 ? 18 + tick * 0.8 : Math.round((3 + Math.random() * 2) * 10) / 10,
      ts: new Date().toISOString()
    };
    try { await send(t, msg); console.log(`${new Date().toLocaleTimeString()}  ${t.id}  ${msg.litres} L  ${msg.temperatureC}°C  water ${msg.waterMm} mm`); }
    catch (err) { console.error(`${t.id} send failed: ${err.message}`); }
  }
}
await loop();
setInterval(loop, every);
