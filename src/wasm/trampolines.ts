/**
 * A small module that takes the JavaScript out of Postgres's call stack, so a running query can be
 * suspended (WebAssembly JSPI refuses to suspend a stack with JavaScript frames in it).
 *
 * Emscripten implements setjmp with JavaScript: every call that may be jumped out of goes through
 * an `invoke_<signature>` import, which calls back into wasm inside try/catch. invoke_* here does
 * the same in wasm, catching the JavaScript exception through WebAssembly.JSTag. The module also
 * wraps the two imports a running query keeps calling, the interrupt poll and the clock, and
 * suspends there when asked to. suspend.ts is the JavaScript side.
 */
const I32 = 0x7f, I64 = 0x7e, F32 = 0x7d, F64 = 0x7c, EXTERNREF = 0x6f, VOID = 0x40;
const TYPES: Record<string, number> = { i: I32, j: I64, f: F32, d: F64 };

const uleb = (v: number): number[] => {
  const o: number[] = [];
  do {
    const x = v & 127;
    v >>>= 7;
    o.push(v ? x | 128 : x);
  } while (v);
  return o;
};
const str = (s: string) => [...uleb(s.length), ...new TextEncoder().encode(s)];
const section = (id: number, items: number[][]) => {
  const body = [...uleb(items.length), ...items.flat()];
  return [id, ...uleb(body.length), ...body];
};

/**
 * `signatures` in emscripten's notation: result, then parameters ("vii", "jiij"). The module also makes
 * the function table, which Postgres then imports: `tableLimits` is its type (patch-interrupts.ts).
 */
export function trampolines(signatures: string[], tableLimits: Uint8Array): Uint8Array<ArrayBuffer> {
  const types: number[][] = [];
  const type = (params: number[], result?: number) => {
    const t = [0x60, ...uleb(params.length), ...params, ...(result === undefined ? [0] : [1, result])];
    const at = types.findIndex((x) => String(x) === String(t));
    return at >= 0 ? at : types.push(t) - 1;
  };
  const func = (name: string, t: number) => [...str("js"), ...str(name), 0, ...uleb(t)];
  // Function indexes follow the order of these imports.
  const [save, caught, poll, slice, clock, sleeping, suspend] = [0, 1, 2, 3, 4, 5, 6];
  const imports = [
    func("save", type([], I32)),
    func("caught", type([EXTERNREF, I32])),
    func("poll", type([], F64)),
    func("slice", type([], I32)),
    func("clock", type([I32, I64, I32], I32)),
    func("sleeping", type([], I32)),
    func("suspend", type([])),
    [...str("js"), ...str("tag"), 4, 0, ...uleb(type([EXTERNREF]))],
  ];
  const TAG = 0, DROP = 0x1a, END = 0x0b;
  const call = (f: number) => [0x10, ...uleb(f)];
  const get = (i: number) => [0x20, ...uleb(i)];
  // Suspending fails where JavaScript is on the stack after all (dlopen): then just go on.
  const trySuspend = [0x06, VOID, ...call(suspend), 0x07, TAG, DROP, END];

  const funcs: number[][] = [];
  const code: number[][] = [];
  const exports: number[][] = [[...str("__indirect_function_table"), 1, 0]];
  const define = (name: string, t: number, locals: number[], body: number[]) => {
    const b = [...locals, ...body, END];
    exports.push([...str(name), 0, ...uleb(7 + funcs.length)]);
    funcs.push(uleb(t));
    code.push([...uleb(b.length), ...b]);
  };
  define("emscripten_date_now", type([], F64), [1, 1, F64], [
    ...call(poll), 0x21, 0, ...call(slice), 0x04, VOID, ...trySuspend, ...call(poll), 0x21, 0, END, ...get(0),
  ]);
  define("clock_time_get", type([I32, I64, I32], I32), [0], [
    ...call(sleeping), 0x04, VOID, ...trySuspend, END, ...get(0), ...get(1), ...get(2), ...call(clock),
  ]);
  for (const s of signatures) {
    const params = [...s.slice(1)].map((c) => TYPES[c]);
    const result = TYPES[s[0]];
    const sp = params.length + 1;
    const zero = result === undefined ? [] : result === I32 ? [0x41, 0] : result === I64 ? [0x42, 0] : result === F32 ? [0x43, 0, 0, 0, 0] : [0x44, 0, 0, 0, 0, 0, 0, 0, 0];
    define(`invoke_${s}`, type([I32, ...params], result), [1, 1, I32], [
      ...call(save), 0x21, ...uleb(sp),
      0x06, result ?? VOID,
      ...params.flatMap((_, i) => get(i + 1)), ...get(0), 0x11, ...uleb(type(params, result)), 0,
      0x07, TAG, ...get(sp), ...call(caught), ...zero,
      END,
    ]);
  }
  return Uint8Array.from([
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...section(1, types), ...section(2, imports), ...section(3, funcs), ...section(4, [[...tableLimits]]), ...section(7, exports), ...section(10, code),
  ]);
}
