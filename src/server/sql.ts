export class InvalidSqlRequest extends Error {}
export class KeyConflict extends Error {}

export const COPY_FROM_STDIN_MESSAGE = "COPY FROM STDIN is not supported; use INSERT";

/**
 * Keep statement separators and unquoted words. PostgreSQL recognizes nested comments,
 * CR as well as LF, escape strings, and dollar tags only at token boundaries. A quoted
 * token can't start a command, so keep a placeholder for it.
 */
export function sqlKeywords(sql: string): string {
  const token = /--[^\r\n]*|\/\*|[eE]'|'|"|\$(?:[a-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$|[a-z_\u0080-\uffff][\w$\u0080-\uffff]*/gi;
  let out = "", pos = 0;
  for (let m; (m = token.exec(sql));) {
    out += sql.slice(pos, m.index);
    const t = m[0];
    let i = token.lastIndex;
    if (t.startsWith("--")) {
      out += " ";
    } else if (t === "/*") {
      let depth = 1;
      while (i < sql.length && depth) {
        if (sql.startsWith("/*", i)) { depth++; i += 2; }
        else if (sql.startsWith("*/", i)) { depth--; i += 2; }
        else i++;
      }
      out += " ";
    } else if (t.startsWith("$")) {
      const end = sql.indexOf(t, i);
      i = end < 0 ? sql.length : end + t.length;
      out += "?";
    } else if (t.endsWith("'") || t === '"') {
      const quote = t.at(-1);
      while (i < sql.length) {
        const c = sql[i++];
        if (c === "\\" && t.length === 2) i++;
        else if (c === quote) {
          if (sql[i] !== quote) break;
          i++;
        }
      }
      out += "?";
    } else out += t;
    pos = token.lastIndex = i;
  }
  return out + sql.slice(pos);
}

// PGlite cannot supply COPY data. Waiting for it would hang the WASM instance.
const copy = /\bcopy\b[^;]*\bfrom\s+stdin\b/i;
export const copiesFromStdin = (sql: string) => copy.test(sqlKeywords(sql));

const open = /^(?:begin|start\s+transaction)\b/i;
const close = /^(?:commit|end|abort|rollback)\b(?!\s+prepared\b)/i;
const control = /^(?:begin|start\s+transaction|commit|end|abort|rollback|savepoint|release|prepare\s+transaction)\b/i;

function completeBlock(parts: string[]) {
  const last = parts.at(-1)!;
  return parts.length >= 2 && open.test(parts[0]) && close.test(last) &&
    !/\band\s+chain\b|\bto\b/i.test(last) &&
    parts.slice(1, -1).every(s => !control.test(s) || /^(?:savepoint|release|rollback(?:\s+(?:work|transaction))?\s+to)\b/i.test(s));
}

function commands(keywords: string) {
  return keywords.split(";").map(s => s.trim()).filter(Boolean);
}

export const statementCount = (sql: string) => commands(sqlKeywords(sql)).length;

export function replayable(sql: string) {
  const parts = commands(sqlKeywords(sql));
  // A top-level procedure or DO block can commit internally.
  return completeBlock(parts) || !parts.some(s => control.test(s) || /^(call|do)\b/i.test(s));
}

/** PostgreSQL also enforces one command per extended-protocol Parse for query and transaction. */
export function validateSql(sql: string, exec = false) {
  if (typeof sql !== "string" || sql.includes("\0")) throw new InvalidSqlRequest("expected SQL text without NUL bytes");
  const keywords = sqlKeywords(sql);
  if (copy.test(keywords)) throw new InvalidSqlRequest(COPY_FROM_STDIN_MESSAGE);
  const parts = commands(keywords);
  if (parts.some(s => control.test(s)) && !(exec && completeBlock(parts))) {
    throw new InvalidSqlRequest("transaction control requires a complete BEGIN ... COMMIT block in exec or a pgwire connection");
  }
  if (!exec && parts.length > 1) throw new InvalidSqlRequest("expected one SQL statement per query or batch item");
}
