const path = require("node:path");
const { createServerResolver } = require(
  path.join(lumine.packages.resolvePackagePath("ide"), "lib", "server-resolver"),
);

exports.resolver = { ...createServerResolver() };
exports.createServerResolver = createServerResolver;
exports.serverContext = ({ managedServer = null, getManagedServer, ...overrides } = {}) => {
  let settled = false;
  let installed, failure;
  let failed = false;
  return {
    rootPath: __dirname,
    resolver: exports.resolver,
    ...overrides,
    getManagedServer() {
      if (!settled) {
        settled = true;
        try {
          installed = getManagedServer ? getManagedServer() : managedServer;
        } catch (error) {
          failed = true;
          failure = error;
        }
      }
      if (failed) throw failure;
      return installed;
    },
  };
};
exports.serverApi = (api = {}) => ({ resolver: createServerResolver(), ...api });
exports.installContext = (context) => ({ ...context, api: exports.serverApi(context.api) });

async function findOnPath(name) {
  const [discovered] = await exports.resolver.findExecutables(name);
  return discovered ?? null;
}

exports.findToolchain = async () => {
  const [serverPath, zigPath] = await Promise.all([
    process.env.ZLS_PATH || findOnPath("zls"),
    process.env.ZIG_PATH || findOnPath("zig"),
  ]);
  if (serverPath && zigPath) return { serverPath, zigPath };
  if (process.env.REQUIRE_ZLS)
    throw new Error("A native ZLS server and matching Zig SDK are required.");
  return null;
};
