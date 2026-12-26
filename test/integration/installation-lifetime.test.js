const { describe, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const { serverApi } = require("../../spec/helpers/server-resolver");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const childProcess = require("node:child_process");

describe("ZLS installation SDK lifetime", () => {
  for (const operation of ["latest", "install"]) {
    it(`rejects an expired ${operation} SDK probe without starting release discovery`, async (t) => {
      const server = require("../../lib/server");
      const controller = new AbortController();
      const reason = new DOMException("Installation canceled", "AbortError");
      let entered, finish;
      const started = new Promise((resolve) => (entered = resolve));
      t.mock.method(
        server,
        "probeVersion",
        (_command, _args, options = {}) =>
          new Promise((resolve, reject) => {
            entered();
            finish = () => resolve("0.16.0");
            options.signal?.addEventListener("abort", () => reject(options.signal.reason), {
              once: true,
            });
          }),
      );
      const result2 = { version: "0.16.0", assets: [] };
      const result = { version: "0.16.0" };
      const api = serverApi({
        signal: controller.signal,
        latestGithubRelease: mock.fn(async () => result),
        githubReleaseByTag: mock.fn(async () => result2),
      });
      const pending =
        operation === "latest"
          ? server.latestServerVersion(api, process.execPath)
          : server.installServer(
              { storagePath: specDirectory, version: "0.16.0", api, signal: controller.signal },
              process.execPath,
            );
      const outcome = pending.catch((error) => error);
      await started;
      controller.abort(reason);
      finish();
      assert.equal(await outcome, reason);
      assert.equal(api.latestGithubRelease.mock.callCount(), 0);
      assert.equal(api.githubReleaseByTag.mock.callCount(), 0);
    });
  }

  it(
    "preserves cancellation from a real SDK process and never spawns with an expired signal",
    { timeout: 15000 },
    async (t) => {
      const server = require("../../lib/server");
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ide-zig-lifetime-"));
      const marker = path.join(directory, "started.json");
      const controller = new AbortController();
      const reason = new DOMException("Installation canceled", "AbortError");
      const spawn = t.mock.method(childProcess, "execFile");
      const source = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '{}'); console.log('0.16.0'); setInterval(() => {}, 1000);`;
      const pending = server.probeVersion(process.execPath, ["-e", source], {
        signal: controller.signal,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      });
      const outcome = pending.catch((error) => error);
      const child = spawn.mock.calls.at(-1).result;
      const closed = new Promise((resolve) => child.once("close", resolve));
      try {
        const deadline = Date.now() + 10000;
        while (!fs.existsSync(marker) && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(fs.existsSync(marker), true);
        controller.abort(reason);
        assert.equal(await outcome, reason);
        await closed;
        const calls = spawn.mock.callCount();
        await assert.rejects(
          server.probeVersion(process.execPath, ["-e", ""], { signal: controller.signal }),
          (error) => isDeepStrictEqual(error, reason),
        );
        assert.equal(spawn.mock.callCount(), calls);
      } finally {
        controller.abort(reason);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await closed;
        await outcome;
        fs.rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
