/**
 * Lets the host interrupt a running query. PGlite runs Postgres on the calling thread, so no
 * signal or timer can arrive while a query runs: statement_timeout and cancel requests did nothing.
 *
 * Postgres already polls: CHECK_FOR_INTERRUPTS() calls ProcessInterrupts() when InterruptPending is
 * set. patchInterrupts() replaces the body of ProcessInterrupts with a wrapper (its original body
 * moves to a new function at the end) that calls the emscripten_date_now import every
 * `pollEvery` calls, runs the original, and sets InterruptPending again so that polling goes on. The
 * host's side of that import (interrupts.ts) delivers timers and cancel requests that are due. A
 * prime number of calls, or a loop could have every poll meet Postgres at the same point.
 *
 * With `importTable` the module also imports its function table instead of making it, so that
 * trampolines.ts can call through it (Workers, see suspend.ts).
 */
const uleb = (v) => {
    const o = [];
    do {
        let x = v & 127;
        v >>>= 7;
        if (v)
            x |= 128;
        o.push(x);
    } while (v);
    return o;
};
const sleb = (v) => {
    const o = [];
    for (;;) {
        const x = v & 127;
        v >>= 7;
        if ((v === 0 && !(x & 64)) || (v === -1 && x & 64)) {
            o.push(x);
            return o;
        }
        o.push(x | 128);
    }
};
class Reader {
    p = 0;
    b;
    // Spelled out: build-wasm.mjs runs this file in Node, which only strips types.
    constructor(b) {
        this.b = b;
    }
    u() {
        let r = 0, s = 0, x;
        do {
            x = this.b[this.p++];
            r |= (x & 127) << s;
            s += 7;
        } while (x & 128);
        return r >>> 0;
    }
    s() {
        let r = 0, s = 0, x;
        do {
            x = this.b[this.p++];
            r |= (x & 127) << s;
            s += 7;
        } while (x & 128);
        return s < 32 && x & 64 ? r | (-1 << s) : r;
    }
    name() {
        const n = this.u();
        this.p += n;
        return new TextDecoder().decode(this.b.subarray(this.p - n, this.p));
    }
    limits() {
        const f = this.b[this.p++];
        this.u();
        if (f & 1)
            this.u();
    }
}
/** The type of the module's function table, as its table section has it. */
export function tableType(bytes) {
    for (let p = 8; p < bytes.length;) {
        const r = new Reader(bytes);
        r.p = p + 1;
        const size = r.u();
        if (bytes[p] === 4)
            return bytes.slice(r.p + 1, r.p + size);
        p = r.p + size;
    }
    throw new Error("no table section");
}
/** pglite.wasm in, the patched module out. */
export function patchInterrupts(bytes, { importTable = false, pollEvery = 251 } = {}) {
    const sections = [];
    for (let p = 8; p < bytes.length;) {
        const r = new Reader(bytes);
        r.p = p + 1;
        const size = r.u();
        sections.push({ id: bytes[p], body: bytes.subarray(r.p, r.p + size) });
        p = r.p + size;
    }
    const body = (id) => {
        const s = sections.find((x) => x.id === id);
        if (!s)
            throw new Error(`patchInterrupts: no section ${id}`);
        return s.body;
    };
    let importedFuncs = 0, importedGlobals = 0, dateNow = -1;
    let r = new Reader(body(2));
    const imports = r.u();
    const importsAt = r.p;
    for (let n = imports; n > 0; n--) {
        r.name();
        const field = r.name();
        const kind = r.b[r.p++];
        if (kind === 0) {
            r.u();
            if (field === "emscripten_date_now")
                dateNow = importedFuncs;
            importedFuncs++;
        }
        else if (kind === 1)
            (r.p++, r.limits());
        else if (kind === 2)
            r.limits();
        else if (kind === 3)
            ((r.p += 2), importedGlobals++);
        else if (kind === 4)
            (r.p++, r.u());
        else
            throw new Error(`patchInterrupts: import kind ${kind}`);
    }
    let processInterrupts = -1, pendingGlobal = -1;
    r = new Reader(body(7));
    for (let n = r.u(); n > 0; n--) {
        const name = r.name();
        const kind = r.b[r.p++];
        const index = r.u();
        if (kind === 0 && name === "ProcessInterrupts")
            processInterrupts = index;
        if (kind === 3 && name === "InterruptPending")
            pendingGlobal = index;
    }
    if (dateNow < 0 || processInterrupts < 0 || pendingGlobal < 0)
        throw new Error("patchInterrupts: this PGlite build lacks the exports it needs");
    // The address of InterruptPending: the constant its exported global is initialized with.
    let pendingAddr = -1;
    r = new Reader(body(6));
    const globals = r.u();
    const globalsAt = r.p;
    for (let i = 0; i < globals; i++) {
        r.p += 2; // value type, mutability
        const op = r.b[r.p++];
        let v = -1;
        if (op === 0x41)
            v = r.s();
        else if (op === 0x23)
            r.u();
        else if (op === 0x42)
            while (r.b[r.p++] & 128)
                ;
        else if (op === 0x44)
            r.p += 8;
        else if (op === 0x43)
            r.p += 4;
        else
            throw new Error(`patchInterrupts: global init opcode ${op}`);
        if (r.b[r.p++] !== 0x0b)
            throw new Error("patchInterrupts: unexpected global init");
        if (importedGlobals + i === pendingGlobal)
            pendingAddr = v;
    }
    if (pendingAddr <= 0)
        throw new Error("patchInterrupts: InterruptPending has no constant address");
    const counter = importedGlobals + globals;
    const newGlobals = [...uleb(globals + 1)];
    const globalBody = concat([Uint8Array.from(newGlobals), body(6).subarray(globalsAt), Uint8Array.of(0x7f, 1, 0x41, 0, 0x0b)]);
    // Function section: the moved body gets the same type, () -> ().
    r = new Reader(body(3));
    const funcs = r.u();
    const typesAt = r.p;
    const slot = processInterrupts - importedFuncs;
    let type = -1;
    for (let i = 0; i <= slot; i++)
        type = r.u();
    const original = importedFuncs + funcs;
    const funcBody = concat([Uint8Array.from(uleb(funcs + 1)), body(3).subarray(typesAt), Uint8Array.from(uleb(type))]);
    const wrapper = [
        0, // no locals
        0x23, ...uleb(counter), 0x41, 1, 0x6a, 0x24, ...uleb(counter), // counter++
        0x23, ...uleb(counter), 0x41, ...sleb(pollEvery), 0x70, 0x45, // counter % pollEvery == 0
        0x04, 0x40, 0x10, ...uleb(dateNow), 0x1a, 0x0b, // if: date_now(); drop
        0x10, ...uleb(original),
        0x41, ...sleb(pendingAddr), 0x41, 1, 0x36, 2, 0, // InterruptPending = 1
        0x0b,
    ];
    const code = body(10);
    r = new Reader(code);
    const n = r.u();
    const codeAt = r.p;
    for (let i = 0; i < slot; i++) {
        const size = r.u();
        r.p += size;
    }
    const from = r.p;
    const size = r.u();
    const to = r.p + size;
    const codeBody = concat([
        Uint8Array.from(uleb(n + 1)),
        code.subarray(codeAt, from),
        Uint8Array.from([...uleb(wrapper.length), ...wrapper]),
        code.subarray(to),
        code.subarray(from, to),
    ]);
    // The one table: from "(table ...)" in its own section to "(import "env" ... (table ...))".
    const table = body(4);
    if (importTable && table[0] !== 1)
        throw new Error("patchInterrupts: expected one table");
    const name = (s) => [s.length, ...new TextEncoder().encode(s)];
    const importBody = concat([
        Uint8Array.from(uleb(imports + 1)), body(2).subarray(importsAt),
        Uint8Array.from([...name("env"), ...name("__indirect_function_table"), 1]), table.subarray(1),
    ]);
    const out = [bytes.subarray(0, 8)];
    for (const s of sections) {
        if (importTable && s.id === 4)
            continue;
        const b = importTable && s.id === 2 ? importBody : s.id === 3 ? funcBody : s.id === 6 ? globalBody : s.id === 10 ? codeBody : s.body;
        out.push(Uint8Array.from([s.id, ...uleb(b.length)]), b);
    }
    return concat(out);
}
function concat(parts) {
    const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
    let o = 0;
    for (const p of parts)
        (out.set(p, o), (o += p.length));
    return out;
}
