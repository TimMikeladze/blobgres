/**
 * Runs `stop` on SIGTERM or SIGINT, then exits. In a container this process is PID 1, for which the
 * kernel ignores both signals unless there is a handler. A second signal exits at once.
 */
export function onStop(stop: () => Promise<unknown>) {
  let stopping = false;
  const handler = (signal: string) => {
    if (stopping) process.exit(1);
    stopping = true;
    console.log(`[blobgres] ${signal}: shutting down`);
    stop().then(
      () => process.exit(0),
      (e) => {
        console.error("[blobgres] shutdown failed", e);
        process.exit(1);
      },
    );
  };
  process.on("SIGTERM", handler);
  process.on("SIGINT", handler);
}
