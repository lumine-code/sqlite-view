const { CanvasGrid } = require("@lumine-code/canvas-grid");

const DEFAULT_PAGE_SIZE = 256;

function formatCell(value) {
  if (value == null) return "NULL";
  if (!Array.isArray(value)) return String(value);
  if (value[0] === "loading") return "Loading…";
  if (value[0] === "b") return `<BLOB ${value[1]} bytes>${value[2] ? ` ${value[2]}` : ""}`;
  if (value[0] === "t") return `${value[1]}${value[2] ? "…" : ""}`;
  return value[1];
}

function sqliteColumns(columns, widths = {}, sort = null) {
  return columns.map((column, index) => {
    const id = column.id ?? index;
    return {
      id,
      key: id,
      label: column.name || column.columnName || `Column ${index + 1}`,
      name: column.name || column.columnName || `Column ${index + 1}`,
      width: Number(widths[id]) || 140,
      sortDirection: sort?.columnId === id ? (sort.direction === "asc" ? 1 : -1) : 0,
      formatCell,
    };
  });
}

function pageRows(rows) {
  return async ({ offset, limit }) => rows.slice(offset, offset + limit);
}

function callbacks(props) {
  return {
    onSelectionChange: props.onSelectionChange,
    onConfirm: props.onConfirm,
    onSort: props.onSort,
    onError: props.onError,
    onNeedPrevious: props.onNeedPrevious,
    onNeedNext: props.onNeedNext,
    onRequestEnd: props.onRequestEnd,
    onVisibleColumnsChange: props.onVisibleColumnsChange,
    resolveCell: props.resolveCell,
  };
}

function gridOptions(props) {
  const common = {
    className: "sqlite-view-grid",
    commandPrefix: "sqlite-view",
    columns: props.columns,
    pageSize: DEFAULT_PAGE_SIZE,
    busy: props.loading,
    ariaLabel: props.ariaLabel,
    ...callbacks(props),
  };

  if (props.bounded) {
    return {
      ...common,
      rowCount: props.rows.length,
      fetchRows: pageRows(props.rows),
    };
  }

  return {
    ...common,
    baseRow: props.baseRow,
    windowRows: props.rows,
    hasPrevious: props.hasPrevious,
    hasNext: props.hasNext,
    totalRows: props.totalRows,
  };
}

/**
 * Etch-compatible SQLite mapping for the host-neutral CanvasGrid. The element,
 * selection state, commands, observers, and teardown remain owned by CanvasGrid;
 * this class only translates bounded and keyset-backed row sources.
 */
class SQLiteCanvasGrid extends CanvasGrid {
  constructor(props) {
    super(gridOptions(props));
    this.props = props;
    const scrollbar = lumine.scrollbars.attach(this.scrollElement, { policy: "auto" });
    if (scrollbar) this.disposables.push(scrollbar);
    this.disposables.push(lumine.scrollbars.bindGrid(this));
    this.disposables.push(
      lumine.scrollbars.observe(this.scrollElement, (geometry) => {
        this.setScrollEndInset(geometry.scrollEndInset || 0);
      }),
      this.onDidNavigate(() => lumine.scrollbars.reveal(this.scrollElement)),
      lumine.views.addWindowParticipant(this.element, {
        prepareWindowChange: () => this.getScrollState(),
        didAttachToWindow: ({ document }) => this.bindDocument(document),
        didChangeWindow: ({ targetWindow, state }) => {
          this.bindDocument(targetWindow.getDocument());
          this.setScrollState(state);
        },
        cancelWindowChange: ({ state }) => this.setScrollState(state),
      }),
    );
    this.ensureInitialSelection();
    if (props.bounded) this.holdResult(props.holdResult);
  }

  // Keep the previous canvas painted, but retire outstanding reads and
  // block direct commands as well as native input until Etch publishes.
  holdResult(hold) {
    if (hold && !this.element.inert) this.retireSource();
    this.element.inert = Boolean(hold);
  }

  finishPointerGesture() {
    this.handleWindowMouseUp();
    this.handleResizeUp();
  }

  copySelection() {
    return this.element.inert ? Promise.resolve(null) : super.copySelection();
  }

  confirmActiveCell() {
    return this.element.inert ? Promise.resolve() : super.confirmActiveCell();
  }

  update(props) {
    const previous = this.props;
    this.props = props;
    this.updateOptions({ ...callbacks(props), ariaLabel: props.ariaLabel });
    this.element.setAttribute("aria-label", props.ariaLabel || "Data grid");

    const changed = props.dataKey !== previous.dataKey || props.bounded !== previous.bounded;
    if (changed) {
      if (props.tableName !== previous.tableName) {
        this.pendingNavigation = null;
        this.clearSelection(false);
      }
      this.updateSource(props);
    }
    this.ensureInitialSelection();
    // Etch is already publishing the new table header and controls. Paint
    // their rows in the same frame, leaving ordinary scrolls coalesced.
    if (changed && !props.bounded && previous.loading && !props.loading) this.flushDraw();
    if (props.bounded || previous.bounded) this.holdResult(props.holdResult);
    this.setBusy(Boolean(props.loading));

    return Promise.resolve();
  }

  updateSource(props) {
    if (props.bounded) {
      this.setData({
        columns: props.columns,
        rowCount: props.rows.length,
        pageSize: DEFAULT_PAGE_SIZE,
        fetchRows: pageRows(props.rows),
      });
      return;
    }

    // A sliding window may prepend or discard a page above the viewport.
    // Anchor to the same record, including the offset into its first row.
    // Explicit keyboard navigation already has a target in CanvasGrid.
    let anchor;
    if (!this.pendingNavigation && props.pageTarget == null && this.rowCount) {
      const { logicalTop, left } = this.getScrollState();
      const row = this.rowMetrics.indexAt(logicalTop);
      const next = this.baseRow + row - props.baseRow;
      if (this.windowRows[row] && this.windowRows[row] === props.rows[next])
        anchor = { row: next, offset: logicalTop - this.rowOffset(row), left };
    }

    this.setWindow({
      baseRow: props.baseRow,
      rows: props.rows,
      hasPrevious: props.hasPrevious,
      hasNext: props.hasNext,
      totalRows: props.totalRows,
      columns: props.columns,
    });

    if (props.pageTarget != null && this.rowCount) {
      const row = props.pageTarget - this.baseRow;
      this.moveActiveSelectionTo(row, null);
      this.scrollElement.scrollTop = this.physicalScrollTop(this.rowOffset(row));
    } else if (anchor) {
      this.scrollElement.scrollTop = this.physicalScrollTop(
        this.rowOffset(anchor.row) + anchor.offset,
      );
      this.scrollElement.scrollLeft = anchor.left;
    }
    this.publishedScrollTop = this.scrollElement.scrollTop;
  }

  maybeRequestWindow() {
    // A native scroll event caused by rebasing is not another page request.
    const published = this.publishedScrollTop;
    this.publishedScrollTop = null;
    if (this.scrollElement.scrollTop !== published) super.maybeRequestWindow();
  }

  ensureInitialSelection() {
    if (!this.selection && this.rowCount && this.columns.length) {
      this.startSelection({ zone: "body", row: 0, column: 0 });
      this.scrollCellIntoView(0, 0);
      this.requestVisiblePages();
    }
  }

  destroy() {
    this.props = null;
    super.destroy();
    return Promise.resolve();
  }
}

module.exports = {
  DEFAULT_PAGE_SIZE,
  SQLiteCanvasGrid,
  formatCell,
  gridOptions,
  sqliteColumns,
};
