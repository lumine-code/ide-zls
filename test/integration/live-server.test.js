const { describe, before, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { LiveLspClient } = require("../../spec/helpers/live-lsp-client");
const { createProject, removeProject } = require("../../spec/helpers/project");
const { exerciseServer } = require("../../spec/helpers/exercise-server");
const { createGithubFetch } = require("../../spec/helpers/github-fetch");
const { findToolchain } = require("../../spec/helpers/server-resolver");

describe("ide-zls real ZLS and Zig SDK", () => {
  let fixture, client, adapter, edge, toolchain;
  before(
    async () => {
      toolchain = await findToolchain();
    },
    { timeout: 90000 },
  );

  beforeEach(
    async () => {
      if (!toolchain) return;

      fixture = createProject();
      const main = (await lumine.packages.activatePackage("ide-zls")).mainModule;
      lumine.config.set("ide-zls.serverPath", toolchain.serverPath);
      lumine.config.set("ide-zls.zigPath", toolchain.zigPath);
      edge = main.consumeIde({
        registerAdapter(value) {
          adapter = value;
          client = new LiveLspClient(value, fixture.rootPath);
          return { dispose() {} };
        },
      });
    },
    { timeout: 90000 },
  );
  afterEach(
    async () => {
      if (!toolchain) return;
      await client.stop();
      edge.dispose();
      lumine.config.unset("ide-zls.serverPath");
      lumine.config.unset("ide-zls.zigPath");
      await lumine.packages.deactivatePackage("ide-zls");
      await removeProject(fixture.rootPath);
    },
    { timeout: 90000 },
  );
  it(
    "returns usable compiler diagnostics, intelligence, source edits, hints, tokens and ZON formatting",
    { timeout: 90000 },
    async (t) => {
      if (!toolchain) return t.skip("Set ZLS_PATH and ZIG_PATH or install both tools on PATH.");
      const { serverInfo } = await client.start();
      assert.equal(serverInfo.version, process.env.ZLS_VERSION || "0.17.0");
      const covered = await exerciseServer(client, fixture);
      assert.ok(covered.includes("cross-file definition"));
      assert.ok(covered.includes("standard library navigation"));
      assert.ok(covered.includes("Unicode rename"));
      assert.ok(covered.includes("ZON format"));
      assert.ok(covered.includes("diagnostic clear"));
    },
  );
  it(
    "downloads and launches the verified managed native archive through the shared installer",
    {
      timeout: 90000,
      skip:
        !process.env.CI &&
        !process.env.REQUIRE_ZLS &&
        process.env.LUMINE_TEST_MANAGED_INSTALL !== "1" &&
        "Set LUMINE_TEST_MANAGED_INSTALL=1 to download and install the ZLS archive.",
    },
    async (t) => {
      if (!toolchain) return t.skip("Set ZLS_PATH and ZIG_PATH or install both tools on PATH.");
      const packagePath = (await lumine.packages.loadPackage("ide")).path;
      const ManagedServers = require(path.join(packagePath, "lib", "managed-servers"));
      const Manager = require(path.join(packagePath, "lib", "language-server-manager"));
      const manager = new Manager();
      t.mock.method(manager, "reattachAll", async () => {});
      const managed = new ManagedServers(manager, {
        storageRoot: path.join(fixture.rootPath, "managed"),
        fetchUrl: createGithubFetch({ token: process.env.LUMINE_TEST_GITHUB_TOKEN }),
      });
      manager.setManagedServers(managed);
      manager.registerAdapter(adapter);
      try {
        const record = await managed.install(adapter.id, {
          version: process.env.ZLS_VERSION || "0.17.0",
        });
        assert.match(record.checksum, /^sha256:[a-f0-9]{64}$/);
        lumine.config.set("ide-zls.serverPath", "");
        const { serverInfo } = await client.start(managed.installFor(adapter));
        assert.equal(serverInfo.version, record.version);
        const covered = await exerciseServer(client, fixture);
        assert.ok(covered.includes("code actions"));
      } finally {
        await client.stop();
        await manager.deactivate();
      }
    },
  );
});
