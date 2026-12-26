const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "../..");
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), "utf8");
const parse = (relativePath) => JSON.parse(read(relativePath));
const manifest = parse("package.json");

const DESCRIPTION = "Browse SQLite databases in a fast, keyboard-driven grid.";
const PUBLIC_COMMANDS = [
  "sqlite-view:execute-query",
  "sqlite-view:cancel-query",
  "sqlite-view:refresh",
  "sqlite-view:focus-schema",
  "sqlite-view:focus-query",
  "sqlite-view:focus-grid",
];

function filesBelow(directory) {
  const result = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const filePath = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...filesBelow(filePath));
    else result.push(filePath);
  }
  return result;
}

function menuCommands(items, result = []) {
  for (const item of items) {
    if (item.command) result.push(item.command);
    if (item.submenu) menuCommands(item.submenu, result);
  }
  return result;
}

describe("sqlite-view package assets", () => {
  it("uses the canonical package identity and JavaScript bootstrap", () => {
    assert.equal(manifest.name, "sqlite-view");
    assert.equal(manifest.author, "lumine-code");
    assert.equal(manifest.description, DESCRIPTION);
    assert.equal(manifest.repository, "https://github.com/lumine-code/sqlite-view");
    assert.equal(manifest.bugs.url, "https://github.com/lumine-code/sqlite-view/issues");
    assert.deepEqual(manifest.engines, { lumine: "^1.0.0" });
    assert.deepEqual(manifest.configSchema, {
      additionalExtensions: {
        title: "Additional Database Extensions",
        description:
          "Additional filename extensions to inspect for a SQLite header. Enter each value with or without a leading dot, for example `data` or `.sqlite.backup`.",
        type: "array",
        items: { type: "string" },
        default: [],
      },
    });
    assert.deepEqual(manifest.deserializers, { SQLiteView: "deserialize" });
    assert.equal(
      manifest.providedServices["background-tips.provider"].versions["1.0.0"],
      "provideBackgroundTips",
    );
    assert.deepEqual(Object.keys(manifest.dependencies), [
      "@lumine-code/canvas-grid",
      "@lumine-code/etch",
    ]);
    assert.match(
      manifest.dependencies["@lumine-code/canvas-grid"],
      /^github:lumine-code\/canvas-grid#[0-9a-f]{40}$/,
    );
    assert.match(
      manifest.dependencies["@lumine-code/etch"],
      /^github:lumine-code\/etch#[0-9a-f]{40}$/,
    );

    assert.deepEqual(require("../../lib/main").provideBackgroundTips(), {
      packageName: "sqlite-view",
      tips: ["Run the current database query with {{ 'sqlite-view:execute-query' | keystroke }}"],
    });
  });

  it("keeps the README and package metadata descriptions identical", () => {
    const lines = read("README.md").split(/\r?\n/);
    assert.equal(lines[0], "# sqlite-view");
    assert.equal(lines[2], DESCRIPTION);
    assert.ok(
      lines.includes(
        "To install `sqlite-view` search for it in the Install pane of the Lumine settings, or run the command `lumine --install lumine-code/sqlite-view`.",
      ),
    );
  });

  it("uses searchable, non-redundant keywords", () => {
    const filler = new Set([
      "lumine",
      "editor",
      "package",
      "plugin",
      "extension",
      "tool",
      "utility",
      "code",
      "visual",
      "ui",
    ]);
    assert.ok(manifest.keywords.length >= 3);
    assert.ok(manifest.keywords.length <= 8);
    for (const keyword of manifest.keywords) {
      assert.match(keyword, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      assert.equal(manifest.name.includes(keyword), false);
      assert.equal(filler.has(keyword), false);
    }
  });

  it("ships every runtime asset and the specs", () => {
    assert.deepEqual(manifest.files, ["keymaps", "lib", "menus", "test/integration", "styles"]);
    assert.equal(manifest.scripts.test, "npm run test:unit && npm run test:integration");
    assert.equal(manifest.scripts["test:integration"], "lumine --test test/integration");
    assert.deepEqual(fs.readdirSync(path.join(root, "keymaps")), ["main.json"]);
    assert.deepEqual(fs.readdirSync(path.join(root, "menus")), ["main.json"]);
    assert.deepEqual(fs.readdirSync(path.join(root, "styles")), ["main.css"]);
    assert.equal(fs.existsSync(path.join(root, ".github", "workflows", "ci.yml")), true);
    assert.ok(read("lib/sqlite-view.js").includes("etch.setScheduler(lumine.views)"));
  });

  it("keeps the six public commands flat and in task order", () => {
    const menu = parse("menus/main.json");
    assert.deepEqual(Object.keys(menu), ["menu", "context-menu"]);
    const packages = menu.menu.find((item) => item.label === "Packages");
    const submenu = packages.submenu.find((item) => item.label === "SQLite View");
    assert.equal(submenu.submenu.length, 6);
    assert.equal(
      submenu.submenu.some((item) => item.type === "separator"),
      false,
    );
    assert.deepEqual(
      submenu.submenu.map((item) => item.label),
      ["Execute Query", "Cancel Query", "Refresh", "Focus Schema", "Focus Query", "Focus Grid"],
    );
    assert.deepEqual(menuCommands(menu.menu), PUBLIC_COMMANDS);
    assert.deepEqual(
      menu["context-menu"][".sqlite-view-grid"].map((item) => item.label || item.type),
      ["separator", "Sort Ascending", "Sort Descending", "Clear Sort", "separator"],
    );
  });

  it("scopes every key binding to the view and covers grid navigation", () => {
    const keymap = parse("keymaps/main.json");
    for (const selector of Object.keys(keymap)) {
      assert.ok(selector.includes(".sqlite-view"));
      assert.notEqual(selector, "lumine-workspace");
    }

    assert.equal(keymap[".sqlite-view"].f5, "sqlite-view:refresh");
    const schema = keymap[".sqlite-view-sidebar"];
    assert.equal(schema.f6, "sqlite-view:focus-query");
    assert.equal(schema["shift-f6"], "sqlite-view:focus-grid");
    const objects = keymap[".sqlite-view-object-list"];
    assert.equal(objects.up, "core:move-up");
    assert.equal(objects.down, "core:move-down");
    assert.equal(objects.left, "core:move-left");
    assert.equal(objects.right, "core:move-right");
    assert.equal(objects.enter, "core:confirm");
    const query = keymap[".sqlite-view-query-editor lumine-text-editor:not([mini])"];
    assert.equal(query["cmdorctrl-enter"], "sqlite-view:execute-query");
    assert.equal(query.f6, "sqlite-view:focus-grid");
    assert.equal(query["shift-f6"], "sqlite-view:focus-schema");
    assert.equal(keymap[".sqlite-view-query-resizer"], undefined);

    const grid = keymap[".sqlite-view-grid"];
    assert.equal(grid.up, "core:move-up");
    assert.equal(grid["shift-right"], "core:select-right");
    assert.equal(grid.pageup, "sqlite-view:grid-page-up");
    assert.equal(grid["cmdorctrl-end"], "core:move-to-bottom");
    assert.equal(grid["shift-space"], "sqlite-view:grid-select-row");
    assert.equal(grid["ctrl-space"], "sqlite-view:grid-select-column");
    assert.equal(grid.f6, "sqlite-view:focus-schema");
    assert.equal(grid["shift-f6"], "sqlite-view:focus-query");
    assert.ok(!Object.values(keymap).flatMap(Object.values).includes("sqlite-view:cancel-query"));
  });

  it("names only commands implemented by the package", () => {
    const packageSource = filesBelow(path.join(root, "lib"))
      .filter((filePath) => /\.jsx?$/.test(filePath))
      .map((filePath) => fs.readFileSync(filePath, "utf8"))
      .join("\n");
    const gridSource = fs.readFileSync(require.resolve("@lumine-code/canvas-grid"), "utf8");
    const implemented = new Set(
      [...packageSource.matchAll(/["'](sqlite-view:[a-z0-9-]+)["']/g)].map((match) => match[1]),
    );
    const keymapCommands = Object.values(parse("keymaps/main.json")).flatMap(Object.values);
    const named = new Set([
      ...menuCommands(parse("menus/main.json").menu),
      ...keymapCommands.filter((command) => command.startsWith("sqlite-view:")),
    ]);

    for (const command of named) {
      if (command.startsWith("sqlite-view:grid-")) {
        assert.ok(packageSource.includes('commandPrefix: "sqlite-view"'));
        assert.ok(gridSource.includes(`\${prefix}:${command.slice("sqlite-view:".length)}`));
      } else assert.equal(implemented.has(command), true);
    }
    assert.ok(!packageSource.includes("sqlite-view:toggle"));
  });

  it("inherits shared canvas visuals and publishes only host styles", () => {
    const css = read("styles/main.css");
    assert.ok(css.includes(".sqlite-view {"));
    assert.ok(!css.includes("--canvas-grid-"));
    assert.ok(!css.includes("--sqlite-view-row-height:"));
    assert.ok(!css.includes("--sqlite-view-header-height:"));
    assert.ok(!css.includes("--sqlite-view-accent-color:"));
    assert.ok(!css.includes("--sqlite-view-null-color:"));
    assert.ok(!css.includes(".canvas-grid-"));
    assert.match(css, /\.sqlite-view \{[^}]*background: var\(--base-background-color\);/);
    assert.match(css, /\.sqlite-view-layout \{[^}]*width: 100%;/);
    assert.ok(
      css.includes(
        "grid-template-columns: var(--sqlite-view-sidebar-width, 260px) 0 minmax(0, 1fr);",
      ),
    );
    assert.match(css, /\.sqlite-view-sidebar-resizer \{[^}]*justify-self: center;[^}]*width: 5px;/);
    assert.match(css, /\.sqlite-view-object-list \{[^}]*padding: 0;/);
    assert.match(
      css,
      /\.sqlite-view-object-group-title \{[^}]*min-height: var\(--data-grid-header-height\);[^}]*background: var\(--data-grid-header-color\);/,
    );
    assert.match(css, /\.sqlite-view-object \{[^}]*width: calc\(100% - 1em\);/);
    assert.match(
      css,
      /\.sqlite-view-sidebar-header \{[^}]*min-height: calc\(var\(--select-box-min-height, 28px\) \+ 0\.8em \+ 1px\);/,
    );
    assert.match(
      css,
      /\.sqlite-view-data-controls \{[^}]*min-height: calc\(var\(--select-box-min-height, 28px\) \+ 0\.8em \+ 1px\);/,
    );
    assert.match(css, /\.sqlite-view-main \{[^}]*width: 100%;/);
    assert.match(
      css,
      /\.sqlite-view-grid \{[^}]*width: 100%;[^}]*background: var\(--base-background-color\);/,
    );
    assert.ok(css.includes("outline: 1px solid var(--data-grid-accent-color);"));
    assert.ok(css.includes(".sqlite-view-object-list:focus-visible"));
    assert.ok(!css.includes(".sqlite-view-object-list:focus,"));
    assert.ok(css.includes(".sqlite-view-object:not(.selected):hover"));
    assert.ok(css.includes("border-radius: var(--ui-border-radius);"));
    assert.ok(css.includes(".sqlite-view-query-error"));
    assert.ok(css.includes(".sqlite-view-layout.is-query-mode"));
    assert.ok(css.includes(".sqlite-view-refresh"));
    assert.ok(css.includes("max-height: 10em;"));
    assert.ok(!css.includes("--sqlite-view-query-editor-height"));
    assert.ok(!css.includes(".sqlite-view-query-resizer"));
    assert.ok(!css.includes(".sqlite-view-query-editor:focus-within"));
    assert.ok(!css.includes(".sqlite-view-sidebar-resizer:hover"));
    assert.ok(css.includes("background: var(--background-color-highlight);"));
    assert.ok(css.includes("cursor: default;"));
    assert.ok(!css.includes("--tool-panel-background-color"));
    assert.ok(!css.includes("@import"));
  });

  it("keeps JSON assets free of trailing commas", () => {
    assert.doesNotMatch(read("keymaps/main.json"), /,\s*[}\]]/);
    assert.doesNotMatch(read("menus/main.json"), /,\s*[}\]]/);
  });
});
