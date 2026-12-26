const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { TextBuffer } = require("lumine");
const { statementAt } = require("../../lib/sql-statement");
const { statementAtSource } = require("../../lib/sql-source");

describe("Snapshot SQL statement selection", () => {
  it("matches the existing lexer across comments, quoting and every cursor boundary", async () => {
    const inputs = [
      "",
      " \r\n",
      "SELECT 1;\nSELECT 2;  ",
      "-- before;\nSELECT 'a;''b'; /* ; */ SELECT \"a;\"\"b\";",
      "SELECT `a;``b`, [a;]]b]; SELECT 4",
      "SELECT '\n;'; -- after",
      ";;; ",
    ];
    for (const text of inputs) {
      const source = TextBuffer.createTextSnapshot(text);
      for (let index = 0; index <= text.length; index++)
        assert.equal(await statementAtSource(source, index), statementAt(text, index));
    }
  });

  it("finds a bounded query after a large prefix without reading the complete source", async (t) => {
    const text = "SELECT 1;\n".repeat(10000) + "SELECT 42;";
    const source = TextBuffer.createTextSnapshot(text);
    const slice = t.mock.method(Object.getPrototypeOf(source), "slice");
    assert.equal(await statementAtSource(source, text.length), "SELECT 42;");
    assert.equal(slice.mock.callCount(), 1);
    assert.equal(slice.mock.calls.at(-1).arguments[1] - slice.mock.calls.at(-1).arguments[0], 10);
  });

  it("rejects an oversized selected statement without materializing it", async () => {
    const source = TextBuffer.createTextSnapshot("SELECT '" + "x".repeat(1048576) + "';");
    await assert.rejects(
      statementAtSource(source, source.length),
      (error) => error instanceof Error && /1 Mi UTF-16/.test(error.message),
    );
  });

  it("cancels while crossing escaped quote pairs that skip aligned checkpoints", async () => {
    const source = TextBuffer.createTextSnapshot("'" + "''".repeat(100000) + "';");
    const controller = new AbortController();
    const pending = statementAtSource(source, source.length, { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
  });
});
