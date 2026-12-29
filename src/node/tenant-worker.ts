/** The thread behind ThreadTenant (thread.ts): one database, driven by messages. */
import type { WireSession } from "../engine/tenant-engine";
import type { RpcResult } from "../types";
import { storesFromEnv } from "./host";
import { LocalTenant, type UnitWire } from "./tenant";
import type { FromThread, ThreadState, ToThread } from "./thread";

declare const self: { postMessage(m: FromThread): void; onmessage: ((e: MessageEvent<ToThread>) => void) | null };

let unit: LocalTenant;
let last = "";
let ids = 0;
const wires = new Map<number, { session: WireSession; wire: UnitWire }>();
const streams = new Map<number, ReadableStreamDefaultReader<Uint8Array>>();
const asked = new Map<number, (v: boolean) => void>();

const post = (m: FromThread) => self.postMessage(m);

/** Tell the host when anything it looks at changed. Posted before replies, so it is never behind. */
function report() {
  if (!unit) return;
  const state: ThreadState = { booted: unit.booted, subscriptions: unit.subscriptions, working: unit.working };
  const text = JSON.stringify(state);
  if (text === last) return;
  // Booting leaves a lot of garbage (the unpacked data directory, initdb), and a thread's heap
  // is not under enough pressure to be collected soon.
  if (state.booted && !last.includes('"booted":true')) setTimeout(() => Bun.gc(true), 100);
  last = text;
  post({ t: "state", state });
}

async function answer(id: number, fn: () => Promise<unknown>, session?: WireSession) {
  const wire = () => session && { status: session.status, held: !!session.release, ended: session.ended, idle: session.idle };
  try {
    const value = await fn();
    const stream = (value as RpcResult<unknown> | undefined)?.ok && (value as { result: unknown }).result;
    report();
    if (stream instanceof ReadableStream) {
      const n = ++ids;
      streams.set(n, stream.getReader());
      return post({ t: "ok", id, value: null, stream: n });
    }
    post({ t: "ok", id, value, wire: wire() });
  } catch (e: any) {
    report();
    post({ t: "fail", id, error: { name: e?.constructor?.name ?? "Error", message: String(e?.message ?? e) }, wire: wire() });
  }
}

self.onmessage = ({ data: m }) => {
  switch (m.t) {
    case "init": {
      const { flags, ...o } = m.init;
      unit = new LocalTenant({
        ...o,
        ...storesFromEnv(o.env),
        flags: new Int32Array(flags),
        exists: (tenant) =>
          new Promise((resolve) => {
            const id = ++ids;
            asked.set(id, resolve);
            post({ t: "exists", id, tenant });
          }),
        onState: report,
      });
      return;
    }
    case "call":
      return void answer(m.id, () => unit.call(m.method, m.args));
    case "wire": {
      let w = wires.get(m.wire);
      if (!w) {
        const session: WireSession = {
          release: null,
          status: "I",
          pid: m.pid,
          notify: (channel, payload, pid) => post({ t: "notify", wire: m.wire, channel, payload, pid }),
          terminate: (message, code) => post({ t: "terminate", wire: m.wire, message, code }),
        };
        wires.set(m.wire, (w = { session, wire: unit.wire(session) }));
      }
      const { session, wire } = w;
      if (m.op === "close") wires.delete(m.wire);
      return void answer(m.id, () => (wire[m.op] as (...a: unknown[]) => Promise<unknown>)(...m.args), session);
    }
    case "do":
      return void answer(m.id, () => unit[m.op]());
    case "budget":
      return unit.setMemoryBudget(m.mb);
    case "pull": {
      const r = streams.get(m.stream);
      if (!r) return post({ t: "chunk", stream: m.stream, bytes: null });
      return void r.read().then(
        ({ value, done }) => {
          if (done) streams.delete(m.stream);
          post({ t: "chunk", stream: m.stream, bytes: done ? null : value });
        },
        () => (streams.delete(m.stream), post({ t: "chunk", stream: m.stream, bytes: null })),
      ).finally(report);
    }
    case "cancel": {
      const r = streams.get(m.stream);
      streams.delete(m.stream);
      return void r?.cancel().catch(() => {}).finally(report);
    }
    case "exists":
      asked.get(m.id)?.(m.value);
      asked.delete(m.id);
  }
};
