const fs = require("node:fs");
const path = require("node:path");
const { CompositeDisposable } = require("lumine");
const SQLiteView = require("./sqlite-view");

const DEFAULT_EXTENSIONS = Object.freeze([".sqlite", ".sqlite3", ".db", ".db3"]);
const ADDITIONAL_EXTENSIONS_CONFIG = "sqlite-view.additionalExtensions";
const MAGIC = Buffer.from("SQLite format 3\0", "binary");
let subscriptions = null;
let viewRuntimePromise = null;

function activate() {
  subscriptions = new CompositeDisposable(
    lumine.workspace.addPathOpener({
      id: "sqlite-view",
      label: "SQLite View",
      canOpen: (uri) => isSupportedPath(uri) && hasSQLiteHeader(uri),
      open: (uri, options) => module.exports.openDatabaseView(uri, options),
      handlesItem: (item) => item instanceof SQLiteView,
    }),
    lumine.commands.add(".sqlite-view", {
      "sqlite-view:execute-query": {
        description: "Run the selected SQL or the statement under the cursor.",
        didDispatch: (event) => dispatchToView(event, "executeQuery"),
      },
      "sqlite-view:cancel-query": {
        description: "Stop the running SQLite query.",
        isAvailable: ({ target }) => {
          const view = target?.closest?.(".sqlite-view")?.sqliteViewModel;
          return Boolean(
            view instanceof SQLiteView &&
            !view.destroyed &&
            (view.component?.queryPreparation ||
              view.component?.queryRunning ||
              view.component?.counting),
          );
        },
        didDispatch: (event) => dispatchToView(event, "cancelQuery"),
      },
      "sqlite-view:refresh": {
        description: "Refresh the selected SQLite object.",
        didDispatch: (event) => dispatchToView(event, "refresh"),
      },
      "sqlite-view:focus-schema": {
        description: "Move focus to the SQLite schema tree.",
        didDispatch: (event) => dispatchToView(event, "focusSchema"),
      },
      "sqlite-view:focus-query": {
        description: "Move focus to the SQLite query editor.",
        didDispatch: (event) => dispatchToView(event, "focusQuery"),
      },
      "sqlite-view:focus-grid": {
        description: "Move focus to the SQLite data grid.",
        didDispatch: (event) => dispatchToView(event, "focusGrid"),
      },
    }),
  );
}

function deactivate() {
  subscriptions?.dispose();
  subscriptions = null;
  SQLiteView.destroyAll();
}

function deserialize(state = {}) {
  if (!state.path && !state.filePath) return undefined;
  return new SQLiteView(state.path || state.filePath, state);
}

function normalizeExtension(value) {
  if (typeof value !== "string") return null;
  let extension = value.trim().toLowerCase();
  if (extension.startsWith("*.")) extension = extension.slice(1);
  if (!extension.startsWith(".")) extension = `.${extension}`;
  if (
    !/^\.[a-z0-9][a-z0-9._+-]*$/.test(extension) ||
    extension.includes("..") ||
    extension.endsWith(".")
  ) {
    return null;
  }
  return extension;
}

function configuredExtensions() {
  const extensions = new Set(DEFAULT_EXTENSIONS);
  const additional = lumine.config.get(ADDITIONAL_EXTENSIONS_CONFIG);
  if (!Array.isArray(additional)) return extensions;
  for (const value of additional) {
    const extension = normalizeExtension(value);
    if (extension) extensions.add(extension);
  }
  return extensions;
}

function isSupportedPath(filePath) {
  if (typeof filePath !== "string" || filePath === "") return false;
  const name = path.basename(filePath).toLowerCase();
  return [...configuredExtensions()].some((extension) => name.endsWith(extension));
}

function hasSQLiteHeader(filePath) {
  let descriptor;
  try {
    descriptor = fs.openSync(filePath, "r");
    const header = Buffer.allocUnsafe(MAGIC.length);
    return (
      fs.readSync(descriptor, header, 0, header.length, 0) === header.length && header.equals(MAGIC)
    );
  } catch {
    return false;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function dispatchToView(event, method) {
  const targetRoot = event?.target?.closest?.(".sqlite-view");
  const targeted = targetRoot?.sqliteViewModel;
  const view = targeted instanceof SQLiteView ? targeted : null;
  if (view) {
    view[method]?.();
    return;
  }
}

module.exports = {
  provideBreadcrumbsControls() {
    return {
      row: "secondary",
      createControls(context) {
        const { item } = context;
        if (!(item instanceof SQLiteView) || item.destroyed) return null;
        return require("./breadcrumb-controls")(item.ensureComponent(), context);
      },
    };
  },

  provideBackgroundTips() {
    return {
      packageName: "sqlite-view",
      tips: ["Run the current database query with {{ 'sqlite-view:execute-query' | keystroke }}"],
    };
  },

  activate,
  deactivate,
  deserialize,
  hasSQLiteHeader,
  configuredExtensions,
  isSupportedPath,
  normalizeExtension,

  importViewRuntime() {
    return import("./view.js");
  },

  loadViewRuntime() {
    if (viewRuntimePromise == null) {
      viewRuntimePromise = this.importViewRuntime().catch((error) => {
        viewRuntimePromise = null;
        throw error;
      });
    }
    return viewRuntimePromise;
  },

  async openDatabaseView(uri, { signal, window, pane } = {}) {
    const owner = subscriptions;
    window ??= pane && lumine.workspace.getWindowForElement(lumine.views.getView(pane));
    window ??= lumine.workspace.getFocusedWindow() ?? lumine.workspace.getMainWindow();
    const isCurrent = () =>
      owner != null &&
      subscriptions === owner &&
      !signal?.aborted &&
      !window.isDestroyed() &&
      !pane?.isDestroyed();
    if (!isCurrent()) return;
    await this.loadViewRuntime();
    if (!isCurrent()) return;
    if (!hasSQLiteHeader(uri)) return;
    return new SQLiteView(uri);
  },
};
