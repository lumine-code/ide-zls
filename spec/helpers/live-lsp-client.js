const { serverContext } = require("./server-resolver");
const path = require("path");
const { pathToFileURL } = require("url");

const { LspTestClient } = require(
  path.join(lumine.packages.resolvePackagePath("ide"), "spec", "helpers", "live-lsp-client"),
);

class LiveLspClient extends LspTestClient {
  constructor(adapter, rootPath) {
    super(adapter, rootPath, { exitTimeout: 2500 });
    this.registrations = [];
    this.serverRequests = [];
    this.documentVersions = new Map();
    this.sentRequests = [];
  }

  configurationContext() {
    return super.configurationContext(serverContext().resolver);
  }

  async start(managedServer) {
    const launch = await this.adapter.resolveServer(
      serverContext({ rootPath: this.rootPath, managedServer }),
    );
    this.connect(launch);

    this.connection.onRequest("workspace/applyEdit", () => ({ applied: true }));
    this.connection.onRequest("workspace/workspaceFolders", () => this.workspaceFolders);
    this.connection.onRequest("client/registerCapability", ({ registrations }) => {
      this.registrations.push(...registrations);
      return null;
    });
    this.connection.onRequest("window/showDocument", (params) => {
      this.serverRequests.push({ method: "window/showDocument", params });
      return { success: true };
    });
    this.connection.onRequest("window/workDoneProgress/create", () => null);

    this.connection.listen();

    const rootUri = pathToFileURL(this.rootPath).href;
    this.workspaceFolders = [{ uri: rootUri, name: path.basename(this.rootPath) }];
    const result = await this.request("initialize", {
      processId: process.pid,
      clientInfo: { name: "Lumine adapter integration specs", version: "1.0.0" },
      rootUri,
      initializationOptions: await this.adapter.getInitializationOptions?.({
        ...serverContext({ rootPath: this.rootPath }),
        rootUri,
      }),
      workspaceFolders: this.workspaceFolders,
      capabilities: {
        workspace: { applyEdit: true, configuration: true, workspaceFolders: true },
        textDocument: {
          signatureHelp: {
            signatureInformation: { parameterInformation: { labelOffsetSupport: true } },
          },
          synchronization: { dynamicRegistration: false, didSave: true },
          publishDiagnostics: { relatedInformation: true, tagSupport: { valueSet: [1, 2] } },
          completion: {
            dynamicRegistration: true,
            completionItem: {
              snippetSupport: true,
              documentationFormat: ["markdown", "plaintext"],
            },
          },
          hover: { dynamicRegistration: true, contentFormat: ["markdown", "plaintext"] },
          definition: { dynamicRegistration: true, linkSupport: true },
          references: { dynamicRegistration: true },
          documentSymbol: { dynamicRegistration: true, hierarchicalDocumentSymbolSupport: true },
          formatting: { dynamicRegistration: true },
          rename: { dynamicRegistration: true, prepareSupport: true },
          inlayHint: { dynamicRegistration: true },
          codeAction: {
            codeActionLiteralSupport: {
              codeActionKind: { valueSet: ["quickfix", "refactor", "source"] },
            },
            resolveSupport: { properties: ["edit"] },
          },
          semanticTokens: {
            requests: { full: true, range: true },
            tokenTypes: [
              "namespace",
              "type",
              "class",
              "struct",
              "function",
              "method",
              "parameter",
              "variable",
              "property",
              "enumMember",
              "macro",
              "keyword",
              "comment",
              "string",
              "number",
              "operator",
            ],
            tokenModifiers: [
              "declaration",
              "definition",
              "readonly",
              "static",
              "deprecated",
              "abstract",
              "async",
              "modification",
              "documentation",
              "defaultLibrary",
            ],
            formats: ["relative"],
            overlappingTokenSupport: false,
            multilineTokenSupport: false,
          },
          callHierarchy: { dynamicRegistration: false },
          typeHierarchy: { dynamicRegistration: true },
          foldingRange: { lineFoldingOnly: true },
          selectionRange: { dynamicRegistration: false },
          documentLink: { dynamicRegistration: false },
          diagnostic: { dynamicRegistration: false, relatedDocumentSupport: true },
        },
        window: { workDoneProgress: true, showDocument: { support: true } },
        general: { positionEncodings: ["utf-16"] },
      },
    });
    this.capabilities = result.capabilities;
    this.serverInfo = result.serverInfo;
    this.connection.sendNotification("initialized", {});
    this.connection.sendNotification("workspace/didChangeConfiguration", {
      settings: (await this.adapter.getSettings?.(this.configurationContext())) || {},
    });
    return result;
  }

  async request(method, params, timeout) {
    const options = typeof timeout === "object" ? timeout : {};
    timeout = typeof timeout === "number" ? timeout : undefined;
    if (method === "textDocument/rename" && this.adapter.resolveRenameTarget) {
      const target = await this.adapter.resolveRenameTarget(
        { uri: params.textDocument.uri, position: params.position },
        { session: this, signal: options.signal },
      );
      if (target === null) return null;
      if (target)
        params = { ...params, textDocument: { uri: target.uri }, position: target.position };
    }
    this.sentRequests.push({ method, params });
    return super.request(method, params, timeout);
  }

  open(uri, languageId, text) {
    this.documentVersions.set(uri, 1);
    this.connection.sendNotification("textDocument/didOpen", {
      textDocument: { uri, languageId, version: 1, text },
    });
  }
  canExecuteCommand(command) {
    return (this.capabilities.executeCommandProvider?.commands || []).includes(command);
  }

  change(uri, text, version) {
    version ??= (this.documentVersions.get(uri) || 1) + 1;
    this.documentVersions.set(uri, version);
    this.connection.sendNotification("textDocument/didChange", {
      textDocument: { uri, version },
      contentChanges: [{ text }],
    });
  }
}

exports.LiveLspClient = LiveLspClient;
exports.fileUri = (filePath) => pathToFileURL(filePath).href;
