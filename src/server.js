import app from "./app.js";
import { closePool, testDatabaseConnectionWithRetry } from "./config/pg.js";
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  startStaleProcessingRecovery,
  stopStaleProcessingRecovery,
} from "./services/video/staleProcessingRecovery.js";
import { closeQueue } from "./queues/videoQueue.js";
import { closeImageQueue } from "./queues/imageProcessingQueue.js";
import { closeVideoProcessingEvents } from "./queues/videoProcessingEvents.js";
import {
  closeCleanupQueue,
} from "./queues/videoCleanupQueue.js";
import {
  closeVideoCleanupEvents,
} from "./queues/videoCleanupEvents.js";
import {
  closeAllCleanupStreams,
} from "./services/admin/video/cleanupProgressStream.js";
import { PORT, NODE_ENV } from "./config/env.js";
import { describeRedisUrl, REDIS_URL } from "./config/redis.js";
import { logCrash, logProcessStartup, logSignal } from "./utils/diagnosticLogger.js";

let httpServer = null;

logProcessStartup("API", { nodeEnv: NODE_ENV, port: PORT });

const runPendingMigrations = () => new Promise((resolve, reject) => {
  const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  execFile(process.execPath, [path.join(serverRoot, 'scripts', 'migrate.js'), 'up'], {
    cwd: serverRoot,
    env: process.env,
    timeout: 120000,
    windowsHide: true,
  }, (error, stdout, stderr) => {
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
    if (error) return reject(error);
    resolve();
  });
});

const startServer = async () => {
  await testDatabaseConnectionWithRetry();
  console.log('[postgres] Connection verified');

  await runPendingMigrations();
  console.log('[postgres] Pending migrations applied');

  // Reconcile videos stuck in "processing" (lost Redis data, crash between
  // the PostgreSQL status update and enqueue, missed final DB write) â€” see
  // staleProcessingRecovery.js.
  startStaleProcessingRecovery();

  httpServer = app.listen(PORT, () => {
    console.log(`VECTOR server running on port ${PORT}`);
    console.log(`Environment: ${NODE_ENV}`);
    console.log(`Redis: ${describeRedisUrl(REDIS_URL)}`);
  });
};

/**
 * Coordinated API shutdown: stop accepting new requests, let in-flight ones
 * finish, close the queue producer connection, then PostgreSQL. The transcode
 * worker is a separate process with its own shutdown handling.
 */
export const shutdown = async (signal) => {
  logSignal("API", signal, { phase: "shutdown-requested" });
  console.log(`${signal} received â€” shutting down the API gracefully`);
  try {
    stopStaleProcessingRecovery();
    // End SSE cleanup streams first (same rationale as the processing
    // streams below â€” a live stream must not hold httpServer.close() open
    // until its 10-minute lifetime cap).
    await closeAllCleanupStreams();
    // End SSE processing streams BEFORE closing the HTTP server: close()
    // waits for open connections to finish, and a live event stream would
    // keep it hanging until its (minutes-long) lifetime cap elapsed â€” far
    // past the platform's SIGTERM window. Ends each stream with its final
    // event; clients fall back to the thumbnail poll loop. (A no-op when
    // nobody was watching, and also closes the lazily created shared
    // QueueEvents connection.)
    await closeVideoProcessingEvents();
    if (httpServer) {
      httpServer.closeIdleConnections?.();
      await new Promise((resolve) => httpServer.close(resolve));
    }
    await closeQueue();
    await closeImageQueue();
    await closeCleanupQueue();
    await closeVideoCleanupEvents();
    await closePool();
    console.log("API shutdown complete");
    console.log(`[PROCESS] API exiting pid=${process.pid} exitCode=0 timestamp=${new Date().toISOString()}`);
    process.exitCode = 0;
  } catch (error) {
    console.error("Error during API shutdown:", error);
    logCrash("API", "shutdown-failure", error, { signal });
    await Promise.allSettled([
      closeVideoProcessingEvents(),
      closeVideoCleanupEvents(),
      closeQueue(),
      closeImageQueue(),
      closeCleanupQueue(),
      closePool(),
    ]);
    console.log(`[PROCESS] API exiting pid=${process.pid} exitCode=1 timestamp=${new Date().toISOString()}`);
    process.exit(1);
  }
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGQUIT", () => shutdown("SIGQUIT"));
process.on("uncaughtException", (error) => {
  logCrash("API", "uncaughtException", error, { phase: "runtime" });
});
process.on("unhandledRejection", (reason, promise) => {
  logCrash("API", "unhandledRejection", reason instanceof Error ? reason : new Error(String(reason)), { promise: !!promise });
});

process.on("beforeExit", (code) => {
  console.log(`[PROCESS] API beforeExit pid=${process.pid} exitCode=${code} timestamp=${new Date().toISOString()}`);
});

process.on("exit", (code) => {
  console.log(`[PROCESS] API exit pid=${process.pid} exitCode=${code} timestamp=${new Date().toISOString()}`);
});

startServer().catch((error) => {
  logCrash("API", "startup-failure", error, { phase: "boot" });
  closePool().finally(() => process.exit(1));
});

