import { PGlite } from "@electric-sql/pglite";
import { TenantEngine, type WireSession } from "../engine/tenant-engine";
import type { BlobStore } from "../replication/blobstore";
import type { RpcResult } from "../types";
import { DEFAULT_POSTGRESQL_CONF } from "../config";
import { Interrupts, cancelBuffer, clearCancel, interruptAll, requestCancel } from "../wasm/interrupts";
import { interruptibleWasm } from "./interrupts";
import { bunSqliteStorage } from "./sqlite-storage";
import { pickExtensions } from "./extensions";
import type { HostEnv } from "./host";

export const ENGINE_METHODS = [
  "query", "exec", "transaction", "listen", "live", "status", "replicate", "evict", "collectGarbage", "resetFromRemote", "destroy", "fork", "history", "create",
] as const;
export type EngineMethod = (typeof ENGINE_METHODS)[number] | "exists";

/** A connection's way into its database, wherever that runs. */
export interface UnitWire {
  start(o: { settings?: Record<string, string>; exclusive?: boolean }): Promise<RpcResult<Record<string, string>>>;
  cycle(bytes: Uint8Array, o: { replay: boolean; named: string[]; stateful?: boolean }): Promise<Uint8Array>;
  close(statements: string[]): Promise<void>;
}

/** One open database: in this thread (LocalTenant) or in one of its own (src/node/thread.ts). */
export interface OpenTenant {
  /** Postgres is running. */
  readonly booted: boolean;
  readonly subscriptions: number;
  /** A background tick (replication, vacuum) is running. */
  readonly working: boolean;
  call(method: EngineMethod, args: unknown[]): Promise<unknown>;
  wire(session: WireSession): UnitWire;
  /** Cancel what connection `pid` is running; `false` withdraws a request that came too late. */
  cancel(pid: number, on: boolean): void;
  /** Interrupt whatever runs, until turned off. */
  interrupt(on: boolean): void;
  /** Does one slice of the work still waiting for its timer. True: there is more to ship. */
  finish(): Promise<boolean>;
  setMemoryBudget(mb: number | undefined): void;
  /** End connections and streams (the host is stopping). */
  disconnect(): Promise<void>;
  /** Shut Postgres down and close local storage. Throws, and stays open, when commits aren't durable. */
  close(): Promise<void>;
  /** Do nothing more on its own, and leave the rest as it is. */
  halt(): void;
  /** Drop it without shutting anything down. */
  kill(): void;
}

export interface LocalTenantOptions {
  tenant: string;
  env: HostEnv;
  store: BlobStore | null;
  journalStore: BlobStore | null;
  /** SQLite file, or undefined for memory. */
  path?: string;
  template?: Uint8Array;
  memoryBudgetMB?: number;
  exists(tenant: string): boolean | Promise<boolean>;
  /** The patched PGlite module, when already compiled. */
  wasm?: WebAssembly.Module;
  flags?: Int32Array;
  onState?: () => void;
}

/** A TenantEngine on bun:sqlite, with the timers and the gate it needs from its host. */
export class LocalTenant implements OpenTenant {
  readonly engine: TenantEngine;
  private readonly storage: ReturnType<typeof bunSqliteStorage>;
  /** Set while an exclusive section runs: new calls wait for it (blockConcurrencyWhile). */
  private gate: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private due = 0;
  private ticks = 0;
  private closed = false;
  private budget: number | undefined;
  private readonly flags: Int32Array;

  constructor(private readonly o: LocalTenantOptions) {
    const { tenant, env } = o;
    this.budget = o.memoryBudgetMB;
    this.flags = o.flags ?? new Int32Array(cancelBuffer());
    const interrupts = new Interrupts(this.flags);
    const storage = (this.storage = bunSqliteStorage(o.path));
    this.engine = new TenantEngine(
      {
        storage,
        store: o.store,
        journalStore: o.journalStore,
        interrupts,
        exists: o.exists,
        exclusive: async (fn) => {
          while (this.gate) await this.gate;
          const p = fn();
          this.gate = p.then(() => {}, () => {});
          try {
            return await p;
          } finally {
            this.gate = null;
          }
        },
        schedule: (ms) => {
          if (this.closed) return;
          const due = Date.now() + ms;
          if (this.timer && this.due <= due) return;
          if (this.timer) clearTimeout(this.timer);
          this.due = due;
          this.timer = setTimeout(() => {
            this.timer = null;
            void this.tick();
          }, ms);
          o.onState?.();
        },
        wipe: async () => {
          this.clearTimer();
          storage.dropAll();
        },
        createPg: async (fs, extra) => {
          const wasm = o.wasm ?? (await interruptibleWasm());
          interrupts.attach(fs, wasm);
          return PGlite.create({
            fs,
            pgliteWasmModule: wasm,
            postgresqlconf: [...DEFAULT_POSTGRESQL_CONF, ...extra],
            extensions: pickExtensions(env.BLOBGRES_EXTENSIONS),
          });
        },
        template: o.template,
        memoryBudgetMB: () => this.budget,
      },
      env,
    );
  }

  get booted() {
    return this.engine.booted;
  }
  get subscriptions() {
    return this.engine.subscriptions;
  }
  get working() {
    return this.ticks > 0 || !!this.gate;
  }

  private clearTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private async tick() {
    this.ticks++;
    this.o.onState?.();
    try {
      while (this.gate) await this.gate;
      await this.engine.tick();
    } catch (e) {
      console.error(`[blobgres ${this.o.tenant}] tick failed`, e);
    } finally {
      this.ticks--;
      this.o.onState?.();
    }
  }

  private async enter<T>(fn: () => Promise<T>): Promise<T> {
    while (this.gate) await this.gate;
    try {
      return await fn();
    } finally {
      this.o.onState?.();
    }
  }

  call(method: EngineMethod, args: unknown[]) {
    // Only reads, so it answers while the gate is held (a restore, an eviction).
    if (method === "exists") return Promise.resolve(this.engine.exists());
    return this.enter(() => (this.engine as any)[method](...args) as Promise<unknown>);
  }

  /**
   * Cycles wait behind exclusive sections like calls do, except while the connection holds the
   * session (inside its own transaction).
   */
  wire(session: WireSession): UnitWire {
    const { tenant } = this.o;
    const enter = <T,>(fn: () => Promise<T>) => (session.release ? fn() : this.enter(fn));
    return {
      start: (o) => enter(() => this.engine.wireStart(tenant, session, o)),
      cycle: (bytes, o) => enter(() => this.engine.wire(tenant, session, bytes, o)),
      close: (statements) => enter(() => this.engine.wireClose(tenant, session, statements)),
    };
  }

  cancel(pid: number, on: boolean) {
    if (on) requestCancel(this.flags, pid);
    else clearCancel(this.flags, pid);
  }
  interrupt(on: boolean) {
    interruptAll(this.flags, on);
  }

  async finish() {
    if (this.engine.shipping && this.engine.replicationRetryAt <= Date.now()) {
      this.clearTimer();
      await this.tick();
      return this.engine.shipping;
    }
    await this.engine.autovacuum({ closing: true });
    return false;
  }

  setMemoryBudget(mb: number | undefined) {
    if (mb === this.budget) return;
    this.budget = mb;
    this.engine.refitCache();
  }

  async disconnect() {
    this.engine.disconnect();
  }

  async close() {
    this.closed = true;
    try {
      await this.engine.close();
    } catch (e) {
      this.closed = false;
      throw e;
    }
    // Closing checkpoints, which may have scheduled a ship.
    this.kill();
  }

  halt() {
    this.closed = true;
    this.clearTimer();
  }

  kill() {
    this.halt();
    this.storage.db.close();
  }
}
