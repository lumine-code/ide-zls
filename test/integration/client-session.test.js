const { describe, before, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Point } = require("lumine");
const { pathToFileURL } = require("node:url");
const { createProject, removeProject, position, uriKey } = require("../../spec/helpers/project");
const { findToolchain } = require("../../spec/helpers/server-resolver");
const until = async (check, label) => {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`${label} timed out`);
};
describe("ide-zls actual editor routing", () => {
  let fixture, editor, zonEditor, paths, service, published, subscription, toolchain;
  before(
    async () => {
      toolchain = await findToolchain();
    },
    { timeout: 60000 },
  );

  beforeEach(
    async () => {
      if (!toolchain) return;

      fixture = createProject();
      paths = lumine.project.getPaths();
      published = [];
      lumine.config.set("ide-zls.serverPath", toolchain.serverPath);
      lumine.config.set("ide-zls.zigPath", toolchain.zigPath);
      for (const name of ["language-zig", "ide", "ide-zls"])
        await lumine.packages.activatePackage(name);
      service = lumine.packages.getActivePackage("ide").mainModule.provideIde();
      subscription = service.onDidPublishDiagnostics((value) => published.push(value));
      lumine.project.setPaths([fixture.rootPath]);
      editor = await lumine.workspace.open(fixture.filePath);
      editor.setGrammar(lumine.grammars.grammarForScopeName("source.zig"));
    },
    { timeout: 60000 },
  );
  afterEach(
    async () => {
      if (!toolchain) return;
      subscription.dispose();
      editor?.destroy();
      zonEditor?.destroy();
      for (const name of ["ide-zls", "ide", "language-zig"])
        await lumine.packages.deactivatePackage(name);
      for (const key of [
        "serverPath",
        "zigPath",
        "features.format",
        "features.rename",
        "features.hover",
      ])
        lumine.config.unset(`ide-zls.${key}`);
      lumine.project.setPaths(paths);
      await lumine.fileWatchClient.settlePendingTeardown();
      await removeProject(fixture.rootPath);
      zonEditor = null;
    },
    { timeout: 60000 },
  );
  const point = (fragment, inside = 1) => {
    const p = position(fixture.text, fragment, inside);
    return new Point(p.line, p.character);
  };
  const ready = async () => {
    const session = await until(
      async () =>
        (await service.activeSessionsForEditor(editor)).find(
          ({ adapter }) => adapter.id === "ide-zls",
        ),
      "Zig session",
    );
    await until(
      () =>
        published.some(
          ({ uri, diagnostics }) =>
            uriKey(uri) === uriKey(fixture.uri) &&
            diagnostics.some(({ message }) => message.includes("unused local variable")),
        ),
      "Zig AST findings",
    );
    return session;
  };
  const main = () => lumine.packages.getActivePackage("ide").mainModule;
  it(
    "routes completion, hover, signature, references, rename, symbols, hints, tokens and formatting",
    { timeout: 60000 },
    async (t) => {
      if (!toolchain) return t.skip("Set ZLS_PATH and ZIG_PATH or install both tools on PATH.");
      await ready();
      const m = main();
      const suggestions = await m.provideAutocomplete().getSuggestions({
        editor,
        bufferPosition: point("add(3,4)", 2),
        prefix: "ad",
        activatedManually: true,
      });
      assert.equal(
        suggestions.some((item) => (item.displayText || item.text || item.snippet || "") === "add"),
        true,
      );
      assert.ok(
        JSON.stringify(await m.provideContextHelp().getHelp(editor, point("add(3,4)"))).includes(
          "Add two numbers.",
        ),
      );
      assert.ok(
        (
          await m.provideHoverSignature().getSignature(editor, point("add(3,4)", 6))
        ).signatures[0].label.includes("second: i32"),
      );
      assert.equal(
        (await m.provideFindReferences().findReferences(editor, point("add(3,4)"))).references
          .length,
        3,
      );
      const renamed = await m
        .provideRefactor()
        .rename(editor, point("add(3,4)"), "sum", { dryRun: true });
      const edits = [...renamed.edits].find(
        ([file]) => uriKey(pathToFileURL(file).href) === uriKey(fixture.uri),
      )?.[1];
      assert.equal(edits.length, 3);
      assert.equal(
        edits.every(({ newText }) => newText === "sum"),
        true,
      );
      const call = position(fixture.text, "add(3,4)");
      assert.equal(
        edits.some(({ oldRange }) =>
          Point.fromObject(oldRange.start || oldRange[0]).isEqual([call.line, call.character]),
        ),
        true,
      );
      const documentProvider = m.provideDocumentSymbolProvider();
      const source = documentProvider
        .getDocumentSymbolSources(editor)
        .find(({ id }) => id === "ide:ide-zls");
      assert.equal(source.state, "ready");
      const symbols = await documentProvider.getDocumentSymbols(editor, { sourceId: source.id });
      assert.equal(
        symbols.some(({ name }) => name === "Calculator"),
        true,
      );
      assert.equal(
        (
          await m.provideInlayHints().inlayHints(editor, [0, fixture.text.split("\n").length - 2])
        ).some(({ label }) => label === "first:"),
        true,
      );
      assert.ok((await m.provideSemanticTokens().semanticTokens(editor)).length > 0);
      const formatter = m.provideCodeFormatFile(),
        manager = m.manager,
        observedConnections = new Set();
      let formatRequests = 0,
        invalidations = 0,
        firstReply,
        firstFormatSession,
        finalFormatSession;
      const observe = (owner) => {
        const connection = owner.connection;
        if (
          owner.adapter.id !== "ide-zls" ||
          owner.state !== "running" ||
          !connection ||
          observedConnections.has(connection)
        )
          return;
        observedConnections.add(connection);
        const forward = connection.request.bind(connection);
        t.mock.method(connection, "request", async (...args) => {
          const result = await forward(...args);
          if (
            args[0] === "textDocument/formatting" &&
            uriKey(args[1].textDocument.uri) === uriKey(fixture.uri)
          ) {
            formatRequests++;
            finalFormatSession = owner;
            if (invalidations === 0) {
              firstReply = result;
              firstFormatSession = owner;
              invalidations++;
              // Hold a genuine server reply while its source becomes obsolete.
              // The provider must decline those edits rather than apply stale ranges.
              editor.setText(editor.getText() + "\n");
            }
          }
          return result;
        });
      };
      // The provider reacquires its route for each call. Track actual running
      // connections, including a replacement published between provider awaits.
      const observation = manager.onDidChangeSession(({ session, state }) => {
        if (state === "running") observe(session);
      });
      try {
        for (const owner of manager.allSessions()) observe(owner);
        const stale = await until(async () => {
          const result = await formatter.formatEntireFile(editor);
          return invalidations ? { result } : null;
        }, "real Zig formatting request");
        assert.equal(Array.isArray(firstReply), true);
        assert.ok(firstReply?.length > 0);
        assert.equal(stale.result, null);
        // Exercise the same physical replacement used by file-watch recovery.
        // The next formatter call must obtain real edits through the new route.
        await manager.restart(firstFormatSession);
        const formatEdits = await until(
          () => formatter.formatEntireFile(editor),
          "current Zig formatting edits",
        );
        assert.equal(Array.isArray(formatEdits), true);
        assert.ok(formatEdits.length > 0);
        assert.ok(formatRequests >= 2);
        assert.equal(invalidations, 1);
        assert.equal(editor.getText(), fixture.text + "\n");
        assert.equal(firstFormatSession.state, "stopped");
        assert.notEqual(finalFormatSession, firstFormatSession);
        assert.equal(finalFormatSession.adapter, firstFormatSession.adapter);
        assert.equal(manager.adapters.get("ide-zls"), finalFormatSession.adapter);
        assert.equal(finalFormatSession.state, "running");
        assert.ok((await service.activeSessionsForEditor(editor)).includes(finalFormatSession));
      } finally {
        observation.dispose();
      }
    },
  );
  it(
    "applies an actual AST quickfix and honours switches without stopping the server",
    { timeout: 60000 },
    async (t) => {
      if (!toolchain) return t.skip("Set ZLS_PATH and ZIG_PATH or install both tools on PATH.");
      const session = await ready(),
        m = main(),
        issue = published
          .find(
            ({ uri, diagnostics }) =>
              uriKey(uri) === uriKey(fixture.uri) &&
              diagnostics.some(({ message }) => message.includes("unused local variable")),
          )
          .diagnostics.find(({ message }) => message.includes("unused local variable"));
      const actions = await m.provideIntentionsList().getIntentions({
          textEditor: editor,
          bufferPosition: new Point(issue.range.start.line, issue.range.start.character + 1),
        }),
        discard = actions.find(({ title }) => title === "discard value");
      assert.ok(discard);
      await discard.selected();
      assert.ok(editor.getText().includes("_ = unused;"));
      lumine.config.set("ide-zls.features.format", false);
      assert.equal(await m.provideCodeFormatFile().formatEntireFile(editor), null);
      lumine.config.set("ide-zls.features.rename", false);
      assert.equal(await m.provideRefactor().rename(editor, point("add(3,4)"), "sum"), null);
      lumine.config.set("ide-zls.features.hover", false);
      assert.equal(await m.provideContextHelp().getHelp(editor, point("add(3,4)")), null);
      assert.equal(session.state, "running");
    },
  );
  it(
    "formats ZON through the real provider while refusing features the server cannot supply there",
    { timeout: 60000 },
    async (t) => {
      if (!toolchain) return t.skip("Set ZLS_PATH and ZIG_PATH or install both tools on PATH.");
      const session = await ready();
      zonEditor = await lumine.workspace.open(fixture.zonPath);
      zonEditor.setGrammar(lumine.grammars.grammarForScopeName("source.zig"));
      assert.ok((await main().provideCodeFormatFile().formatEntireFile(zonEditor)).length > 0);
      assert.ok((await main().provideSemanticTokens().semanticTokens(zonEditor)).length > 0);
      for (const [method, feature] of [
        ["textDocument/hover", "hover"],
        ["textDocument/completion", "autocomplete"],
        ["textDocument/rename", "rename"],
        ["textDocument/documentSymbol", "symbols"],
      ])
        assert.equal(await service.activeSessionForFeature(zonEditor, method, feature), null);
      assert.equal(service.featureEnabled(session.adapter, "format", zonEditor), true);
    },
  );
  it(
    "clears stale AST findings and serves a new package generation after unload",
    { timeout: 60000 },
    async (t) => {
      if (!toolchain) return t.skip("Set ZLS_PATH and ZIG_PATH or install both tools on PATH.");
      const previous = await ready(),
        before = published.length;
      editor.setText(fixture.text.replace("var unused:i32=3;", ""));
      await until(
        () =>
          published
            .slice(before)
            .some(
              ({ uri, diagnostics }) =>
                uriKey(uri) === uriKey(fixture.uri) && diagnostics.length === 0,
            ),
        "cleared Zig findings",
      );
      const pkg = lumine.packages.getActivePackage("ide-zls"),
        old = pkg.mainModule,
        packagePath = pkg.path;
      await lumine.packages.deactivatePackage("ide-zls");
      await until(() => previous.state === "stopped", "Zig teardown");
      assert.deepEqual(service.adaptersForEditor(editor), []);
      await lumine.packages.unloadPackage("ide-zls");
      await lumine.packages.loadPackage(packagePath);
      assert.notEqual((await lumine.packages.activatePackage("ide-zls")).mainModule, old);
      const renewed = await until(
        async () =>
          (await service.activeSessionsForEditor(editor)).find(
            ({ adapter }) => adapter.id === "ide-zls",
          ),
        "fresh Zig session",
      );
      assert.notEqual(renewed, previous);
      const hover = await renewed.request("textDocument/hover", {
        textDocument: { uri: fixture.uri },
        position: position(fixture.text, "add(3,4)", 1),
      });
      assert.ok(JSON.stringify(hover).includes("add"));
    },
  );
});
