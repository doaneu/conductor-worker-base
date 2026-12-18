/**
 * Priority poller — polls one task type across several task domains in
 * priority order.
 *
 * Used by bootstrap.js when a worker is given more than one domain. The SDK's
 * TaskManager polls a single domain per worker, so it can't express "take
 * priority work first, then default work".
 *
 * Each cycle fills the free concurrency slots by polling the domains in order:
 * the first domain gets every free slot, the next domain only the slots left
 * over, and so on. A lower domain is never polled while a higher one could
 * fill the free slots. If no domain has work, the poller sleeps pollInterval.
 *
 * Domain entries are strings, or null for the default (un-domained) queue.
 *
 * Usage:
 *   const poller = new PriorityPoller({
 *     client, taskType: "my_worker", domains: ["priority", null],
 *     execute, concurrency: 5, pollInterval: 1000, workerId: os.hostname(),
 *   });
 *   poller.start();
 *   await poller.stop();   // stops polling, waits for running tasks
 */

const UPDATE_RETRIES = 3;

class PriorityPoller {
  constructor({
    client,
    taskType,
    domains,
    execute,
    concurrency,
    pollInterval = 1000,
    pollTimeoutMs = 100,
    workerId,
    logger = console,
  }) {
    if (!Array.isArray(domains) || domains.length === 0) {
      throw new Error("PriorityPoller needs at least one domain");
    }
    this.client        = client;
    this.taskType      = taskType;
    this.domains       = domains;
    this.execute       = execute;
    this.concurrency   = concurrency;
    this.pollInterval  = pollInterval;
    this.pollTimeoutMs = pollTimeoutMs;
    this.workerId      = workerId;
    this.logger        = logger;

    this.running  = false;
    this.inFlight = new Set();
    this.wake     = null; // resolves the current wait early (slot freed / stop)
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.loopDone = this.loop();
  }

  /** Stop polling and wait for running tasks to finish and report. */
  async stop() {
    this.running = false;
    this.wakeUp();
    await this.loopDone;
    await Promise.allSettled([...this.inFlight]);
  }

  // ---------------------------------------------------------------------------

  async loop() {
    while (this.running) {
      const free = this.concurrency - this.inFlight.size;
      if (free <= 0) {
        await this.wait(); // until a task finishes
        continue;
      }

      let taken = 0;
      for (const domain of this.domains) {
        const want = free - taken;
        if (want <= 0 || !this.running) break;

        const tasks = await this.poll(domain, want);
        for (const task of tasks) this.run(task, domain);
        taken += tasks.length;
      }

      if (taken === 0 && this.running) await this.wait(this.pollInterval);
    }
  }

  async poll(domain, count) {
    try {
      const { data } = await this.client.get({
        security: [{ name: "X-Authorization", type: "apiKey" }],
        url: "/api/tasks/poll/batch/{tasktype}",
        path: { tasktype: this.taskType },
        query: {
          workerid: this.workerId,
          ...(domain ? { domain } : {}),
          count,
          timeout: this.pollTimeoutMs,
        },
        throwOnError: true,
      });
      return Array.isArray(data) ? data : [];
    } catch (err) {
      this.logger.error(
        `Poll failed for "${this.taskType}" in domain ${label(domain)}: ${err.message ?? err}`
      );
      return [];
    }
  }

  run(task, domain) {
    const p = this.process(task, domain).finally(() => {
      this.inFlight.delete(p);
      this.wakeUp();
    });
    this.inFlight.add(p);
  }

  async process(task, domain) {
    let result;
    try {
      result = await this.execute(task);
      if (!result || typeof result.status !== "string") {
        throw new Error("execute() must return a task result with a status");
      }
    } catch (err) {
      result = { status: "FAILED", reasonForIncompletion: err?.message ?? String(err) };
    }

    const body = {
      ...result,
      taskId:             task.taskId,
      workflowInstanceId: task.workflowInstanceId,
      workerId:           this.workerId,
    };

    for (let attempt = 1; attempt <= UPDATE_RETRIES; attempt++) {
      try {
        await this.client.post({
          security: [{ name: "X-Authorization", type: "apiKey" }],
          url: "/api/tasks",
          body,
          headers: { "Content-Type": "application/json" },
          throwOnError: true,
        });
        return;
      } catch (err) {
        this.logger.error(
          `Update failed for task ${task.taskId} (domain ${label(domain)}), ` +
          `attempt ${attempt}/${UPDATE_RETRIES}: ${err.message ?? err}`
        );
        if (attempt < UPDATE_RETRIES) await sleep(1000 * 2 ** (attempt - 1));
      }
    }
    // Conductor will time the task out (responseTimeoutSeconds) and retry it.
  }

  wait(ms) {
    return new Promise((resolve) => {
      const timer = ms === undefined ? null : setTimeout(done, ms);
      const self = this;
      function done() {
        if (timer) clearTimeout(timer);
        if (self.wake === done) self.wake = null;
        resolve();
      }
      this.wake = done;
    });
  }

  wakeUp() {
    if (this.wake) this.wake();
  }
}

function label(domain) {
  return domain ? `"${domain}"` : "(default)";
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = { PriorityPoller };
