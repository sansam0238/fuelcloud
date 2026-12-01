// Load test: shows how the serverless API scales under concurrent users.
//   node scripts/loadtest.mjs <site-url> <username> <password> [requests=300] [concurrency=30]
//   e.g. node scripts/loadtest.mjs https://d123.cloudfront.net owner 'mypassword'
//   Offline:  node scripts/loadtest.mjs http://localhost:3000 owner owner1234
// Then open the CloudWatch dashboard (DashboardUrl output) to watch Lambda concurrency rise.
const [url, user, pass, n = "300", c = "30"] = process.argv.slice(2);
if (!url || !user || !pass) { console.log("usage: node scripts/loadtest.mjs <url> <user> <pass> [requests] [concurrency]"); process.exit(1); }
const base = url.replace(/\/$/, "");
const login = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: user, password: pass }) });
const { idToken } = await login.json();
if (!idToken) { console.error("login failed"); process.exit(1); }
const paths = ["/api/me", "/api/dashboard", "/api/reconcile", "/api/business", "/api/forecast"];
const times = []; let errors = 0, next = 0;
const t0 = Date.now();
async function worker() {
  while (next < +n) {
    const i = next++;
    const s = performance.now();
    try {
      const r = await fetch(base + paths[i % paths.length], { headers: { authorization: "Bearer " + idToken } });
      await r.arrayBuffer();
      if (!r.ok) errors++;
    } catch { errors++; }
    times.push(performance.now() - s);
  }
}
await Promise.all(Array.from({ length: +c }, worker));
const secs = (Date.now() - t0) / 1000;
times.sort((a, b) => a - b);
const pct = (p) => Math.round(times[Math.min(times.length - 1, Math.floor(p * times.length))]);
console.log(`requests ${times.length} · concurrency ${c} · ${(times.length / secs).toFixed(1)} req/s · errors ${errors}`);
console.log(`latency  p50 ${pct(0.5)} ms · p95 ${pct(0.95)} ms · max ${Math.round(times[times.length - 1])} ms`);
