/** LISTEN/UNLISTEN parsing and NotificationResponse handling for the shared Postgres session. */
/** Postgres truncates identifiers to NAMEDATALEN - 1 bytes. */
const NAME_MAX = 63;
const enc = new TextEncoder();
const dec = new TextDecoder();
function truncateName(s) {
    const b = enc.encode(s);
    if (b.length <= NAME_MAX)
        return s;
    let n = NAME_MAX;
    while (n > 0 && (b[n] & 0xc0) === 0x80)
        n--; // don't cut a UTF-8 sequence
    return dec.decode(b.subarray(0, n));
}
/** Top-level statements with comments blanked out; quoted text is kept as written. */
export function splitStatements(sql) {
    const out = [];
    let cur = "";
    for (let i = 0; i < sql.length;) {
        const c = sql[i];
        if (c === "-" && sql[i + 1] === "-") {
            while (i < sql.length && sql[i] !== "\n" && sql[i] !== "\r")
                i++;
            cur += " ";
        }
        else if (c === "/" && sql[i + 1] === "*") {
            let depth = 1;
            i += 2;
            while (i < sql.length && depth) {
                if (sql.startsWith("/*", i))
                    (depth++, (i += 2));
                else if (sql.startsWith("*/", i))
                    (depth--, (i += 2));
                else
                    i++;
            }
            cur += " ";
        }
        else if (c === "'" || c === '"') {
            const escapes = c === "'" && /[eE]$/.test(cur) && !/[\w$]/.test(cur.at(-2) ?? "");
            let j = i + 1;
            while (j < sql.length) {
                if (escapes && sql[j] === "\\")
                    j += 2;
                else if (sql[j] === c) {
                    if (sql[j + 1] === c)
                        j += 2;
                    else
                        break;
                }
                else
                    j++;
            }
            cur += sql.slice(i, j + 1);
            i = j + 1;
        }
        else if (c === "$" && !/[\w$]/.test(cur.at(-1) ?? "")) {
            const tag = /^\$(?:[a-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/i.exec(sql.slice(i))?.[0];
            if (!tag)
                (cur += c), i++;
            else {
                const end = sql.indexOf(tag, i + tag.length);
                const stop = end < 0 ? sql.length : end + tag.length;
                cur += sql.slice(i, stop);
                i = stop;
            }
        }
        else if (c === ";") {
            if (cur.trim())
                out.push(cur.trim());
            cur = "";
            i++;
        }
        else {
            cur += c;
            i++;
        }
    }
    if (cur.trim())
        out.push(cur.trim());
    return out;
}
const LISTEN_RE = /^(listen|unlisten)\s+("(?:[^"]|"")+"|[a-z_\u0080-\uffff][\w$\u0080-\uffff]*|\*)$/i;
/** LISTEN and UNLISTEN statements in `sql`, in order, with channel names as Postgres folds them. */
export function listenOps(sql) {
    if (!/listen/i.test(sql))
        return [];
    const ops = [];
    for (const s of splitStatements(sql)) {
        const m = LISTEN_RE.exec(s);
        if (!m)
            continue;
        const verb = m[1].toLowerCase();
        if (m[2] === "*") {
            if (verb === "unlisten")
                ops.push({ op: "unlisten-all" });
            continue;
        }
        const name = m[2].startsWith('"') ? m[2].slice(1, -1).replace(/""/g, '"') : m[2].toLowerCase();
        ops.push({ op: verb, channel: truncateName(name) });
    }
    return ops;
}
/** SQL text of the simple Query and Parse messages in a run of frontend messages. */
export function messagesSql(bytes) {
    const out = [];
    for (let i = 0; i + 5 <= bytes.length;) {
        const len = ((bytes[i + 1] << 24) | (bytes[i + 2] << 16) | (bytes[i + 3] << 8) | bytes[i + 4]) >>> 0;
        const end = i + 1 + len;
        if (bytes[i] === 0x51)
            out.push(dec.decode(bytes.subarray(i + 5, end - 1)));
        else if (bytes[i] === 0x50) {
            const nameEnd = bytes.indexOf(0, i + 5);
            const sqlEnd = bytes.indexOf(0, nameEnd + 1);
            if (nameEnd >= 0 && sqlEnd >= 0)
                out.push(dec.decode(bytes.subarray(nameEnd + 1, sqlEnd)));
        }
        i = end;
    }
    return out;
}
/** The output without NotificationResponse messages: the engine delivers those itself. */
export function stripNotifications(out) {
    let found = false;
    for (let i = 0; i + 5 <= out.length;) {
        if (out[i] === 0x41) {
            found = true;
            break;
        }
        i += 1 + (((out[i + 1] << 24) | (out[i + 2] << 16) | (out[i + 3] << 8) | out[i + 4]) >>> 0);
    }
    if (!found)
        return out;
    const parts = [];
    let size = 0;
    for (let i = 0; i + 5 <= out.length;) {
        const end = i + 1 + (((out[i + 1] << 24) | (out[i + 2] << 16) | (out[i + 3] << 8) | out[i + 4]) >>> 0);
        if (out[i] !== 0x41)
            (parts.push(out.subarray(i, end)), (size += end - i));
        i = end;
    }
    const r = new Uint8Array(size);
    let o = 0;
    for (const p of parts)
        (r.set(p, o), (o += p.length));
    return r;
}
/** Tag of the last CommandComplete in a run of backend messages. */
export function lastCommandTag(out) {
    let tag;
    for (let i = 0; i + 5 <= out.length;) {
        const end = i + 1 + (((out[i + 1] << 24) | (out[i + 2] << 16) | (out[i + 3] << 8) | out[i + 4]) >>> 0);
        if (out[i] === 0x43)
            tag = dec.decode(out.subarray(i + 5, end - 1));
        i = end;
    }
    return tag;
}
export const quoteIdent = (s) => `"${s.replace(/"/g, '""')}"`;
/** Channel names an HTTP stream may ask for: what LISTEN "<name>" accepts unchanged. */
export function validChannel(c) {
    return typeof c === "string" && c.length > 0 && !c.includes("\0") && enc.encode(c).length <= NAME_MAX;
}
