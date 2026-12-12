const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("SQLite file state", () => {
  let directory, filePath, view;

  beforeEach(() => {
    const SQLiteView = require("../lib/sqlite-view");
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-state-spec-")));
    filePath = path.join(directory, "database.sqlite");
    fs.writeFileSync(filePath, "SQLite format 3\0");
    view = new SQLiteView(filePath);
  });

  afterEach(async () => {
    const observation = view.file;
    view.destroy();
    await observation.closed;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("keeps the previous watcher and URI if the new observation cannot start", () => {
    const original = view.file;
    const changed = jasmine.createSpy("path changed");
    view.onDidChangePath(changed);
    spyOn(lumine.fileWatchClient, "watchFile").and.throwError("watch unavailable");
    expect(() => view.setPath(filePath + ".moved")).toThrowError("watch unavailable");
    expect(view.getPath()).toBe(filePath);
    expect(view.getURI()).toBe(filePath);
    expect(view.file).toBe(original);
    expect(view.fileSubscriptions.disposed).toBe(false);
    expect(changed).not.toHaveBeenCalled();
  });

  it("retires its watcher even when closed by a path listener during a move", async () => {
    const original = view.file;
    const target = filePath + ".moved";
    view.onDidChangePath(() => view.destroy());
    view.setPath(target);
    const replacement = view.file;
    expect(replacement).not.toBe(original);
    view.setPath(filePath);
    expect(view.file).toBe(replacement);
    expect(view.getURI()).toBe(target);
    expect(view.fileSubscriptions.disposed).toBe(true);
    await Promise.all([original.closed, replacement.closed]);
  });

  it("reports removed and returns to unmodified when the file is available", () => {
    const states = [];
    view.onDidChangeFileState((state) => states.push(state));
    expect(view.getFileState()).toBe("unmodified");

    fs.unlinkSync(filePath);
    view.reconcileFile();
    expect(view.getFileState()).toBe("removed");

    fs.writeFileSync(filePath, "SQLite format 3\0");
    view.reconcileFile();
    expect(view.getFileState()).toBe("unmodified");
    expect(states).toEqual(["removed", "unmodified"]);
  });
});
