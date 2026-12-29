/** Durable Object storage → SyncStorage. Counts billed rows from the cursors. */
export function fromDurableObjectStorage(storage) {
    const billing = { rowsRead: 0, rowsWritten: 0 };
    return {
        billing,
        sql: {
            exec: (q, ...b) => {
                const c = storage.sql.exec(q, ...b);
                // Writes without RETURNING are complete once exec returns; reads finish in toArray().
                let r = c.rowsRead ?? 0;
                let w = c.rowsWritten ?? 0;
                billing.rowsRead += r;
                billing.rowsWritten += w;
                return {
                    toArray: () => {
                        const rows = c.toArray();
                        billing.rowsRead += (c.rowsRead ?? 0) - r;
                        billing.rowsWritten += (c.rowsWritten ?? 0) - w;
                        r = c.rowsRead ?? 0;
                        w = c.rowsWritten ?? 0;
                        return rows;
                    },
                };
            },
        },
        transactionSync: (fn) => storage.transactionSync(fn),
    };
}
/** Normalize SQLite BLOB values (ArrayBuffer on Cloudflare, Uint8Array on bun/node). */
export const blob = (v) => v instanceof Uint8Array
    ? v
    : v instanceof ArrayBuffer
        ? new Uint8Array(v)
        : ArrayBuffer.isView(v)
            ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
            : new Uint8Array(0);
