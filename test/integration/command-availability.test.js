const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
describe("SQLite cancellation availability", () => {
  it("reads only the existing component and follows query/count activity", async (t) => {
    const main = (await lumine.packages.activatePackage("sqlite-view")).mainModule;
    const SQLiteView = require("../../lib/sqlite-view");
    const view = Object.create(SQLiteView.prototype);
    const root = document.createElement("div");
    root.className = "sqlite-view";
    root.sqliteViewModel = view;
    const available = () => lumine.commands.canDispatch(root, "sqlite-view:cancel-query");
    view.ensureComponent = t.mock.fn();
    assert.equal(available(), false);
    view.component = { queryPreparation: {} };
    assert.equal(available(), true);
    view.component = { queryRunning: true };
    assert.equal(available(), true);
    view.component = { counting: true };
    assert.equal(available(), true);
    view.component = { counting: false, queryRunning: false };
    assert.equal(available(), false);
    assert.equal(view.ensureComponent.mock.callCount(), 0);
    main.deactivate();
  });
});
