const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const childProcess = require("node:child_process");
const { probeVersion } = require("../../lib/server");

test(
  "preserves cancellation from a real SDK process and never spawns with an expired signal",
  { timeout: 15000 },
  async (t) => {
    const controller = new AbortController();
    const reason = new DOMException("Installation canceled", "AbortError");
    const spawn = t.mock.method(childProcess, "execFile");
    const source = "console.log('0.16.0'); setInterval(() => {}, 1000);";
    const pending = probeVersion(process.execPath, ["-e", source], {
      signal: controller.signal,
    });
    const outcome = pending.catch((error) => error);
    const child = spawn.mock.calls.at(-1).result;
    const closed = new Promise((resolve) => child.once("close", resolve));
    try {
      await Promise.race([
        once(child.stdout, "data"),
        closed.then(() => {
          throw new Error("SDK process exited before reporting its version");
        }),
      ]);
      controller.abort(reason);
      assert.equal(await outcome, reason);
      await closed;
      const calls = spawn.mock.callCount();
      await assert.rejects(
        probeVersion(process.execPath, ["-e", ""], { signal: controller.signal }),
        (error) => error === reason,
      );
      assert.equal(spawn.mock.callCount(), calls);
    } finally {
      controller.abort(reason);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
      await outcome;
    }
  },
);
