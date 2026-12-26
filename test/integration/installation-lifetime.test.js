const { describe, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const { serverApi } = require("../../spec/helpers/server-resolver");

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
});
