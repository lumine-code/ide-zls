const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const {
  resolver,
  serverContext,
  installContext,
  serverApi,
} = require("../../spec/helpers/server-resolver");
const fs = require("node:fs");
const path = require("node:path");
const { createProject, removeProject } = require("../../spec/helpers/project");
describe("ide-zls executable discovery and managed releases", () => {
  let fixture, server;
  beforeEach(async () => {
    fixture = createProject();
    await lumine.packages.activatePackage("ide-zls");
    server = require("../../lib/server");
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("ide-zls");
    await removeProject(fixture.rootPath);
  });
  it("prefers the configured server over managed and system copies", async (t) => {
    const resolveZigResult = process.execPath;
    t.mock.method(server, "resolveZig", async () => resolveZigResult);
    t.mock.method(server, "probeVersion", async () => "0.16.0");
    const launch = await server.resolveServer(
      serverContext({
        managedServer: {
          binaryPath: path.join(fixture.rootPath, "missing"),
        },
      }),
      process.execPath,
    );
    assert.equal(launch.command, process.execPath);
    assert.deepEqual(launch.args, []);
    assert.equal(launch.version, "0.16.0");
  });
  it("uses the managed binary before searching PATH", async (t) => {
    const resolveZigResult = process.execPath;
    t.mock.method(server, "resolveZig", async () => resolveZigResult);
    t.mock.method(server, "probeVersion", async () => "0.16.0");
    assert.equal(
      (
        await server.resolveServer(
          serverContext({ managedServer: { binaryPath: process.execPath } }),
          "",
        )
      ).command,
      process.execPath,
    );
  });
  it("validates explicit SDK paths before starting a replacement server", async () => {
    assert.equal(
      await server.resolveZig(serverContext({ env: { PATH: "" } }), process.execPath),
      process.execPath,
    );
    await assert.rejects(server.resolveZig(serverContext(), "relative/zig"), {
      message: /absolute/,
    });
    await assert.rejects(server.resolveZig(serverContext(), fixture.rootPath), {
      message: /must name a file/,
    });
    await assert.rejects(
      server.resolveServer(serverContext(), path.join(fixture.rootPath, "missing")),
    );
  });
  it("refuses mismatching or development SDKs instead of running an incompatible build runner", async (t) => {
    const resolveZigResult = process.execPath;
    t.mock.method(server, "resolveZig", async () => resolveZigResult);
    t.mock.method(server, "probeVersion", async (_command, args) =>
      args[0] === "version" ? "0.15.2" : "0.16.0",
    );
    await assert.rejects(server.resolveServer(serverContext(), process.execPath), {
      message: /same major and minor/,
    });
    server.probeVersion.mock.mockImplementation(async (_command, args) =>
      args[0] === "version" ? "0.16.0-dev.123" : "0.16.0",
    );
    await assert.rejects(server.resolveServer(serverContext(), process.execPath), {
      message: /stable Zig/,
    });
  });
  it("returns null when either the server or SDK is absent", async (t) => {
    t.mock.method(resolver, "select", async () => null);
    assert.equal(await server.resolveServer(serverContext(), ""), null);
    t.mock.method(server, "resolveZig", async () => null);
    assert.equal(await server.resolveServer(serverContext(), process.execPath), null);
  });
  it("selects official archive names across native platforms", () => {
    for (const [platform, arch, name] of [
      ["win32", "x64", "x86_64-windows.zip"],
      ["win32", "arm64", "aarch64-windows.zip"],
      ["darwin", "x64", "x86_64-macos.tar.xz"],
      ["darwin", "arm64", "aarch64-macos.tar.xz"],
      ["linux", "x64", "x86_64-linux.tar.xz"],
      ["linux", "arm64", "aarch64-linux.tar.xz"],
    ])
      assert.equal(server.assetFor({ platform, arch }), `zls-${name}`);
    assert.equal(server.assetFor({ platform: "darwin", arch: "ia32" }), null);
  });
  it("selects the release matching the active SDK minor version", async (t) => {
    const resolveZigResult = process.execPath;
    t.mock.method(server, "resolveZig", async () => resolveZigResult);
    t.mock.method(server, "probeVersion", async () => "0.15.2");
    const result = { version: "0.15.0" };
    const lookup = mock.fn(async () => result);
    assert.equal(
      await server.latestServerVersion(
        serverApi({
          githubReleaseByTag: lookup,
          latestGithubRelease: async () => ({ version: "0.16.0" }),
        }),
      ),
      "0.15.0",
    );
    assert.ok(
      lookup.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["zigtools/zls", "0.15.0"]),
      ),
    );
  });
  it("fetches the current stable release when the SDK has not been installed", async (t) => {
    t.mock.method(server, "resolveZig", async () => null);
    const result = { version: "0.16.0" };
    const lookup = mock.fn(async () => result);
    assert.equal(
      await server.latestServerVersion(serverApi({ latestGithubRelease: lookup })),
      "0.16.0",
    );
    assert.ok(
      lookup.mock.calls.some((call) => isDeepStrictEqual(call.arguments, ["zigtools/zls"])),
    );
  });
  it("verifies the published digest before extracting the native binary", async () => {
    const target = { platform: process.platform, arch: process.arch },
      asset = server.assetFor(target),
      digest = `sha256:${"a".repeat(64)}`;
    const api = {
      githubReleaseByTag: async () => ({
        version: "0.16.0",
        assets: [{ name: asset, url: "https://example.com/archive", digest }],
      }),
      downloadFile: mock.fn(async (_url, directory) =>
        fs.writeFileSync(
          path.join(directory, process.platform === "win32" ? "zls.exe" : "zls"),
          "native",
        ),
      ),
      makeFileExecutable: async (file) => {
        if (process.platform !== "win32") fs.chmodSync(file, 0o755);
      },
      setServerInstallationStatus() {},
    };
    const installed = await server.installServer(
      installContext({
        storagePath: fixture.rootPath,
        version: "0.16.0",
        api,
      }),
    );
    assert.deepEqual(api.downloadFile.mock.calls.at(-1).arguments[2], {
      type: process.platform === "win32" ? "zip" : "xz-tar",
      digest,
    });
    assert.equal(installed.checksum, digest);
    assert.equal(installed.version, "0.16.0");
  });
  it("rejects missing assets or digests without downloading", async () => {
    const api = {
      githubReleaseByTag: async () => ({ version: "0.16.0", assets: [] }),
      downloadFile: mock.fn(),
      setServerInstallationStatus() {},
    };
    await assert.rejects(
      server.installServer(
        installContext({ storagePath: fixture.rootPath, version: "0.16.0", api }),
      ),
      { message: /does not publish/ },
    );
    api.githubReleaseByTag = async () => ({
      version: "0.16.0",
      assets: [
        {
          name: server.assetFor({ platform: process.platform, arch: process.arch }),
          url: "https://example.com/server",
        },
      ],
    });
    await assert.rejects(
      server.installServer(
        installContext({ storagePath: fixture.rootPath, version: "0.16.0", api }),
      ),
      { message: /SHA256/ },
    );
    assert.equal(api.downloadFile.mock.callCount(), 0);
  });
});
describe("ide-zls service edges and actual settings", () => {
  let main, adapter, edge, cleanup;
  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("ide-zls")).mainModule;
    cleanup = mock.fn();
    edge = main.consumeIde({
      registerAdapter(value) {
        adapter = value;
        return { dispose: cleanup };
      },
    });
  });
  afterEach(async () => {
    edge.dispose();
    for (const key of ["zigPath", "buildOnSave", "parameterHints"])
      lumine.config.unset(`ide-zls.${key}`);
    await lumine.packages.deactivatePackage("ide-zls");
  });
  it("registers Zig and returns the exact provider-edge disposable", () => {
    assert.deepEqual(adapter.grammarScopes, ["source.zig"]);
    assert.equal(adapter.languageId, "zig");
    edge.dispose();
    assert.notEqual(cleanup.mock.callCount(), 0);
    assert.equal(main.provideBackgroundTips().packageName, "ide-zls");
  });
  it("keeps separately supplied client edges independent", () => {
    const secondCleanup = mock.fn(),
      second = main.consumeIde({
        registerAdapter() {
          return { dispose: secondCleanup };
        },
      });
    edge.dispose();
    assert.equal(secondCleanup.mock.callCount(), 0);
    second.dispose();
    assert.notEqual(secondCleanup.mock.callCount(), 0);
  });
  it("preserves project build policy and server hint defaults", async (t) => {
    t.mock.method(require("../../lib/server"), "resolveZig", async () => null);
    assert.deepEqual(await adapter.getSettings(serverContext()), {});
    assert.equal(adapter.getWorkspaceConfiguration("other"), undefined);
  });
  it("sends only supported settings in the flat zls configuration namespace", async (t) => {
    const resolveZigResult = process.execPath;
    t.mock.method(require("../../lib/server"), "resolveZig", async () => resolveZigResult);
    lumine.config.set("ide-zls.buildOnSave", "disabled");
    lumine.config.set("ide-zls.parameterHints", "enabled");
    const expected = {
      zig_exe_path: process.execPath,
      enable_build_on_save: false,
      inlay_hints_show_parameter_name: true,
    };
    assert.deepEqual(
      await adapter.getWorkspaceConfiguration("zls", undefined, serverContext()),
      expected,
    );
    assert.deepEqual(await adapter.getInitializationOptions(serverContext()), expected);
  });
  it("keeps unsupported ZON features unavailable without breaking scope-only diagnostic contexts", () => {
    const zon = { getPath: () => "/project/data.zon" };
    for (const feature of [
      "hover",
      "autocomplete",
      "signature",
      "definition",
      "references",
      "rename",
      "symbols",
      "codeActions",
      "inlayHints",
    ])
      assert.equal(adapter.isFeatureAvailable(feature, zon), false);
    for (const feature of ["diagnostics", "format", "semanticTokens"])
      assert.equal(adapter.isFeatureAvailable(feature, zon), true);
    assert.equal(
      adapter.isFeatureAvailable("diagnostics", { getRootScopeDescriptor: () => ["source.zig"] }),
      true,
    );
  });
  it("reacquires a fresh main module after unloading the package generation", async () => {
    const packagePath = lumine.packages.getActivePackage("ide-zls").path;
    await lumine.packages.deactivatePackage("ide-zls");
    await lumine.packages.unloadPackage("ide-zls");
    await lumine.packages.loadPackage(packagePath);
    const current = (await lumine.packages.activatePackage("ide-zls")).mainModule;
    assert.notEqual(current, main);
    assert.equal(current.provideBackgroundTips().packageName, "ide-zls");
  });
  it("reports missing SDK or ZLS through the shared missing-server UI", async (t) => {
    t.mock.method(require("../../lib/server"), "resolveServer", async () => null);
    const missing = mock.fn();
    let registered;
    const registration = main.consumeIde({
      registerAdapter(value) {
        registered = value;
        return { dispose() {} };
      },
      reportMissingServer: missing,
    });
    try {
      assert.equal(await registered.resolveServer(serverContext({ rootPath: "/project" })), null);
      assert.equal(missing.mock.calls.at(-1).arguments[0], "ide-zls");
    } finally {
      registration.dispose();
    }
  });
});
