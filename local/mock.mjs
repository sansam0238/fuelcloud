// In-memory stand-ins for DynamoDB and Cognito so the app runs on a laptop with no AWS account.
export function memoryDynamo() {
  const items = new Map();
  const key = (k) => `${k.pk}|${k.sk}`;
  return {
    items,
    async send(cmd) {
      const n = cmd.constructor.name, i = cmd.input;
      if (n === "GetCommand") return { Item: structuredClone(items.get(key(i.Key))) };
      if (n === "PutCommand") { items.set(key(i.Item), structuredClone(i.Item)); return {}; }
      if (n === "DeleteCommand") { items.delete(key(i.Key)); return {}; }
      if (n === "QueryCommand") {
        const v = i.ExpressionAttributeValues;
        const match = v[":p"] !== undefined ? (x) => x.sk.startsWith(v[":p"]) : (x) => x.sk >= v[":a"] && x.sk <= v[":b"];
        const out = [...items.values()].filter((x) => x.pk === v[":pk"] && match(x))
          .sort((a, b) => a.sk.localeCompare(b.sk));
        return { Items: structuredClone(out) };
      }
      throw new Error("mock: unsupported " + n);
    }
  };
}

// Fake users: token is just "user:<name>"
export const USERS = {
  owner: { password: "owner1234", group: "owner" },
  staff: { password: "staff1234", group: "staff" }
};
export async function fakeVerify(token) {
  const name = token.replace(/^user:/, "");
  if (!USERS[name]) throw new Error("bad token");
  return { "cognito:username": name, "cognito:groups": [USERS[name].group], "custom:pumpId": "pump1" };
}

// Fake SNS: keeps the last message so the offline app can show it.
export function memorySns() {
  return { sent: [], async send(cmd) { this.sent.push(cmd.input); return { MessageId: "local-" + this.sent.length }; } };
}
