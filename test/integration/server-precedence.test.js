const { describe, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { serverContext } = require("../../spec/helpers/server-resolver");

describe("ide-zls managed source precedence", () => {
  it("uses an explicit server without reading a damaged managed installation", async (t) => {
    const server = require("../../lib/server");
    const resolveZigResult = process.execPath;
    t.mock.method(server, "resolveZig", async () => resolveZigResult);
    t.mock.method(server, "probeVersion", async () => "0.16.0");
    const getManagedServer = mock.fn(() => {
      throw new Error("Damaged installation");
    });
    const launch = await server.resolveServer(
      serverContext({ getManagedServer }),
      process.execPath,
    );
    assert.equal(launch.command, process.execPath);
    assert.equal(getManagedServer.mock.callCount(), 0);
  });

  it("reports a damaged managed installation before falling back to discovery", async () => {
    const server = require("../../lib/server");
    const getManagedServer = mock.fn(() => {
      throw new Error("Damaged installation");
    });
    await assert.rejects(server.resolveServer(serverContext({ getManagedServer })), {
      message: "Damaged installation",
    });
    assert.equal(getManagedServer.mock.callCount(), 1);
  });
});
