import type { WireSession } from "../engine/tenant-engine";
import { SessionLostError } from "../engine/tenant-engine";
import { cancelBuffer, clearCancel, interruptAll, requestCancel } from "../wasm/interrupts";
import { interruptibleWasm } from "./interrupts";
import { startThread, type Thread } from "./threads";
import type { HostEnv } from "./host";
import type { EngineMethod, OpenTenant, UnitWire } from "./tenant";

/**
 * A database on a thread of its own, so that a long query holds up neither other databases nor
 * the host's own work (health checks, cancel requests). The thread runs a LocalTenant with its own
 * connection to object storage; everything crosses over as messages, in order.
 */

export interface ThreadInit {
  tenant: string;
  env: HostEnv;
  path?: string;
  template?: Uint8Array;
  memoryBudgetMB?: number;
  wasm: WebAssembly.Module;
  flags: SharedArrayBuffer;
}

/** What the host may ask about without waiting for the thread. */
export interface ThreadState {
  booted: boolean;
  subscriptions: number;
  working: boolean;
}

export type ToThread =
  | { t: "init"; init: ThreadInit }
  | { t: "call"; id: number; method: EngineMethod; args: unknown[] }
  | { t: "wire"; id: number; wire: number; op: "start" | "cycle" | "close"; args: unknown[]; pid?: number }
  | { t: "do"; id: number; op: "finish" | "disconnect" | "close" }
  | { t: "budget"; mb: number | undefined }
  | { t: "pull"; stream: number }
  | { t: "cancel"; stream: number }
  | { t: "exists"; id: number; value: boolean };

export interface WireState {
  status: string;
  held: boolean;
  ended?: string;
  idle?: WireSession["idle"];
}

export type FromThread =
  | { t: "state"; state: ThreadState }
  | { t: "ok"; id: number; value: unknown; stream?: number; wire?: WireState }
  | { t: "fail"; id: number; error: { name: string; message: string }; wire?: WireState }
  | { t: "chunk"; stream: number; bytes: Uint8Array | null }
  | { t: "notify"; wire: number; channel: string; payload: string; pid: number }
  | { t: "terminate"; wire: number; message: string; code: string }
  | { t: "exists"; id: number; tenant: string };

const LOST = "the database's thread stopped while running this. Request outcome unknown.";

type Waiting = { resolve(v: unknown): void; reject(e: Error): void; session?: WireSession };

export class ThreadTenant implements OpenTenant {
  private thread?: Thread<ToThread, FromThread>;
  private readonly flags: Int32Array;
  private state: ThreadState = { booted: false, subscriptions: 0, working: false };
  private readonly waiting = new Map<number, Waiting>();
  private readonly streams = new Map<number, ReadableStreamDefaultController<Uint8Array>>();
  private readonly sessions = new Map<number, WireSession>();
  private ids = 0;
  private gone = false;
  private readonly started: Promise<void>;

  constructor(
    private readonly o: {
      tenant: string;
      env: HostEnv;
      path?: string;
      template?: Uint8Array;
      memoryBudgetMB?: number;
      exists(tenant: string): boolean | Promise<boolean>;
      /** The thread died: the host drops this tenant, and the next request opens it again. */
      onLost(): void;
    },
  ) {
    const flags = cancelBuffer();
    this.flags = new Int32Array(flags);
    this.started = this.start(flags);
    this.started.catch((e) => (console.error(`[blobgres ${o.tenant}] could not start`, e), this.lost()));
  }

  private async start(flags: SharedArrayBuffer) {
    const { onLost: _, exists: __, ...init } = this.o;
    const wasm = await interruptibleWasm();
    if (this.gone) return;
    const thread = await startThread<ToThread, FromThread>("tenant-worker", {
      message: (m) => this.receive(m),
      error: (message) => {
        console.error(`[blobgres ${init.tenant}] thread failed`, message);
        this.lost();
      },
      exit: () => this.lost(),
    });
    if (this.gone) return thread.terminate();
    this.thread = thread;
    thread.post({ t: "init", init: { ...init, wasm, flags } });
  }

  get booted() {
    return this.state.booted;
  }
  get subscriptions() {
    return this.state.subscriptions;
  }
  get working() {
    return this.state.working;
  }

  private lost() {
    if (this.gone) return;
    this.kill();
    this.o.onLost();
  }

  private async post(m: ToThread) {
    await this.started;
    if (!this.gone) this.thread!.post(m);
  }

  private ask(m: (id: number) => ToThread, session?: WireSession): Promise<unknown> {
    if (this.gone) return Promise.reject(new SessionLostError(LOST));
    const id = ++this.ids;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject, session });
      void this.post(m(id));
    });
  }

  private receive(m: FromThread) {
    switch (m.t) {
      case "state":
        this.state = m.state;
        return;
      case "ok":
      case "fail": {
        const w = this.waiting.get(m.id);
        this.waiting.delete(m.id);
        if (!w) return;
        if (w.session && m.wire) {
          w.session.status = m.wire.status as WireSession["status"];
          w.session.release = m.wire.held ? () => {} : null;
          w.session.ended ??= m.wire.ended;
          w.session.idle = m.wire.idle;
        }
        if (m.t === "fail") {
          return w.reject(m.error.name === "SessionLostError" ? new SessionLostError(m.error.message) : new Error(m.error.message));
        }
        return w.resolve(m.stream === undefined ? m.value : { ok: true, result: this.stream(m.stream) });
      }
      case "chunk": {
        const c = this.streams.get(m.stream);
        if (!c) return;
        if (m.bytes) return c.enqueue(m.bytes);
        this.streams.delete(m.stream);
        return c.close();
      }
      case "notify":
        return this.sessions.get(m.wire)?.notify?.(m.channel, m.payload, m.pid);
      case "terminate":
        return this.sessions.get(m.wire)?.terminate?.(m.message, m.code);
      case "exists":
        void (async () => {
          // Unknown counts as taken: a fork must not land on an existing database.
          const value = await Promise.resolve(this.o.exists(m.tenant)).catch(() => true);
          await this.post({ t: "exists", id: m.id, value });
        })();
    }
  }

  private stream(id: number): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>(
      {
        start: (c) => void this.streams.set(id, c),
        pull: () => this.post({ t: "pull", stream: id }),
        cancel: () => {
          this.streams.delete(id);
          return this.post({ t: "cancel", stream: id });
        },
      },
      { highWaterMark: 0 },
    );
  }

  async call(method: EngineMethod, args: unknown[]) {
    try {
      return await this.ask((id) => ({ t: "call", id, method, args }));
    } catch (e) {
      if (e instanceof SessionLostError) return { ok: false, error: { message: LOST, code: "OUTCOME_UNKNOWN" } };
      throw e;
    }
  }

  wire(session: WireSession): UnitWire {
    const wire = ++this.ids;
    this.sessions.set(wire, session);
    const ask = (op: "start" | "cycle" | "close", args: unknown[]) => this.ask((id) => ({ t: "wire", id, wire, op, args, pid: session.pid }), session);
    return {
      start: (o) => ask("start", [o]) as ReturnType<UnitWire["start"]>,
      cycle: (bytes, o) => ask("cycle", [bytes, o]) as Promise<Uint8Array>,
      close: async (statements) => {
        try {
          if (!this.gone) await ask("close", [statements]);
        } finally {
          this.sessions.delete(wire);
        }
      },
    };
  }

  cancel(pid: number, on: boolean) {
    if (on) requestCancel(this.flags, pid);
    else clearCancel(this.flags, pid);
  }
  interrupt(on: boolean) {
    interruptAll(this.flags, on);
  }

  finish() {
    return this.ask((id) => ({ t: "do", id, op: "finish" })) as Promise<boolean>;
  }
  setMemoryBudget(mb: number | undefined) {
    void this.post({ t: "budget", mb });
  }
  async disconnect() {
    await this.ask((id) => ({ t: "do", id, op: "disconnect" }));
  }
  async close() {
    await this.ask((id) => ({ t: "do", id, op: "close" }));
    this.kill();
  }

  halt() {
    this.kill();
  }

  kill() {
    if (this.gone) return;
    this.gone = true;
    this.state = { booted: false, subscriptions: 0, working: false };
    this.thread?.terminate();
    for (const w of this.waiting.values()) w.reject(new SessionLostError(LOST));
    this.waiting.clear();
    for (const s of this.sessions.values()) s.terminate?.("terminating connection: the database's thread stopped", "57P02");
    this.sessions.clear();
    for (const c of this.streams.values()) {
      try {
        c.error(new Error("the database's thread stopped"));
      } catch {}
    }
    this.streams.clear();
  }
}
