import { byteaParam } from "./encoding.js";
/**
 * Result values as node-postgres + Drizzle expect them: ints, floats, bools, json and arrays
 * are parsed by PGlite's defaults; date/time, int8, numeric and bytea stay as Postgres text
 * (JSON-safe, and Drizzle's column mappers parse them).
 */
const RAW_OIDS = [
    20, // int8
    17, // bytea
    1700, // numeric
    1082, 1083, 1114, 1184, 1186, 1266, // date, time, timestamp, timestamptz, interval, timetz
    1016, 1231, 1182, 1183, 1115, 1185, 1187, 1270, 1001, // arrays of the above
];
const raw = (x) => x;
export const DRIVER_PARSERS = Object.fromEntries(RAW_OIDS.map((oid) => [oid, raw]));
const VECTOR_TYPES_SQL = `select oid::int as oid from pg_type where typname in ('vector', 'halfvec') and typtype = 'b'`;
const isArrayLike = (v) => Array.isArray(v) || ArrayBuffer.isView(v);
const vectorText = (v) => (isArrayLike(v) ? `[${Array.from(v).join(",")}]` : String(v));
/** PGlite's own bytea serializer takes nothing but a Uint8Array, which JSON can't carry. */
const byteaArray = (v) => Array.isArray(v) ? `{${v.map((x) => (x == null ? "null" : Array.isArray(x) ? byteaArray(x) : JSON.stringify(byteaParam(x)))).join(",")}}` : String(v);
export const BASE_SERIALIZERS = { 17: byteaParam, 1001: byteaArray };
export async function vectorSerializers(pg) {
    const { rows } = await pg.query(VECTOR_TYPES_SQL);
    return { ...BASE_SERIALIZERS, ...Object.fromEntries(rows.map((r) => [r.oid, vectorText])) };
}
export const hasArrayParam = (params) => params.some(isArrayLike);
/** Statements that can create or drop the vector types. */
export const TOUCHES_EXTENSIONS = /\bextension\b/i;
