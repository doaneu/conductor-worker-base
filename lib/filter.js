/**
 * jq filter utility — shared across all workers.
 *
 * Applies a jq expression to a JSON value and returns the result.
 * Throws with a descriptive message if the expression fails, so the
 * caller can convert it to a failed() task result.
 *
 * Runs the system jq binary (installed in the base image) directly, with
 * no npm dependency. Output matches what node-jq returned before:
 *   - a single result is parsed as JSON
 *   - several results (e.g. ".items[]") come back as jq's raw text,
 *     one pretty-printed value after another
 *
 * Usage:
 *   const { applyFilter } = require('/app/lib/filter');
 *   const filtered = await applyFilter(responseBody, '.data.items[]');
 */

const { spawn } = require("child_process");

const JQ_PATH    = process.env.JQ_PATH || "jq";
const MAX_OUTPUT = 10 * 1024 * 1024; // 10 MiB, as node-jq

function applyFilter(data, expression) {
  return new Promise((resolve, reject) => {
    const fail = (msg) => reject(new Error(`jq filter error: ${msg}`));

    if (typeof expression !== "string") {
      return fail("expression must be a string");
    }

    let input;
    try {
      input = JSON.stringify(data === undefined ? null : data);
    } catch (err) {
      return fail(`input is not JSON-serialisable: ${err.message}`);
    }

    // The expression is passed as one argument, never through a shell.
    const jq = spawn(JQ_PATH, [expression], { env: {}, stdio: ["pipe", "pipe", "pipe"] });

    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (fn) => { if (!settled) { settled = true; fn(); } };

    jq.stdout.setEncoding("utf-8");
    jq.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.length > MAX_OUTPUT) {
        jq.kill();
        done(() => fail("output exceeds 10 MiB"));
      }
    });
    jq.stderr.on("data", (chunk) => { stderr += chunk; });

    jq.on("error", (err) => done(() => fail(err.message)));
    jq.stdin.on("error", () => {}); // jq exited early; the close handler reports why
    jq.on("close", (code) => done(() => {
      if (code !== 0) return fail(stderr.trim() || `jq exited with code ${code}`);
      const text = stdout.replace(/\r?\n$/, "");
      try {
        resolve(JSON.parse(text));
      } catch {
        resolve(text);
      }
    }));

    jq.stdin.end(input);
  });
}

module.exports = { applyFilter };
