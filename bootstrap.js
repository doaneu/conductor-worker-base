/**
 * Conductor Worker Bootstrap
 *
 * Loads the worker module specified by WORKER_MODULE, registers its task
 * definition with Conductor, and starts polling. Workers only need to
 * export { workerDef, execute } — all Conductor boilerplate lives here.
 *
 * Environment variables (base):
 *   WORKER_MODULE        – Absolute path to the worker JS file (required)
 *   WORKER_CONCURRENCY   – Poll concurrency, overrides workerDef value (default: 5)
 *   WORKER_DOMAIN        – Task domain(s) to poll, overrides workerDef value.
 *                          A comma-separated list is polled in priority order;
 *                          NO_DOMAIN in the list means the default queue.
 *                          (default: none — polls the default, un-domained queue)
 *   CONDUCTOR_SERVER_URL – Conductor API base URL (default: http://localhost:8080/api)
 *   CONDUCTOR_KEY_ID     – Orkes key ID (leave blank for open-source Conductor)
 *   CONDUCTOR_KEY_SECRET – Orkes key secret (leave blank for open-source Conductor)
 */

const {
  orkesConductorClient,
  TaskManager,
  MetadataClient,
} = require("@io-orkes/conductor-javascript");
const path = require("path");
const os   = require("os");
const { PriorityPoller } = require("./lib/poller");

async function main() {
  // ---------------------------------------------------------------------------
  // Resolve worker module
  // ---------------------------------------------------------------------------
  const workerModule = process.env.WORKER_MODULE;
  if (!workerModule) {
    console.error("FATAL: WORKER_MODULE environment variable is not set.");
    process.exit(1);
  }

  const workerPath = path.resolve(workerModule);
  let worker;
  try {
    worker = require(workerPath);
  } catch (err) {
    console.error(`FATAL: Failed to load worker module at "${workerPath}": ${err.message}`);
    process.exit(1);
  }

  const { workerDef, execute } = worker;

  if (!workerDef || !workerDef.taskDefName) {
    console.error("FATAL: Worker module must export { workerDef: { taskDefName, ... }, execute }");
    process.exit(1);
  }

  if (typeof execute !== "function") {
    console.error("FATAL: Worker module must export an execute() function.");
    process.exit(1);
  }

  // ---------------------------------------------------------------------------
  // Concurrency — env var wins, falls back to workerDef, then default 5
  // ---------------------------------------------------------------------------
  const concurrency = process.env.WORKER_CONCURRENCY
    ? parseInt(process.env.WORKER_CONCURRENCY, 10)
    : (workerDef.concurrency ?? 5);

  if (isNaN(concurrency) || concurrency < 1) {
    console.error(`FATAL: WORKER_CONCURRENCY must be a positive integer, got "${process.env.WORKER_CONCURRENCY}"`);
    process.exit(1);
  }

  // ---------------------------------------------------------------------------
  // Domains — env var wins, falls back to workerDef, then the default queue.
  // A blank value means "not set", so WORKER_DOMAIN="" in the base image
  // doesn't shadow workerDef.domain.
  // ---------------------------------------------------------------------------
  let domains;
  try {
    domains = parseDomains(process.env.WORKER_DOMAIN)
           ?? parseDomains(workerDef.domain)
           ?? [null];
  } catch (err) {
    console.error(`FATAL: ${err.message}`);
    process.exit(1);
  }

  // ---------------------------------------------------------------------------
  // Conductor client
  // ---------------------------------------------------------------------------
  const client = await orkesConductorClient({
    keyId:     process.env.CONDUCTOR_KEY_ID     || "",
    keySecret: process.env.CONDUCTOR_KEY_SECRET || "",
    serverUrl: process.env.CONDUCTOR_SERVER_URL || "http://localhost:8080/api",
  });

  // ---------------------------------------------------------------------------
  // Task registration
  // ---------------------------------------------------------------------------
  if (workerDef.taskDef) {
    const metadataClient = new MetadataClient(client);
    try {
      await metadataClient.registerTasks([
        {
          // Worker-supplied metadata, with safe defaults
          retryCount:             3,
          timeoutSeconds:         360,
          timeoutPolicy:          "TIME_OUT_WF",
          retryLogic:             "FIXED",
          retryDelaySeconds:      10,
          responseTimeoutSeconds: 300,
          outputKeys:             ["result"],
          ...workerDef.taskDef,
          // These must always match — not overridable by taskDef
          name: workerDef.taskDefName,
        },
      ]);
      console.log(`Registered task definition: ${workerDef.taskDefName}`);
    } catch (err) {
      console.error(`WARNING: Task registration failed: ${err.message}`);
      // Non-fatal — task may already be registered
    }
  }

  // ---------------------------------------------------------------------------
  // Start polling
  //   One domain  → the SDK's TaskManager.
  //   Several     → PriorityPoller, which polls them in order.
  // ---------------------------------------------------------------------------
  const pollInterval = workerDef.pollInterval ?? 1000;
  let stopPolling;

  if (domains.length === 1) {
    const manager = new TaskManager(client, [
      {
        taskDefName: workerDef.taskDefName,
        execute,
        concurrency,
        pollInterval,
        domain: domains[0] ?? undefined,
      },
    ]);
    manager.startPolling();
    stopPolling = () => manager.stopPolling();
  } else {
    const poller = new PriorityPoller({
      client,
      taskType: workerDef.taskDefName,
      domains,
      execute,
      concurrency,
      pollInterval,
      workerId: os.hostname(),
    });
    poller.start();
    stopPolling = () => poller.stop();
  }

  const domainLabel = domains.map((d) => d ?? "NO_DOMAIN").join(" > ");
  console.log(
    `Worker "${workerDef.taskDefName}" polling — domains: ${domainLabel}, concurrency: ${concurrency}, pollInterval: ${pollInterval}ms`
  );

  // ---------------------------------------------------------------------------
  // Graceful shutdown — stop taking work, let running tasks report.
  // ---------------------------------------------------------------------------
  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, async () => {
      if (stopping) return;
      stopping = true;
      console.log(`${signal} received — stopping polling, waiting for running tasks`);
      try {
        await stopPolling();
      } finally {
        process.exit(0);
      }
    });
  }
}

/**
 * Parse a domain setting into an ordered list.
 *   undefined / blank       → null (not set)
 *   "a"                     → ["a"]
 *   "a,NO_DOMAIN"           → ["a", null]   (null = default queue)
 *   ["a", "NO_DOMAIN"]      → ["a", null]
 */
function parseDomains(value) {
  if (value === undefined || value === null) return null;
  const parts = (Array.isArray(value) ? value : String(value).split(","))
    .map((d) => String(d).trim())
    .filter(Boolean);
  if (parts.length === 0) return null;

  const seen = new Set();
  return parts.map((d) => {
    if (/[\s,:]/.test(d)) {
      throw new Error(`Task domain must not contain whitespace, "," or ":", got "${d}"`);
    }
    if (seen.has(d)) throw new Error(`Task domain "${d}" is listed more than once`);
    seen.add(d);
    return d === "NO_DOMAIN" ? null : d;
  });
}

main();
