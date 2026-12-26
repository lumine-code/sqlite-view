const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
describe("SQLite query editor", () => {
  let component;
  let languageSqlWasActive;
  let QueryEditor;

  beforeEach(async () => {
    languageSqlWasActive = lumine.packages.isPackageActive("language-sql");
    await lumine.packages.activatePackage("language-sql");
    await lumine.packages.activatePackage("sqlite-view");
    QueryEditor = require("../../lib/query-editor");
  });

  afterEach(async () => {
    await component?.destroy();
    component = null;
    await lumine.packages.deactivatePackage("sqlite-view");
    if (!languageSqlWasActive) await lumine.packages.deactivatePackage("language-sql");
  });

  it("applies the SQL grammar when it loads after a restored editor", (t) => {
    let grammarAvailable = false;
    let grammarAdded;
    const dispose = t.mock.fn();
    t.mock.method(lumine.grammars, "onDidAddGrammar", (callback) => {
      grammarAdded = callback;
      return { dispose };
    });
    const realAssign = lumine.grammars.assignLanguageMode.bind(lumine.grammars);
    const assign = t.mock.method(
      lumine.grammars,
      "assignLanguageMode",
      (buffer, scopeName) => grammarAvailable && realAssign(buffer, scopeName),
    );

    component = new QueryEditor({
      text: "SELECT 1",
      statementAt: (text) => text,
      onDidChange() {},
    });

    assert.equal(typeof grammarAdded, "function");
    assert.deepEqual(
      assign.mock.calls.map((call) => call.arguments),
      [[component.editor.getBuffer(), "source.sql"]],
    );
    grammarAdded({ scopeName: "source.js" });
    assert.equal(assign.mock.callCount(), 1);

    grammarAvailable = true;
    grammarAdded({ scopeName: "source.sql" });

    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        assign.mock.calls,
        [component.editor.getBuffer(), "source.sql"],
      ),
    );
    assert.equal(component.editor.getGrammar().scopeName, "source.sql");
    assert.equal(component.editor.getText(), "SELECT 1");
    assert.equal(dispose.mock.callCount(), 1);
    assert.equal(component.grammarDisposable, null);
  });

  it("disposes an unresolved grammar listener when the editor is destroyed", async (t) => {
    let grammarAdded;
    const dispose = t.mock.fn();
    const assign = t.mock.method(lumine.grammars, "assignLanguageMode", () => false);
    t.mock.method(lumine.grammars, "onDidAddGrammar", (callback) => {
      grammarAdded = callback;
      return { dispose };
    });
    component = new QueryEditor({
      text: "SELECT 1",
      statementAt: (text) => text,
      onDidChange() {},
    });
    assign.mock.resetCalls();

    await component.destroy();
    assert.equal(dispose.mock.callCount(), 1);
    grammarAdded({ scopeName: "source.sql" });
    assert.equal(assign.mock.callCount(), 0);
  });

  it("skips an empty range and keeps the cursor fallback for whitespace", (t) => {
    const statementAt = t.mock.fn(() => "SELECT 1;");
    const text = "SELECT 1;   SELECT 2;";
    component = new QueryEditor({ text, statementAt });
    const { editor } = component;
    editor.setCursorBufferPosition([0, 5]);
    const read = t.mock.method(editor.getBuffer(), "getTextInRange");
    assert.equal(component.getStatementSource(), "SELECT 1;");
    assert.ok(statementAt.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [text, 5])));
    assert.equal(read.mock.callCount(), 0);
    editor.setSelectedBufferRange(
      [
        [0, 9],
        [0, 12],
      ],
      { reversed: true },
    );
    assert.equal(component.getStatementSource(), "SELECT 1;");
    assert.ok(statementAt.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [text, 9])));
    editor.setSelectedBufferRange([
      [0, 9],
      [0, text.length],
    ]);
    assert.equal(component.getStatementSource(), "   SELECT 2;");
  });

  it("rejects a selection over the query limit before extracting it", (t) => {
    component = new QueryEditor({ text: "x".repeat(1024 * 1024) + "\n" });
    component.editor.selectAll();
    const read = t.mock.method(component.editor.getBuffer(), "getTextInRange");
    assert.throws(
      () => component.getStatementSource(),
      (error) => error instanceof Error && /1 Mi UTF-16/.test(error.message),
    );
    assert.equal(read.mock.callCount(), 0);
  });

  it("does not rebuild a query for unrelated grid refreshes or lose a draft echoed by its owner", async (t) => {
    const { TextBuffer } = require("lumine");
    const original = "SELECT 1;".repeat(4096);
    const changed = t.mock.fn();
    component = new QueryEditor({ text: original, onDidChange: changed });
    const snapshot = t.mock.method(TextBuffer, "createTextSnapshot");
    for (let i = 0; i < 32; i++) await component.update({ text: original, onDidChange: changed });
    assert.equal(snapshot.mock.callCount(), 0);
    component.editor.insertText("-- draft\n");
    const draft = changed.mock.calls.at(-1).arguments[0];
    assert.equal(typeof draft.chunks, "function");
    snapshot.mock.resetCalls();
    await component.update({ text: draft, onDidChange: changed });
    assert.equal(snapshot.mock.callCount(), 0);
    assert.ok(component.editor.getText().includes("-- draft"));
    await component.update({ text: original, onDidChange: changed });
    assert.equal(component.editor.getText(), original);
  });

  it("keeps a huge query snapshot editable while executing a small selection", async (t) => {
    const { TextBuffer } = require("lumine");
    let source = TextBuffer.createTextSnapshot("x".repeat(32768));
    while (source.canMaterialize()) source = source.replace(source.length, source.length, source);
    source = source.replace(0, 0, "SELECT 42;\n");
    const changed = t.mock.fn();
    component = new QueryEditor({
      text: source,
      statementAt: (text) => text,
      onDidChange: changed,
    });
    const originalGetText = component.editor.getText;
    const read = t.mock.method(component.editor, "getText", () => {
      throw new Error("Whole query read");
    });
    try {
      await component.update({ text: source, statementAt: (text) => text, onDidChange: changed });
      component.editor.setSelectedBufferRange([
        [0, 0],
        [0, 10],
      ]);
      assert.equal(component.getStatementSource(), "SELECT 42;");
      component.editor.setCursorBufferPosition([0, 10]);
      component.editor.insertText(" ");
      assert.equal(changed.mock.calls.at(-1).arguments[0].length, source.length + 1);
      assert.equal(typeof changed.mock.calls.at(-1).arguments[0].chunks, "function");
    } finally {
      read.mock.mockImplementation(originalGetText);
    }
  });
});
