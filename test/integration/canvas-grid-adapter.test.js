const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  DEFAULT_PAGE_SIZE,
  SQLiteCanvasGrid,
  gridOptions,
  sqliteColumns,
} = require("../../lib/canvas-grid-adapter");

function props(overrides = {}) {
  return {
    dataKey: "rows:1",
    columns: [
      { key: "name", label: "Name" },
      { key: "value", label: "Value" },
    ],
    rows: [
      ["a", 1],
      ["b", 2],
    ],
    bounded: false,
    baseRow: 20,
    totalRows: 100,
    hasPrevious: true,
    hasNext: true,
    loading: false,
    ariaLabel: "SQLite rows",
    ...overrides,
  };
}

describe("SQLite CanvasGrid adapter", () => {
  let grid;

  afterEach(() => {
    grid?.destroy();
    grid = null;
  });

  it("reveals its actual scrollport for a clamped navigation target without relying on scroll", (testContext) => {
    const reveal = testContext.mock.method(lumine.scrollbars, "reveal", () => {});
    grid = new SQLiteCanvasGrid(props({ bounded: true, baseRow: 0, totalRows: 2 }));
    grid.moveActiveSelectionTo(0, 0);
    reveal.mock.resetCalls();
    grid.moveActiveSelection(-1, 0);
    assert.deepEqual(
      reveal.mock.calls.map((call) => call.arguments),
      [[grid.scrollElement]],
    );
    grid.destroy();
    reveal.mock.resetCalls();
    grid.navigate(1, 0);
    assert.equal(reveal.mock.callCount(), 0);
  });

  it("extends the absolute row sizer and reveals the last row above an overlay rail", async () => {
    grid = new SQLiteCanvasGrid(
      props({
        bounded: true,
        baseRow: 0,
        totalRows: 100,
        columns: [{ key: 0, label: "Wide column", width: 600 }],
        rows: Array.from({ length: 100 }, (_, index) => [String(index)]),
      }),
    );
    grid.element.style.width = "240px";
    grid.element.style.height = "180px";
    document.body.appendChild(grid.element);
    grid.resize(240, 180);
    const scrollbar = lumine.scrollbars.attach(grid.scrollElement, {
      layout: "overlay",
      policy: "always",
    });
    try {
      await (async () => {
        for (let attempt = 0; attempt < 120; attempt++) {
          await new Promise((resolve) => requestAnimationFrame(resolve));
          if (grid.scrollEndInset > 0) return;
        }
        throw new Error("The actual horizontal overlay did not publish its end inset");
      })();
      const inset = grid.scrollEndInset;
      assert.ok(inset > 0);
      assert.equal(grid.bodyViewportHeight(), grid.scrollElement.clientHeight);
      assert.equal(
        parseFloat(grid.sizer.style.height),
        grid.physicalHeight - grid.headerHeight + inset,
      );
      grid.scrollRowIntoView(99);
      assert.ok(
        Math.abs(
          grid.scrollElement.scrollTop -
            (grid.scrollElement.scrollHeight - grid.scrollElement.clientHeight),
        ) < 1,
      );
      assert.ok(Math.abs(grid.physicalMaxScroll() - grid.scrollElement.scrollTop) < 1);
      const row = grid.getCellRect(99, 0);
      const viewport = grid.getViewportRect();
      assert.ok(row.bottom <= viewport.bottom - inset + 1);

      grid.setColumnWidth(0, 80);
      await (async () => {
        for (let attempt = 0; attempt < 120; attempt++) {
          await new Promise((resolve) => requestAnimationFrame(resolve));
          if (grid.scrollEndInset === 0) return;
        }
        throw new Error("The horizontal rail tail was not removed");
      })();
      assert.equal(parseFloat(grid.sizer.style.height), grid.physicalHeight - grid.headerHeight);
    } finally {
      scrollbar.dispose();
      grid.element.remove();
    }
  });

  it("maps bounded result sets to the offset data source", async () => {
    const options = gridOptions(props({ bounded: true, baseRow: 0, totalRows: 2 }));

    assert.equal(options.pageSize, DEFAULT_PAGE_SIZE);
    assert.equal(options.rowCount, 2);
    assert.equal(options.windowRows, undefined);
    assert.deepEqual(await options.fetchRows({ offset: 1, limit: 1 }), [["b", 2]]);
  });

  it("maps schema identity, widths, formatting, and external sort to columns", () => {
    const columns = sqliteColumns(
      [
        { id: 7, name: "name" },
        { id: 9, name: "payload" },
      ],
      { 7: 180 },
      { columnId: 9, direction: "desc" },
    );

    assert.partialDeepStrictEqual(columns[0], {
      id: 7,
      key: 7,
      label: "name",
      width: 180,
      sortDirection: 0,
    });
    assert.equal(columns[1].sortDirection, -1);
    assert.equal(columns[1].formatCell(["t", "trimmed", 1]), "trimmed…");
  });

  it("is the grid element rather than an Etch host around one", (testContext) => {
    const selectionChanged = testContext.mock.fn();
    grid = new SQLiteCanvasGrid(props({ onSelectionChange: selectionChanged }));

    assert.equal(grid.element.classList.contains("sqlite-view-grid"), true);
    assert.equal(grid.element.querySelectorAll("canvas").length, 2);
    assert.equal(grid.element.querySelector(".sqlite-view-grid-host"), null);
    assert.equal(grid.windowMode, true);
    assert.equal(grid.baseRow, 20);
    assert.deepEqual(grid.publicActiveCell(), {
      row: 20,
      column: 0,
      windowRow: 0,
    });
    assert.ok(selectionChanged.mock.callCount() > 0);
  });

  it("updates the source, callbacks, busy state, and ARIA through one lifecycle", async (testContext) => {
    const firstConfirm = testContext.mock.fn();
    const nextConfirm = testContext.mock.fn();
    const nextSort = testContext.mock.fn();
    grid = new SQLiteCanvasGrid(props({ onConfirm: firstConfirm }));
    grid.startSelection({ zone: "body", row: 1, column: 1 });

    await grid.update(
      props({
        dataKey: "rows:2",
        rows: [["c", 3]],
        baseRow: 40,
        totalRows: 41,
        hasPrevious: true,
        hasNext: false,
        loading: true,
        ariaLabel: "Updated SQLite rows",
        onConfirm: nextConfirm,
        onSort: nextSort,
      }),
    );

    assert.equal(grid.baseRow, 40);
    assert.deepEqual(grid.windowRows, [["c", 3]]);
    assert.equal(grid.element.getAttribute("aria-busy"), "true");
    assert.equal(grid.element.getAttribute("aria-label"), "Updated SQLite rows");
    assert.equal(grid.options.onConfirm, nextConfirm);
    grid.requestSort(1, "descending", "test");
    const [column, index, request] = nextSort.mock.calls.at(-1).arguments;
    assert.equal(column.key, "value");
    assert.equal(index, 1);
    assert.deepEqual(request, { direction: "descending", source: "test" });
  });

  it("tears down idempotently through CanvasGrid", async () => {
    grid = new SQLiteCanvasGrid(props());
    const element = grid.element;
    globalThis.attachToDOM(element);

    await grid.destroy();
    await assert.doesNotReject(grid.destroy());

    assert.equal(grid.destroyed, true);
    assert.equal(element.isConnected, false);
  });
});
