import type { Field } from "../types";

/**
 * JSON has no NaN or infinities, and JSON.stringify writes them as null. Results carry them as the
 * strings Postgres uses ("NaN", "Infinity", "-Infinity") in float4/float8 columns, and the client
 * turns those back into numbers; parameters travel as strings that Postgres reads.
 */

/** float4, float8 and their arrays. */
const FLOATS = new Set([700, 701, 1021, 1022]);
/** A JSON.stringify replacer: numbers JSON does not have, by name. */
export const nonFinite = (_: string, v: unknown) => (typeof v === "number" && !Number.isFinite(v) ? String(v) : v);

type Shaped = { fields?: Field[] } | null | undefined;
const hasFloats = (r: unknown): boolean =>
  Array.isArray(r) ? r.some(hasFloats) : !!(r as Shaped)?.fields?.some((f) => FLOATS.has(f.dataTypeID));

/** JSON.stringify for anything that may hold query results. */
export const toJson = (body: unknown): string => JSON.stringify(body, hasFloats(body) ? nonFinite : undefined);

const NAMES: Record<string, number> = { NaN: NaN, Infinity: Infinity, "-Infinity": -Infinity };
const revive = (v: unknown): unknown => (typeof v === "string" ? (NAMES[v] ?? v) : Array.isArray(v) ? v.map(revive) : v);

/** Undo toJson on a parsed result (or a list of them), in place. */
export function reviveFloats<T>(body: T): T {
  if (Array.isArray(body)) {
    for (const r of body) reviveFloats(r);
    return body;
  }
  const r = body as { fields?: Field[]; rows?: any[] } | null;
  if (!r || !Array.isArray(r.fields) || !Array.isArray(r.rows)) return body;
  const cols = r.fields.map((f, i) => ({ name: f.name, i, float: FLOATS.has(f.dataTypeID) })).filter((f) => f.float);
  if (cols.length) {
    for (const row of r.rows) for (const c of cols) {
      const k = Array.isArray(row) ? c.i : c.name;
      row[k] = revive(row[k]);
    }
  }
  return body;
}

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
export const byteaText = (b: Uint8Array) => {
  let s = "\\x";
  for (const x of b) s += HEX[x];
  return s;
};

/**
 * A query parameter as JSON can carry it: bigint and non-finite numbers as text, bytes as a bytea
 * literal, typed number arrays (embeddings) as plain arrays. Objects are left to JSON (json columns).
 */
export function encodeParam(v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number") return Number.isFinite(v) ? v : String(v);
  if (v === null || typeof v !== "object") return v;
  if (v instanceof Uint8Array) return byteaText(v);
  if (v instanceof ArrayBuffer) return byteaText(new Uint8Array(v));
  if (v instanceof DataView) return byteaText(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
  if (Array.isArray(v) || ArrayBuffer.isView(v)) return Array.from(v as ArrayLike<unknown>, encodeParam);
  return v;
}

/** Inside json parameters: a bigint would make JSON.stringify throw. */
export const jsonParam = (_: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);

/** bytea parameters on the server: text as Postgres reads it, or bytes in any form they arrive. */
export function byteaParam(v: any): string {
  if (typeof v === "string") return v;
  if (v instanceof Uint8Array) return byteaText(v);
  if (v instanceof ArrayBuffer) return byteaText(new Uint8Array(v));
  // JSON.stringify(Buffer.from(...)) from clients that don't encode bytes themselves.
  if (v?.type === "Buffer" && Array.isArray(v.data)) return byteaText(Uint8Array.from(v.data));
  throw Object.assign(new Error("invalid input for type bytea: pass bytes or a string such as \\x00ff"), { code: "22P02" });
}
