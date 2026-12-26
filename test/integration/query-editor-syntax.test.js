const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("SQL query input syntax updates", () => {
  let view;
  afterEach(() => view?.destroy());
  it("reports source edits without reporting grammar paint as query input", async (t) => {
    await lumine.packages.activatePackage("language-sql");
    const QueryEditor = require("../../lib/query-editor");
    const changed = t.mock.fn();
    view = new QueryEditor({ text: "SELECT 1;", onDidChange: changed });
    await view.editor.whenGrammarSettled();
    const buffer = view.editor.getBuffer();
    await buffer.getLanguageMode().refresh?.();
    buffer.getLanguageMode().emitter.emit("did-change-highlighting", buffer.getRange());
    assert.equal(changed.mock.callCount(), 0);
    view.editor.insertText(" ");
    const snapshot = buffer.getTextSnapshot();
    assert.deepEqual(
      changed.mock.calls.map((call) => call.arguments),
      [[snapshot]],
    );
    assert.equal(changed.mock.calls.at(0).arguments[0], snapshot);
    assert.equal(snapshot.toString(), view.editor.getText());
    buffer.getLanguageMode().emitter.emit("did-change-highlighting", buffer.getRange());
    assert.equal(changed.mock.callCount(), 1);
  });
});
