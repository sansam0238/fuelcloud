// Daily summary: turned into an email by Amazon SNS.
// Runs every night from EventBridge Scheduler, or on demand from the owner's dashboard.
import { SNSClient, PublishCommand } from "@aws-sdk/client-sns";

let sns = null;
export function setSnsClient(c) { sns = c; }
const client = () => (sns ??= new SNSClient({}));

const inr = (n) => "Rs " + Math.round(n).toLocaleString("en-IN");

export function summaryText(settings, dash) {
  const lines = [];
  const p = settings.products;
  lines.push(`${settings.pumpName} — daily summary for ${dash.today}`, "");
  lines.push(`Sales: ${inr(dash.todayTotals.amount)}   Collected: ${inr(dash.todayTotals.collected)}   Shifts: ${dash.todayTotals.shifts}`);
  lines.push(p.map((x) => `${x.name}: ${Math.round(dash.todayTotals.byProduct[x.id] || 0).toLocaleString("en-IN")} L`).join("   "), "");
  lines.push("TANKS");
  for (const t of dash.tanks) {
    lines.push(`  ${t.tankId} ${t.product}: ${t.stock === null ? "no dip yet" : Math.round(t.stock).toLocaleString("en-IN") + " L (" + Math.round(t.pct) + "%)"}` +
      (t.daysLeft !== null ? `, ~${t.daysLeft} days left` : "") + (t.orderBy ? `, order tanker by ${t.orderBy}` : ""));
  }
  lines.push("");
  if (dash.alerts.length) { lines.push("ALERTS"); dash.alerts.forEach((a) => lines.push("  ! " + a.text)); lines.push(""); }
  if (dash.insights.length) {
    lines.push("SMART INSIGHTS");
    dash.insights.forEach((i) => { lines.push("  * " + i.title, "    " + i.detail, "    Action: " + i.action); });
    lines.push("");
  }
  if (!dash.alerts.length && !dash.insights.length) lines.push("No problems found today.", "");
  lines.push("— FuelCloud");
  const problems = dash.alerts.length + dash.insights.length;
  const subject = `${settings.pumpName}: ${inr(dash.todayTotals.amount)} sales` + (problems ? `, ${problems} item(s) need attention` : ", all OK");
  return { subject: subject.slice(0, 99), message: lines.join("\n") };
}

export async function publish(subject, message) {
  if (!process.env.TOPIC_ARN) return { skipped: "TOPIC_ARN not set" };
  const r = await client().send(new PublishCommand({ TopicArn: process.env.TOPIC_ARN, Subject: subject, Message: message }));
  return { messageId: r.MessageId };
}
