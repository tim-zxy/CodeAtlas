import type { DatabaseSync } from "node:sqlite";
import { transaction } from "./core.js";

const defaults = { clientMaxTasks: 2, globalMaxTasks: 3, leaseSeconds: 90, heartbeatSeconds: 20 };
type Limit = keyof typeof defaults;
function isLimit(key: string): key is Limit {
  return Object.hasOwn(defaults, key);
}
function valid(key: Limit, value: number) {
  const max = key === "leaseSeconds" ? 300 : key === "heartbeatSeconds" ? 60 : 8;
  const min = key === "leaseSeconds" ? 2 : 1;
  return Number.isInteger(value) && value >= min && value <= max;
}
export function limits(db: DatabaseSync) {
  const result = { ...defaults };
  for (const row of db.prepare(
    "select key,value_json from runtime_settings where key in ('clientMaxTasks','globalMaxTasks','leaseSeconds','heartbeatSeconds')",
  ).all()) {
    const key = String(row.key), value = JSON.parse(String(row.value_json));
    if (!isLimit(key) || !valid(key, value)) throw Error("INVALID_STORED_LIMIT");
    result[key] = value;
  }
  if (result.heartbeatSeconds * 2 > result.leaseSeconds) throw Error("INVALID_STORED_LEASE_TIMING");
  return result;
}
export function setLimit(db: DatabaseSync, key: string, value: number) {
  if (!isLimit(key) || !valid(key, value)) throw Error("INVALID_LIMIT");
  return transaction(db, () => {
    const next = { ...limits(db), [key]: value };
    if (next.heartbeatSeconds * 2 > next.leaseSeconds) throw Error("INVALID_LEASE_TIMING");
    db.prepare("insert into runtime_settings values(?,?,?) on conflict(key) do update set value_json=excluded.value_json,updated_at=excluded.updated_at")
      .run(key, String(value), Date.now());
    return next;
  });
}
