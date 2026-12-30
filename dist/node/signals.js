/**
 * Runs `stop` on SIGTERM or SIGINT, then exits. In a container this process is PID 1, for which the
 * kernel ignores both signals unless there is a handler. A second signal exits at once.
 */
export function onStop(stop) {
    // Whoever read the log has gone. Node would end the process at the next line, without `stop`.
    for (const out of [process.stdout, process.stderr])
        out.on("error", () => { });
    let stopping = false;
    const handler = (signal) => {
        if (stopping)
            process.exit(1);
        stopping = true;
        console.log(`[blobgres] ${signal}: shutting down`);
        stop().then(() => process.exit(0), (e) => {
            console.error("[blobgres] shutdown failed", e);
            process.exit(1);
        });
    };
    process.on("SIGTERM", handler);
    process.on("SIGINT", handler);
}
