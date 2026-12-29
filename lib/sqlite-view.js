const fs = require("node:fs");
const path = require("node:path");
const { CompositeDisposable, Disposable, Emitter, watchFile } = require("lumine");

class SQLiteView {
  // Copies can own a watcher before the destination pane attaches them.
  static #views = new Set();
  static #paneObservers;

  static destroyAll() {
    for (const view of [...SQLiteView.#views]) view.destroy();
  }

  constructor(filePath, state = {}) {
    this.filePath = path.resolve(filePath);
    this.state = state.viewState || state;
    this.copyState = state.copyState;
    this.fileState = fs.existsSync(this.filePath) ? "unmodified" : "removed";
    this.destroyed = false;
    this.emitter = new Emitter();
    this.subscriptions = new CompositeDisposable();
    this.fileSubscriptions = new CompositeDisposable();
    this.fileOperationDepth = 0;
    this.subscriptions.add(
      lumine.workspace.registerFileDocument({
        owner: this,
        getPath: () => this.filePath,
        setPath: (nextPath) => this.setPath(nextPath),
        beginFileOperation: () => {
          this.fileOperationDepth++;
        },
        endFileOperation: () => {
          this.fileOperationDepth--;
          this.reconcileFile();
        },
      }),
    );
    this._element = document.createElement("div");
    this._element.className = "sqlite-view";
    // Keep the schema and grid layout across tab changes. A retained pane
    // needs a neutral root, with focus owned by the active control inside.
    this._element.setAttribute("data-retain-pane-layout", "");
    this._element.focus = () => this.focus();
    this._element.sqliteViewModel = this;
    this._element.addEventListener("focusin", this.rememberFocus);
    this.subscriptions.add(
      new Disposable(() => {
        this._element.removeEventListener("focusin", this.rememberFocus);
      }),
    );
    this.armFileWatcher();
    if (!fs.existsSync(this.filePath)) this.handleDelete();
    SQLiteView.#views.add(this);
  }

  get element() {
    this.ensureComponent();
    return this._element;
  }

  ensureComponent() {
    if (this.component || this.destroyed) return this.component;
    const etch = require("@lumine-code/etch");
    etch.setScheduler(lumine.views);
    const SQLiteViewComponent = require("./view");
    this.component = new SQLiteViewComponent({
      model: this,
      state: this.state,
      copyState: this.copyState,
    });
    this.state = null;
    this.copyState = null;
    this._element.appendChild(this.component.element);
    SQLiteView.#paneObservers ??= observePaneSelection(SQLiteView.#views);
    if (this.fileMissing) this.component.handleFileDeleted();
    return this.component;
  }

  armFileWatcher(filePath = this.filePath) {
    const file = watchFile(filePath);
    this.fileSubscriptions.dispose();
    this.fileSubscriptions = new CompositeDisposable();
    this.file = file;
    const reconcile = () => {
      if (this.file === file) this.reconcileFile();
    };
    this.fileSubscriptions.add(
      file,
      file.onDidChange(reconcile),
      file.onDidInvalidate(reconcile),
      file.onDidError((error) => console.error("Unable to watch database", error)),
    );
    file.ready.then(reconcile, () => {});
  }

  setPath(nextPath) {
    if (this.destroyed || nextPath === this.filePath) return;
    this.armFileWatcher(nextPath);
    this.filePath = nextPath;
    this.emitter.emit("did-change-path", nextPath);
    if (this.destroyed || this.filePath !== nextPath) return;
    this.component?.handleFileRenamed(nextPath);
    this.emitter.emit("did-change-title");
  }

  onDidChangePath(callback) {
    return this.emitter.on("did-change-path", callback);
  }

  reconcileFile() {
    if (this.destroyed || this.fileOperationDepth) return;
    if (!fs.existsSync(this.filePath)) return this.handleDelete();
    const wasMissing = this.fileMissing;
    this.fileMissing = false;
    this.setFileState("unmodified");
    if (wasMissing) this.component?.handleFileAvailable();
    else this.component?.handleExternalChange();
  }

  handleDelete() {
    this.fileMissing = true;
    this.setFileState("removed");
    if (this.destroyed) return;
    this.component?.handleFileDeleted();
  }

  rememberFocus = (event) => {
    if (event.target !== this._element && this._element.contains(event.target)) {
      this.lastFocused = event.target;
    }
  };

  focus() {
    if (this.destroyed || this._element.hasAttribute("data-pane-layout-inactive")) return;
    const target =
      (this.lastFocused?.isConnected &&
        this._element.contains(this.lastFocused) &&
        !this.lastFocused.disabled &&
        this.lastFocused.offsetParent !== null &&
        this.lastFocused) ||
      this.ensureComponent()?.getDefaultFocusTarget();
    target?.focus({ preventScroll: true });
  }

  executeQuery() {
    this.ensureComponent()?.executeQuery();
  }

  cancelQuery() {
    this.component?.cancelQuery();
  }

  refresh() {
    this.ensureComponent()?.refresh();
  }

  focusSchema() {
    this.ensureComponent()?.focusSchema();
  }

  focusQuery() {
    this.ensureComponent()?.focusQuery();
  }

  focusGrid() {
    this.ensureComponent()?.focusGrid();
  }

  getPath() {
    return this.filePath;
  }

  getURI() {
    return this.getPath();
  }

  getTitle() {
    return path.basename(this.getPath());
  }

  getMetadata({ signal } = {}) {
    signal?.throwIfAborted();
    if (this.destroyed) return [];
    const info = this.component?.catalog?.info;
    const rows = [{ id: "read-only", label: "Read only", value: true }];
    for (const [id, label, value] of [
      ["sqlite-version", "SQLite version", info?.sqliteVersion],
      ["encoding", "Encoding", info?.encoding],
      ["application-id", "Application ID", info?.applicationId],
      ["user-version", "User version", info?.userVersion],
    ]) {
      if (typeof value === "string") rows.push({ id, label, value });
    }
    return [{ id: "sqlite", title: "SQLite database", rows }];
  }

  onDidChangeMetadata(callback) {
    return this.emitter.on("did-change-metadata", () => callback());
  }

  getIconName() {
    return "database";
  }

  getDefaultLocation() {
    return "center";
  }

  getAllowedLocations() {
    return ["center"];
  }

  isEqual(other) {
    return other instanceof SQLiteView && other.getURI() === this.getURI();
  }

  copy({ signal } = {}) {
    signal?.throwIfAborted();
    if (this.destroyed) throw new Error("Cannot copy a destroyed database view");
    const state = this.serialize();
    const source = state.viewState?.queryTextSnapshot;
    const copied = structuredClone({
      ...state,
      ...(source ? { viewState: { ...state.viewState, queryTextSnapshot: undefined } } : {}),
      copyState:
        this.component?.pendingCopyState ||
        this.component?.capturePaneViewState() ||
        this.copyState,
    });
    if (source) copied.viewState.queryTextSnapshot = source;
    return new SQLiteView(this.getPath(), copied);
  }

  serialize() {
    return {
      deserializer: "SQLiteView",
      path: this.getPath(),
      viewState: this.component?.getSerializableState() || this.state || {},
    };
  }

  onDidChangeTitle(callback) {
    return this.emitter.on("did-change-title", callback);
  }

  getFileState() {
    return this.fileState;
  }

  onDidChangeFileState(callback) {
    return this.emitter.on("did-change-file-state", callback);
  }

  setFileState(fileState) {
    if (fileState === this.fileState) return;
    this.fileState = fileState;
    this.emitter.emit("did-change-file-state", fileState);
  }

  onDidDestroy(callback) {
    return this.emitter.on("did-destroy", callback);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    SQLiteView.#views.delete(this);
    if (!SQLiteView.#views.size) {
      SQLiteView.#paneObservers?.dispose();
      SQLiteView.#paneObservers = null;
    }
    this.component?.destroy();
    this.component = null;
    this.fileSubscriptions.dispose();
    this.subscriptions.dispose();
    this._element.remove();
    this.emitter.emit("did-destroy");
    this.emitter.dispose();
  }
}

// A selected tab stays visible when another split takes focus. Listen once
// per pane while a database is open, including panes in detached windows.
function observePaneSelection(views) {
  const subscriptions = new CompositeDisposable();
  const observed = new WeakSet();
  let focused;
  subscriptions.add(
    lumine.workspace.observeActivePaneItem((item) => {
      // Leaving a visible split still retires queued focus and gestures.
      const previous = focused;
      focused = views.has(item) ? item : null;
      if (previous !== focused && previous?.component?.isSelectedInPane())
        previous.component.retireInteractions();
    }),
    lumine.workspace.getCenter().observePanes((pane) => {
      if (observed.has(pane)) return;
      observed.add(pane);
      let selected;
      const update = () => {
        const active = pane.getActiveItem();
        const previous = selected;
        selected = views.has(active) ? active : null;
        if (previous === selected) return;
        previous?.component?.handleActiveItem(null);
        if (selected === active) selected?.component?.handleActiveItem(active);
      };
      const lease = new CompositeDisposable(
        pane.onDidChangeActiveItem(update),
        pane.onDidDestroy(() => {
          subscriptions.remove(lease);
          lease.dispose();
        }),
      );
      subscriptions.add(lease);
      update();
    }),
  );
  return subscriptions;
}

module.exports = SQLiteView;
