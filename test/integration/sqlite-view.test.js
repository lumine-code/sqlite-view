const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
describe("SQLite View", () => {
  it("activates successfully", async () => {
    const pack = await lumine.packages.activatePackage("sqlite-view");
    assert.notEqual(pack.mainModule, undefined);
  });
});
