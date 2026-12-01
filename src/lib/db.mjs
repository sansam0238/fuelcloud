// DynamoDB access. Single-table design, one partition per pump (multi-tenancy):
//   pk = PUMP#<pumpId>
//   sk = SETTINGS | DIP#<date>#<tank> | RCPT#<date>#<id> | SHIFT#<date>#<id>
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, DeleteCommand } from "@aws-sdk/lib-dynamodb";
import { randomUUID } from "node:crypto";
import { DEFAULT_SETTINGS } from "./recon.mjs";

let doc = null;
const TABLE = () => process.env.TABLE_NAME;
export function setClient(c) { doc = c; }           // used by local tests
function client() {
  if (!doc) doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  return doc;
}

const pk = (pumpId) => `PUMP#${pumpId}`;
const strip = ({ pk: _p, ...rest }) => rest;

// First use of a pump stores default settings and registers the pump,
// so the scheduled daily summary knows which pumps exist (no table scan needed).
export async function getSettings(pumpId) {
  const r = await client().send(new GetCommand({ TableName: TABLE(), Key: { pk: pk(pumpId), sk: "SETTINGS" } }));
  if (r.Item) return r.Item.data;
  await putSettings(pumpId, DEFAULT_SETTINGS);
  return DEFAULT_SETTINGS;
}

export async function putSettings(pumpId, data) {
  await client().send(new PutCommand({ TableName: TABLE(), Item: { pk: pk(pumpId), sk: "SETTINGS", data } }));
  await client().send(new PutCommand({ TableName: TABLE(), Item: { pk: "REGISTRY", sk: `PUMP#${pumpId}`, pumpId, pumpName: data.pumpName } }));
}

export async function listPumps() {
  const r = await client().send(new QueryCommand({
    TableName: TABLE(), KeyConditionExpression: "pk = :pk AND begins_with(sk, :p)",
    ExpressionAttributeValues: { ":pk": "REGISTRY", ":p": "PUMP#" }
  }));
  return r.Items.map((i) => i.pumpId);
}

export async function putEntry(pumpId, kind, item, by, fixedId) {
  const id = kind === "DIP" ? item.tankId : (fixedId || randomUUID().slice(0, 8));
  const sk = `${kind}#${item.date}#${id}`;
  const full = { pk: pk(pumpId), sk, kind, id, ...item, by, createdAt: new Date().toISOString() };
  await client().send(new PutCommand({ TableName: TABLE(), Item: full }));
  return strip(full);
}

export async function deleteEntry(pumpId, sk) {
  if (!/^(DIP|RCPT|SHIFT|OFFER)#/.test(sk)) throw new Error("bad key");
  await client().send(new DeleteCommand({ TableName: TABLE(), Key: { pk: pk(pumpId), sk } }));
}

export async function listEntries(pumpId, kind, from, to) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const r = await client().send(new QueryCommand({
      TableName: TABLE(),
      KeyConditionExpression: "pk = :pk AND sk BETWEEN :a AND :b",
      ExpressionAttributeValues: { ":pk": pk(pumpId), ":a": `${kind}#${from}`, ":b": `${kind}#${to}#￿` },
      ExclusiveStartKey
    }));
    items.push(...r.Items.map(strip));
    ExclusiveStartKey = r.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

export async function listAll(pumpId, from, to) {
  const [dips, receipts, shifts] = await Promise.all([
    listEntries(pumpId, "DIP", from, to),
    listEntries(pumpId, "RCPT", from, to),
    listEntries(pumpId, "SHIFT", from, to)
  ]);
  return { dips, receipts, shifts };
}
