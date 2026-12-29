export class InvalidSqlRequest extends Error {
}
export class KeyConflict extends Error {
}
export const COPY_FROM_STDIN_MESSAGE = "COPY FROM STDIN is not supported; use INSERT";
/**
 * Keep statement separators and unquoted words. PostgreSQL recognizes nested comments,
 * CR as well as LF, escape strings, and dollar tags only at token boundaries. A quoted
 * token can't start a command, so keep a placeholder for it.
 */
export function sqlKeywords(sql) {
    const token = /--[^\r\n]*|\/\*|[eE]'|'|"|\$(?:[a-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$|[a-z_\u0080-\uffff][\w$\u0080-\uffff]*/gi;
    let out = "", pos = 0;
    for (let m; (m = token.exec(sql));) {
        out += sql.slice(pos, m.index);
        const t = m[0];
        let i = token.lastIndex;
        if (t.startsWith("--")) {
            out += " ";
        }
        else if (t === "/*") {
            let depth = 1;
            while (i < sql.length && depth) {
                if (sql.startsWith("/*", i)) {
                    depth++;
                    i += 2;
                }
                else if (sql.startsWith("*/", i)) {
                    depth--;
                    i += 2;
                }
                else
                    i++;
            }
            out += " ";
        }
        else if (t.startsWith("$")) {
            const end = sql.indexOf(t, i);
            i = end < 0 ? sql.length : end + t.length;
            out += "?";
        }
        else if (t.endsWith("'") || t === '"') {
            const quote = t.at(-1);
            while (i < sql.length) {
                const c = sql[i++];
                if (c === "\\" && t.length === 2)
                    i++;
                else if (c === quote) {
                    if (sql[i] !== quote)
                        break;
                    i++;
                }
            }
            out += "?";
        }
        else
            out += t;
        pos = token.lastIndex = i;
    }
    return out + sql.slice(pos);
}
// PGlite cannot supply COPY data. Waiting for it would hang the WASM instance.
const copy = /\bcopy\b[^;]*\bfrom\s+stdin\b/i;
export const copiesFromStdin = (sql) => copy.test(sqlKeywords(sql));
const open = /^(?:begin|start\s+transaction)\b/i;
const close = /^(?:commit|end|abort|rollback)\b(?!\s+prepared\b)/i;
const control = /^(?:begin|start\s+transaction|commit|end|abort|rollback|savepoint|release|prepare\s+transaction)\b/i;
function completeBlock(parts) {
    const last = parts.at(-1);
    return parts.length >= 2 && open.test(parts[0]) && close.test(last) &&
        !/\band\s+chain\b|\bto\b/i.test(last) &&
        parts.slice(1, -1).every(s => !control.test(s) || /^(?:savepoint|release|rollback(?:\s+(?:work|transaction))?\s+to)\b/i.test(s));
}
/**
 * Split at top-level semicolons, like psql: not inside parentheses (CREATE RULE ... DO (a; b)), nor
 * between BEGIN ATOMIC and its END in a routine body. `keywords` has quoted text removed.
 */
function commands(keywords) {
    const out = [];
    const token = /[;()]|[a-z_\u0080-\uffff][\w$\u0080-\uffff]*/gi;
    let from = 0, parens = 0, blocks = 0;
    /** The statement's first words, to recognize CREATE [OR REPLACE] FUNCTION | PROCEDURE. */
    let words = [];
    const end = (at) => {
        const s = keywords.slice(from, at).trim();
        if (s)
            out.push(s);
        from = at + 1;
        parens = blocks = 0;
        words = [];
    };
    for (let m; (m = token.exec(keywords));) {
        const t = m[0].toLowerCase();
        if (t === "(")
            parens++;
        else if (t === ")")
            parens = Math.max(0, parens - 1);
        else if (t === ";") {
            if (!parens && !blocks)
                end(m.index);
        }
        else {
            if (words.length < 4)
                words.push(t);
            if (parens)
                continue;
            const kind = words[1] === "or" ? words[3] : words[1];
            if (words[0] !== "create" || (kind !== "function" && kind !== "procedure"))
                continue;
            if (t === "begin" && /^\s+atomic\b/i.test(keywords.slice(token.lastIndex, token.lastIndex + 200)))
                blocks++;
            else if (blocks && (t === "begin" || t === "case"))
                blocks++;
            else if (blocks && t === "end")
                blocks--;
        }
    }
    end(keywords.length);
    return out;
}
/** The statements in `sql`, with comments and quoted text removed. */
export const topLevelCommands = (sql) => commands(sqlKeywords(sql));
export const statementCount = (sql) => topLevelCommands(sql).length;
export function replayable(sql) {
    const parts = commands(sqlKeywords(sql));
    // A top-level procedure or DO block can commit internally.
    return completeBlock(parts) || !parts.some(s => control.test(s) || /^(call|do)\b/i.test(s));
}
/** PostgreSQL also enforces one command per extended-protocol Parse for query and transaction. */
export function validateSql(sql, exec = false) {
    if (typeof sql !== "string" || sql.includes("\0"))
        throw new InvalidSqlRequest("expected SQL text without NUL bytes");
    const keywords = sqlKeywords(sql);
    if (copy.test(keywords))
        throw new InvalidSqlRequest(COPY_FROM_STDIN_MESSAGE);
    const parts = commands(keywords);
    if (parts.some(s => control.test(s)) && !(exec && completeBlock(parts))) {
        throw new InvalidSqlRequest("transaction control requires a complete BEGIN ... COMMIT block in exec or a pgwire connection");
    }
    if (!exec && parts.length > 1)
        throw new InvalidSqlRequest("expected one SQL statement per query or batch item");
}
