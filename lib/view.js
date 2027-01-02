const etch = require("@lumine-code/etch");
const { dom } = etch;
const {
  AnimationFrame,
  CompositeDisposable,
  Disposable,
  TextBuffer,
  waitWithSignal,
} = require("lumine");
const { BrowseClient } = require("./browse-client");
const {
  DEFAULT_PAGE_SIZE: PAGE_ROWS,
  SQLiteCanvasGrid,
  formatCell,
  sqliteColumns,
} = require("./canvas-grid-adapter");
const QueryEditor = require("./query-editor");
const SelectBox = require("./select-box");
const { statementAt } = require("./sql-statement");

const MODES = [
  ["data", "Data", "list-unordered", "table"],
  ["structure", "Structure", "database"],
  ["query", "Query", "code"],
];

const { MAX_PAGE_COLUMNS: COLUMN_TILE } = require("./sqlite/constants");
const TILE_CACHE_FLOOR = 2;
const LOADING_INDICATOR_DELAY_MS = 200;
const STALE_GRID_READ = new Error("The displayed SQLite window changed while copying.");
const LOADING_CELL = Object.freeze(["loading"]);

// Moving through rows updates the live region without republishing the grid,
// rebuilding the current pages or walking a wide table's structure.
class StatusText {
  constructor(props) {
    this.props = props;
    etch.initialize(this);
  }

  update(props) {
    this.props = props;
    return etch.update(this);
  }

  destroy() {
    return etch.destroy(this);
  }

  render() {
    const { loading, text } = this.props;
    return dom(
      "span",
      {
        className: loading ? "loading-indicator" : "",
        attributes: loading ? { "data-loading-ready": "" } : {},
      },
      text,
    );
  }
}

class SQLiteViewComponent {
  constructor({ state: saved = {}, copyState, ...props }) {
    this.props = props;
    this.pendingCopyState = copyState;
    this.mode = saved.mode || "data";
    this.queryText = saved.queryTextSnapshot
      ? TextBuffer.createTextSnapshot(saved.queryTextSnapshot)
      : saved.queryText || "";
    if (typeof this.queryText === "string" && this.queryText.length > 65536)
      this.queryText = TextBuffer.createTextSnapshot(this.queryText);
    this.selectedName = saved.selectedObject || null;
    this.sort = saved.sort || null;
    this.filters = Array.isArray(saved.filters) ? saved.filters.slice(0, 8) : [];
    this.sortColumnId = this.sort?.columnId ?? "";
    this.sortDirection = this.sort?.direction || "none";
    this.filterColumnId = "";
    this.filterOperator = "eq";
    this.filterValue = "";
    this.filterFocusFrame = new AnimationFrame();
    this.sidebarResizeFrame = new AnimationFrame();
    this.filterFocusGeneration = 0;
    this.columnWidths = saved.columnWidths || {};
    this.sidebarWidth = Math.min(600, Math.max(180, Number(saved.sidebarWidth) || 260));
    this.sidebarMaximum = 600;
    this.showSystem = Boolean(saved.showSystem);
    this.collapsedGroups = new Set(copyState?.collapsedGroups);
    this.queryColumns = copyState?.queryColumns || [];
    this.queryRows = copyState?.queryRows || [];
    this.queryDataKey = 0;
    this.queryRequest = null;
    this.queryCellDetail = copyState?.queryCellDetail || null;
    this.queryError = copyState?.queryError ?? null;
    this.queryStale = Boolean(copyState?.queryStale);
    this.status = "";
    this.loading = false;
    this.loadingVisible = false;
    this.loadingIndicatorDelay = LOADING_INDICATOR_DELAY_MS;
    this.fileAvailable = true;
    this.tileClock = 0;
    this.copyTiles = new WeakMap();
    this.pageGeneration = 0;
    this.dataKey = 0;
    this.subscriptions = new CompositeDisposable();
    this.subscriptions.add(this.sidebarResizeFrame);
    this.client = new BrowseClient(props.model.getPath());
    etch.initialize(this);
    this.subscriptions.add(
      lumine.views.addWindowParticipant(this.element, {
        prepareWindowChange: () => {
          this.modeFocus = null;
          this.cancelFilterFocus();
          this.stopSidebarResize();
        },
        didAttachToWindow: () => {
          this.modeFocus = null;
          this.cancelFilterFocus();
          this.stopSidebarResize();
          this.observeSectionHeaderHeight();
        },
      }),
    );
    this.didMount();
  }

  didMount() {
    this.subscriptions.add(
      this.client.onDidChangeDatabase((change) => this.handleDatabaseChange(change)),
      this.client.onDidFail((error) => this.handleClientFailure(error)),
      new Disposable(() => clearTimeout(this.suspendTimer)),
    );
    const schemaCommand = (callback) => (event) => {
      event.stopPropagation();
      lumine.scrollbars.reveal(this.refs.sidebar);
      callback();
    };
    this.subscriptions.add(
      lumine.commands.add(this.refs.sidebar, {
        "core:move-up": schemaCommand(() => this.moveSchema(-1)),
        "core:move-down": schemaCommand(() => this.moveSchema(1)),
        "core:move-left": schemaCommand(() => this.schemaLeft()),
        "core:move-right": schemaCommand(() => this.schemaRight()),
        "core:confirm": schemaCommand(() => this.confirmSchema()),
      }),
    );
    this.subscriptions.add(new Disposable(() => this.headerResizeObserver?.disconnect()));
    this.observeSectionHeaderHeight();
    this.loadCatalog();
    if (!this.isSelectedInPane()) this.handleActiveItem(null);
  }

  observeSectionHeaderHeight() {
    this.headerResizeObserver?.disconnect();
    const ResizeObserverClass =
      this.element.ownerDocument.defaultView?.ResizeObserver ?? globalThis.ResizeObserver;
    if (typeof ResizeObserverClass !== "function" || !this.refs.dataControls) return;
    this.headerResizeObserver = new ResizeObserverClass(() => this.syncSectionHeaderHeight());
    this.headerResizeObserver.observe(this.refs.dataControls);
    this.headerResizeObserver.observe(this.refs.layout);
    this.syncSectionHeaderHeight();
  }

  syncSectionHeaderHeight() {
    const height = this.refs.dataControls?.getBoundingClientRect().height || 0;
    const width = this.refs.layout?.clientWidth;
    const maximum = Math.min(600, Math.floor(width / 2));
    if (width && maximum !== this.sidebarMaximum) {
      this.sidebarMaximum = maximum;
      const splitter = this.refs.sidebarResizer;
      splitter.setAttribute("aria-valuemin", String(Math.min(180, maximum)));
      splitter.setAttribute("aria-valuemax", String(maximum));
      splitter.setAttribute("aria-valuenow", String(Math.min(this.sidebarWidth, maximum)));
    }
    if (height > 0 && this.refs.sidebarHeader) {
      this.refs.sidebarHeader.style.height = `${height}px`;
    }
  }

  update(props) {
    this.props = props;
    return etch.update(this);
  }

  moveSchema(delta) {
    const tree = this.refs.sidebar;
    if (!tree || this.mode === "query") return;
    // Collapsed groups only mount their header. Walk the adjacent row or
    // group without forcing layout for every object on each arrow key.
    const item = tree.ownerDocument.activeElement?.closest('[role="treeitem"]');
    const sibling = delta > 0 ? "nextElementSibling" : "previousElementSibling";
    const edge = delta > 0 ? "firstElementChild" : "lastElementChild";
    const target =
      item && tree.contains(item)
        ? (item[sibling] ?? item.parentElement[sibling]?.[edge])
        : tree[edge]?.[edge];
    target?.focus();
  }

  schemaLeft() {
    const active = this.element.ownerDocument.activeElement;
    const group = active?.dataset?.group;
    if (group) {
      if (!this.collapsedGroups.has(group)) {
        this.collapsedGroups.add(group);
        this.patch();
      }
      return;
    }
    const object = active?.dataset?.object;
    if (!object) return;
    const groupElement = active.closest(".sqlite-view-object-group")?.querySelector("[data-group]");
    groupElement?.focus();
  }

  schemaRight() {
    const active = this.element.ownerDocument.activeElement;
    const group = active?.dataset?.group;
    if (group) {
      if (this.collapsedGroups.delete(group)) {
        this.patch();
      } else {
        active.closest(".sqlite-view-object-group")?.querySelector("[data-object]")?.focus();
      }
      return;
    }
    if (active?.dataset?.object) this.selectObject(active.dataset.object);
  }

  confirmSchema() {
    const active = this.element.ownerDocument.activeElement;
    if (active?.dataset?.object) this.selectObject(active.dataset.object);
    else if (active?.dataset?.group) {
      if (this.collapsedGroups.has(active.dataset.group)) this.schemaRight();
      else this.schemaLeft();
    }
  }

  async patch() {
    if (this.destroyed) return;
    if (this.mode === "query") this.stopSidebarResize();
    if (this.mode !== "data") this.refs.dataGrid?.finishPointerGesture();
    if (this.mode !== "query") this.refs.queryGrid?.finishPointerGesture();
    this.breadcrumbControls?.update();
    const pending = this.canCancel;
    if (pending !== this.commandWorkPending) {
      this.commandWorkPending = pending;
      lumine.commands.invalidateAvailability();
    }
    await etch.update(this);
  }

  startLoading(message) {
    // Catalog, description, first page and retries share one waiting period.
    this.error = null;
    this.pendingLoadingMessage = message;
    if (this.loading) {
      if (this.loadingVisible) this.status = message;
      return;
    }
    this.preserveVisibleTable();
    this.loading = true;
    this.refs.dataGrid?.setBusy(true);
    this.loadingIndicatorTimer = setTimeout(() => {
      this.loadingIndicatorTimer = null;
      if (!this.loading || this.destroyed) return;
      this.loadingVisible = true;
      this.status = this.pendingLoadingMessage;
      this.patch();
    }, this.loadingIndicatorDelay);
  }

  stopLoading() {
    clearTimeout(this.loadingIndicatorTimer);
    this.loadingIndicatorTimer = null;
    this.pendingLoadingMessage = null;
    this.transitionSnapshot = null;
    this.loading = false;
    this.loadingVisible = false;
    // SQLiteCanvasGrid clears aria-busy when Etch publishes the rows and controls.
  }

  // Etch can still be showing the previous grid after the request completes.
  get browseBusy() {
    return this.loading || this.refs.dataGrid?.props?.loading === true;
  }

  getDisplayState() {
    if (this.transitionSnapshot) return this.transitionSnapshot;
    return {
      selectedName: this.selectedName,
      description: this.description,
      currentPage: this.currentPage,
      previousPage: this.previousPage,
      nextPage: this.nextPage,
      totalRows: this.totalRows,
      cellDetail: this.cellDetail,
      dataKey: this.dataKey,
      visibleColumns: this.visibleColumns,
      sort: this.sort,
      sortColumnId: this.sortColumnId,
      sortDirection: this.sortDirection,
      filters: this.filters,
      filterColumnId: this.filterColumnId,
      filterOperator: this.filterOperator,
      filterValue: this.filterValue,
    };
  }

  preserveVisibleTable() {
    if (this.loading || this.transitionSnapshot || (!this.description && !this.currentPage)) return;
    this.transitionSnapshot = this.getDisplayState();
  }

  async loadCatalog(message = "Reading schema…") {
    this.retireBrowseOperations();
    const generation = ++this.pageGeneration;
    this.startLoading(message);
    await this.patch();
    if (this.destroyed || generation !== this.pageGeneration) return;
    try {
      const catalog = await this.client.request("catalog", {
        includeInternal: this.showSystem,
        includeShadow: this.showSystem,
      });
      if (generation !== this.pageGeneration) return;
      this.catalog = catalog;
      this.props.model.emitter.emit("did-change-metadata");
      const selectable = catalog.objects.find((object) => object.name === this.selectedName);
      const firstDataObject = catalog.objects.find((object) => isDataObject(object));
      const firstObject = selectable || firstDataObject || catalog.objects[0];
      await this.patch();
      if (this.destroyed || generation !== this.pageGeneration) return;
      if (firstObject) {
        await this.selectObject(firstObject.name);
      } else {
        this.description = null;
        this.currentPage = null;
        this.previousPage = null;
        this.nextPage = null;
        this.totalRows = null;
        this.dataKey += 1;
        this.stopLoading();
        this.status = "No schema objects";
        await this.patch();
      }
      if (!this.destroyed) await this.restoreCopiedPresentation();
    } catch (error) {
      if (generation !== this.pageGeneration) return;
      this.setError(error);
    }
  }

  async selectObject(name) {
    const object = this.catalog?.objects.find((entry) => entry.name === name);
    if (!object) return;
    this.retireBrowseOperations();
    this.preserveVisibleTable();
    const generation = ++this.pageGeneration;
    if (name !== this.selectedName) {
      this.sort = null;
      this.sortColumnId = "";
      this.sortDirection = "none";
      this.filters = [];
      this.filterColumnId = "";
      this.filterValue = "";
      this.visibleColumns = null;
    }
    this.selectedName = name;
    this.description = null;
    this.currentPage = null;
    this.previousPage = null;
    this.nextPage = null;
    this.totalRows = null;
    this.cellDetail = null;
    this.startLoading(`Loading ${name}…`);
    this.dataKey += 1;
    await this.patch();
    if (this.destroyed || generation !== this.pageGeneration) return;
    if (!isDataObject(object)) {
      this.mode = "structure";
      this.description = object;
      this.stopLoading();
      this.status = object.type;
      await this.patch();
      return;
    }
    try {
      const description = await this.client.request("describe", { name });
      if (generation !== this.pageGeneration) return;
      this.description = description;
      await this.loadFirstPage(generation);
    } catch (error) {
      if (generation === this.pageGeneration) this.setError(error);
    }
  }

  async fetchPageTile(direction, cursor, tileIndex, totalRows = this.totalRows, requestOptions) {
    const columns = this.description?.columns || [];
    const start = tileIndex * COLUMN_TILE;
    const tile = columns.slice(start, start + COLUMN_TILE);
    if (!tile.length) return null;
    return this.client.request(
      "page",
      {
        source: { schema: "main", name: this.selectedName },
        columnIds: tile.map((column) => column.id),
        sort: this.sort,
        filters: this.filters,
        direction,
        cursor,
        ...(direction === "last" ? { totalRows } : {}),
        rowLimit: PAGE_ROWS,
      },
      requestOptions,
    );
  }

  async requestPage(
    direction,
    cursor,
    generation = this.pageGeneration,
    totalRows = this.totalRows,
  ) {
    const [tileIndex = 0] = this.visibleTileIndexes();
    const result = await this.fetchPageTile(direction, cursor, tileIndex, totalRows);
    if (!result || generation !== this.pageGeneration) return null;
    const columnCount = this.description?.columns?.length || 0;
    const page = {
      ...result,
      columns: this.description.columns,
      rows: result.rows.map((row) => ({
        rowKey: row.rowKey,
        cells: Array(columnCount).fill(LOADING_CELL),
      })),
      request: { direction, cursor, totalRows },
      loadedTiles: new Map(),
      pendingTiles: new Map(),
      generation,
    };
    this.applyPageTile(page, result, tileIndex);
    return page;
  }

  applyPageTile(page, result, tileIndex) {
    const nextStart = BigInt(result.before?.offset || 0);
    const previousStart = BigInt(page.before?.offset || 0);
    // Merge only the intersection of the loaded row windows. A wider tile
    // can omit leading rows; a narrower tile must not grow the existing page.
    const sourceOffset = nextStart < previousStart ? Number(previousStart - nextStart) : 0;
    if (nextStart > previousStart) {
      page.rows.splice(0, Number(nextStart - previousStart));
      page.before = result.before;
      page.hasPrevious = result.hasPrevious;
    }
    const availableRows = Math.max(0, result.rows.length - sourceOffset);
    const shortenedAtEnd = availableRows < page.rows.length;
    if (shortenedAtEnd) {
      page.rows.length = availableRows;
      page.after = result.after;
      page.hasNext = result.hasNext;
    }
    if (nextStart > previousStart || shortenedAtEnd) {
      for (const key of ["pagination", "stable", "degraded"]) {
        page[key] = result[key];
      }
    }
    const start = tileIndex * COLUMN_TILE;
    for (let rowIndex = 0; rowIndex < page.rows.length; rowIndex++) {
      const target = page.rows[rowIndex];
      const source = result.rows[rowIndex + sourceOffset];
      if (!source) continue;
      target.rowKey = source.rowKey;
      for (let column = 0; column < source.cells.length; column++) {
        target.cells[start + column] = source.cells[column];
      }
    }
    page.limitedByBytes ||= result.limitedByBytes;
    page.degraded ||= result.degraded;
    page.stable &&= result.stable;
    page.planFlags = {
      scan: page.planFlags?.scan || result.planFlags?.scan,
      tempSort: page.planFlags?.tempSort || result.planFlags?.tempSort,
      indexed: page.planFlags?.indexed || result.planFlags?.indexed,
    };
    page.loadedTiles.set(tileIndex, ++this.tileClock);
  }

  async ensurePageTile(page, tileIndex, { required = false } = {}) {
    const queued = page.pendingTiles.get(tileIndex);
    if (queued) {
      queued.required ||= required;
      return queued.promise;
    }
    // Keep the request identity independent of its position in the viewport.
    // A copy in progress still needs its tile after the user scrolls away.
    const entry = { promise: null, required };
    const current = () =>
      page.generation === this.pageGeneration &&
      [this.currentPage, this.previousPage, this.nextPage].includes(page);
    const pending = this.fetchPageTile(
      page.request.direction,
      page.request.cursor,
      tileIndex,
      page.request.totalRows,
      { replaceKey: entry },
    )
      .then(async (result) => {
        if (!result || !current()) return;
        const keep = new Set(this.visibleTileIndexes());
        if (!keep.has(tileIndex)) return result;
        this.applyPageTile(page, result, tileIndex);
        this.trimPageTiles(page, keep);
        this.checkPageBoundaries();
        this.dataKey += 1;
        await this.patch();
        return result;
      })
      .catch((error) => {
        if (current() && error.code !== "SUPERSEDED") {
          this.setError(error);
        }
        throw error;
      })
      .finally(() => {
        if (page.pendingTiles.get(tileIndex) === entry) page.pendingTiles.delete(tileIndex);
      });
    entry.promise = pending;
    page.pendingTiles.set(tileIndex, entry);
    return pending;
  }

  visibleTileIndexes(range = this.visibleColumns) {
    const count = this.description?.columns?.length || 0;
    if (!count) return [];
    const start = Math.max(0, Math.min(count - 1, range?.visibleStart ?? range?.start ?? 0));
    const end = Math.max(
      start + 1,
      Math.min(count, range?.visibleEnd ?? range?.end ?? COLUMN_TILE),
    );
    const first = Math.floor(start / COLUMN_TILE);
    const last = Math.floor((end - 1) / COLUMN_TILE);
    const result = [];
    for (let tile = first; tile <= last; tile++) result.push(tile);
    // CanvasGrid reports half-open visible and overscan ranges. Always serve
    // the visible tiles first, spending a spare slot on the nearer neighbor.
    if (result.length < TILE_CACHE_FLOOR) {
      const left = first > 0 && range?.start < first * COLUMN_TILE;
      const right = Math.min(count, range?.end ?? end) > (last + 1) * COLUMN_TILE;
      if (left && (!right || start - first * COLUMN_TILE < (last + 1) * COLUMN_TILE - end))
        result.push(first - 1);
      else if (right) result.push(last + 1);
    }
    return result;
  }

  trimPageTiles(page, keep) {
    const capacity = Math.max(TILE_CACHE_FLOOR, keep.size);
    if (page.loadedTiles.size <= capacity) return;
    const candidates = [...page.loadedTiles]
      .filter(([tile]) => !keep.has(tile))
      .sort((left, right) => left[1] - right[1]);
    for (const [tile] of candidates) {
      if (page.loadedTiles.size <= capacity) break;
      page.loadedTiles.delete(tile);
      const start = tile * COLUMN_TILE;
      const end = Math.min(start + COLUMN_TILE, this.description.columns.length);
      for (const row of page.rows) row.cells.fill(LOADING_CELL, start, end);
    }
  }

  handleVisibleColumns(range) {
    if (this.transitionSnapshot && this.selectedName !== this.transitionSnapshot.selectedName)
      return;
    this.visibleColumns = range;
    const tiles = new Set(this.visibleTileIndexes(range));
    const pages = [this.currentPage, this.previousPage, this.nextPage].filter(
      (page) => page?.generation === this.pageGeneration,
    );
    for (const page of pages) {
      for (const [tile, entry] of page.pendingTiles) {
        if (!entry.required && !tiles.has(tile) && this.client.cancelQueued(entry))
          page.pendingTiles.delete(tile);
      }
      // Shrinking a viewport may require eviction without any new I/O.
      this.trimPageTiles(page, tiles);
    }
    for (const tile of tiles) {
      for (const page of pages) {
        if (page.loadedTiles.has(tile)) page.loadedTiles.set(tile, ++this.tileClock);
        else if (!page.pendingTiles.has(tile)) this.ensurePageTile(page, tile).catch(() => {});
      }
    }
  }

  checkPageBoundaries() {
    // A byte-limited tile can shorten an already displayed page. Never
    // concatenate rows on opposite sides of a gap into one grid window.
    if (this.previousPage && this.previousPage.after?.offset !== this.currentPage.before?.offset) {
      this.previousPage = null;
      this.prefetch("previous");
    }
    if (this.nextPage && this.nextPage.before?.offset !== this.currentPage.after?.offset) {
      this.nextPage = null;
      this.prefetch("next");
    }
  }

  async resolveGridCell({ absoluteRow, windowRow, columnIndex, record, value }) {
    if (this.browseBusy || (record && this.refs.dataGrid.windowRows[windowRow] !== record))
      throw STALE_GRID_READ;
    if (value?.[0] !== "loading") return value;
    const pages = [this.previousPage, this.currentPage, this.nextPage].filter(Boolean);
    const page = pages.find((candidate) => {
      const start = Number(candidate.before?.offset || 0);
      return absoluteRow >= start && absoluteRow < start + candidate.rows.length;
    });
    if (!page || page.generation !== this.pageGeneration)
      throw new Error("The selected row is outside the loaded SQLite window.");
    const tile = Math.floor(columnIndex / COLUMN_TILE);
    if (page.loadedTiles.has(tile))
      return page.rows[absoluteRow - Number(page.before.offset)].cells[columnIndex];
    // Retain at most one extra tile per page for copying adjacent cells.
    // Offscreen copies must not evict visible data or return loading markers.
    let copy = this.copyTiles.get(page);
    if (copy?.tile !== tile) {
      let result;
      try {
        result = await this.ensurePageTile(page, tile, { required: true });
      } catch (error) {
        if (page.generation !== this.pageGeneration) throw STALE_GRID_READ;
        throw error;
      }
      if (!result || page.generation !== this.pageGeneration) throw STALE_GRID_READ;
      copy = { tile, result };
      this.copyTiles.set(page, copy);
    }
    const { result } = copy;
    const row = result.rows[absoluteRow - Number(result.before?.offset || 0)];
    if (!row) throw new Error("The selected row is outside the loaded SQLite window.");
    return row.cells[columnIndex % COLUMN_TILE];
  }

  async loadFirstPage(generation = ++this.pageGeneration) {
    this.retireBrowseOperations();
    this.startLoading("Loading rows…");
    await this.patch();
    if (this.destroyed || generation !== this.pageGeneration) return;
    try {
      const page = await this.requestPage("first", null, generation);
      if (generation !== this.pageGeneration) return;
      this.currentPage = page;
      this.previousPage = null;
      this.nextPage = null;
      this.stopLoading();
      this.dataKey += 1;
      if (page) this.updatePageStatus();
      else this.status = "No rows";
      await this.patch();
      this.prefetch("next", generation);
    } catch (error) {
      if (generation !== this.pageGeneration) return;
      const displayed = this.transitionSnapshot;
      if (displayed?.currentPage && displayed.currentPage === this.currentPage) {
        // A failed filter or sort leaves the old rows on screen. Restore
        // their criteria without reviving pending tile reads from that page.
        const restore = (value) => value && { ...value, generation, pendingTiles: new Map() };
        Object.assign(this, displayed, {
          dataKey: this.dataKey + 1,
          currentPage: restore(displayed.currentPage),
          previousPage: restore(displayed.previousPage),
          nextPage: restore(displayed.nextPage),
        });
      }
      this.setError(error);
    }
  }

  async adjacentPage(direction, generation) {
    const current = this.currentPage;
    const next = direction === "next";
    const boundary = next ? "after" : "before";
    while (
      current &&
      !this.destroyed &&
      generation === this.pageGeneration &&
      this.currentPage === current
    ) {
      const cached = next ? this.nextPage : this.previousPage;
      if (cached) return cached;
      if (!(next ? current.hasNext : current.hasPrevious)) return null;
      const cursor = current[boundary];
      const page = await this.requestPage(direction, cursor, generation);
      // Another column tile may have shortened this page during the read.
      if (current[boundary] === cursor) return page;
    }
    return null;
  }

  async prefetch(direction, generation = this.pageGeneration) {
    const current = this.currentPage;
    const slot = direction === "next" ? "nextPage" : "previousPage";
    if (this[slot]) return;
    try {
      const page = await this.adjacentPage(direction, generation);
      if (!page || this[slot] || current !== this.currentPage || generation !== this.pageGeneration)
        return;
      this[slot] = page;
      this.dataKey += 1;
      this.patch();
    } catch {
      // Prefetch is opportunistic. A foreground navigation reports its own error.
    }
  }

  next(request) {
    return this.turnPage("next", request);
  }

  previous(request) {
    return this.turnPage("previous", request);
  }

  async turnPage(direction, request) {
    const forward = direction === "next";
    if (this.browseBusy || !(forward ? this.currentPage?.hasNext : this.currentPage?.hasPrevious))
      return;
    const generation = this.pageGeneration;
    this.startLoading("Loading rows…");
    await this.patch();
    try {
      const page = await this.adjacentPage(direction, generation);
      if (this.destroyed || generation !== this.pageGeneration) return;
      if (page) {
        this.previousPage = forward ? this.currentPage : null;
        this.nextPage = forward ? null : this.currentPage;
        this.currentPage = page;
      }
      this.stopLoading();
      this.dataKey += 1;
      // Pager buttons reveal the requested page. Scroll and keyboard requests
      // from CanvasGrid retain the viewport or the pending keyboard target.
      if (page && !request) this.pagerKey = this.dataKey;
      this.updatePageStatus();
      await this.patch();
      this.prefetch(direction, generation);
    } catch (error) {
      if (generation === this.pageGeneration) this.setError(error);
    }
  }

  updatePageStatus() {
    const page = this.currentPage;
    if (!page) return;
    const start = BigInt(page.before?.offset || 0) + 1n;
    const end = start + BigInt(Math.max(0, page.rows.length - 1));
    const warnings = [];
    if (!page.stable) warnings.push("unstable offset pagination");
    if (page.degraded) warnings.push("degraded cursor");
    if (page.planFlags?.scan) warnings.push("full scan");
    if (page.planFlags?.tempSort) warnings.push("temporary sort");
    const extent = this.totalRows != null ? ` of ${this.totalRows}` : page.hasNext ? ", more" : "";
    this.status = page.rows.length
      ? `Rows ${start}–${end}${extent}${warnings.length ? ` · ${warnings.join(" · ")}` : ""}`
      : "No rows";
  }

  announceActiveRow(active) {
    if (this.destroyed || this.browseBusy) return;
    const absoluteRow = active?.row;
    if (!Number.isInteger(absoluteRow) || absoluteRow < 0) return;
    const logical = BigInt(absoluteRow) + 1n;
    const status = `Row ${logical}${this.totalRows == null ? "" : ` of ${this.totalRows}`}`;
    if (status === this.status) return;
    this.status = status;
    this.refs.statusText?.update({ text: status, loading: this.loadingVisible });
  }

  async applyFilter() {
    if (this.destroyed || this.browseBusy) return;
    if (this.filterColumnId === "") {
      const { ownerDocument } = this.element;
      const generation = ++this.filterFocusGeneration;
      const canFocus = () =>
        !this.destroyed &&
        !this.browseBusy &&
        this.filterFocusGeneration === generation &&
        this.mode === "data" &&
        this.filterColumnId === "" &&
        this.element.isConnected &&
        this.element.ownerDocument === ownerDocument;
      this.status = "Choose a filter column before applying the filter.";
      await this.patch();
      if (canFocus()) {
        this.filterFocusFrame.schedule(ownerDocument.defaultView, () => {
          if (canFocus()) this.refs.filterColumn?.focus({ preventScroll: true });
        });
      }
      return;
    }
    this.cancelFilterFocus();
    const columnId = Number(this.filterColumnId);
    const op = this.filterOperator;
    if (!Number.isInteger(columnId) || !op || this.filters.length >= 8) return;
    const filter = { columnId, op };
    if (op !== "is-null" && op !== "not-null") filter.value = scalarFromInput(this.filterValue);
    this.preserveVisibleTable();
    this.filters = [...this.filters, filter];
    this.filterValue = "";
    this.totalRows = null;
    await this.loadFirstPage(++this.pageGeneration);
  }

  cancelFilterFocus() {
    this.filterFocusGeneration++;
    this.filterFocusFrame.cancel();
  }

  async removeFilter(index) {
    if (this.browseBusy) return;
    this.preserveVisibleTable();
    this.filters = this.filters.filter((_, current) => current !== index);
    this.totalRows = null;
    await this.loadFirstPage(++this.pageGeneration);
  }

  async changeSort(columnId, direction) {
    if (this.browseBusy) return;
    const id = Number(columnId);
    const hasColumn = columnId !== "" && Number.isInteger(id);
    const normalizedDirection =
      hasColumn && ["asc", "desc"].includes(direction) ? direction : "none";
    const nextSort =
      hasColumn && normalizedDirection !== "none"
        ? { columnId: id, direction: normalizedDirection }
        : null;
    const unchanged =
      this.sort?.columnId === nextSort?.columnId && this.sort?.direction === nextSort?.direction;
    if (!unchanged) this.preserveVisibleTable();
    this.sortColumnId = hasColumn ? id : "";
    this.sortDirection = normalizedDirection;
    this.sort = nextSort;
    if (unchanged) {
      await this.patch();
      return;
    }
    await this.loadFirstPage(++this.pageGeneration);
  }

  async cycleSort(column) {
    const id = column?.id ?? column?.key;
    const current = this.sort?.columnId === id ? this.sort.direction : null;
    const direction = current === null ? "asc" : current === "asc" ? "desc" : null;
    await this.changeSort(id, direction);
  }

  async requestGridSort(column, { direction = "cycle" } = {}) {
    if (direction === "cycle") return this.cycleSort(column);
    const id = column?.id ?? column?.key;
    const sqliteDirection =
      direction === "ascending" ? "asc" : direction === "descending" ? "desc" : null;
    return this.changeSort(id, sqliteDirection);
  }

  async countRows({ goToEnd = false } = {}) {
    if (this.destroyed || !this.description || this.counting || this.browseBusy) return;
    const request = { generation: this.pageGeneration };
    this.countRequest = request;
    const isCurrent = () =>
      !this.destroyed &&
      this.countRequest === request &&
      request.generation === this.pageGeneration;
    this.error = null;
    this.counting = true;
    this.status = "Counting rows…";
    await this.patch();
    if (!isCurrent()) return;
    try {
      const result = await this.client.runCount({
        source: { schema: "main", name: this.selectedName },
        filters: this.filters,
      });
      if (!isCurrent()) return;
      this.totalRows = result.count;
      if (goToEnd) {
        const generation = ++this.pageGeneration;
        request.generation = generation;
        const last = await this.requestPage("last", null, generation, result.count);
        if (!isCurrent()) return;
        this.currentPage = last;
        this.previousPage = null;
        this.nextPage = null;
        this.prefetch("previous", generation);
      }
      this.dataKey += 1;
      this.updatePageStatus();
    } catch (error) {
      if (!isCurrent()) return;
      if (error.code === "CANCELLED") this.status = "Count cancelled.";
      else this.setError(error);
    } finally {
      if (this.countRequest === request) {
        this.countRequest = null;
        this.counting = false;
        await this.patch();
      }
    }
  }

  retireBrowseOperations() {
    for (const page of [this.previousPage, this.currentPage, this.nextPage]) {
      if (!page) continue;
      for (const entry of page.pendingTiles.values()) this.client.cancelQueued(entry);
    }
    const count = this.countRequest;
    this.countRequest = null;
    this.cellRequest = null;
    this.counting = false;
    if (count) this.client.cancelCount();
  }

  setMode(mode) {
    return this.showMode(mode, mode === "data" ? "grid" : mode === "query" ? "query" : null);
  }

  async showMode(mode, focus) {
    if (this.destroyed) return;
    this.cancelFilterFocus();
    const request = (this.modeFocus = {});
    this.mode = mode;
    await this.patch();
    if (this.modeFocus !== request) return;
    this.modeFocus = null;
    // A previous Etch completion must not reopen an old section or focus
    // its editor after switching tabs. The requested controls are mounted.
    if (this.destroyed || mode !== this.mode || !this.element.isConnected) return;
    if (focus === "query") this.refs.queryEditor?.focus();
    if (focus === "schema") this.refs.sidebar?.focus({ preventScroll: true });
    if (focus === "grid") {
      const grid = mode === "query" ? this.refs.queryGrid : this.refs.dataGrid;
      grid?.focus();
    }
  }

  get queryPreparation() {
    return this.queryRequest?.preparing ? this.queryRequest : null;
  }

  get queryRunning() {
    return Boolean(this.queryRequest && !this.queryRequest.preparing);
  }

  get canCancel() {
    return Boolean(this.queryRequest || this.counting);
  }

  executeQuery() {
    if (this.destroyed) return;
    if (!this.refs.queryEditor) {
      this.mode = "query";
      this.patch().then(() => this.executeQuery());
      return;
    }
    this.mode = "query";
    const previous = this.queryRequest;
    const request = {
      controller: new AbortController(),
      preparing: true,
      previousStatus: previous?.previousStatus ?? this.status,
      published: false,
    };
    this.queryRequest = request;
    previous?.controller.abort();
    if (previous && !previous.preparing) this.client.cancelQuery();
    this.queryError = null;
    this.refs.queryGrid?.holdResult(true);
    const complete = (sql) => {
      if (this.destroyed || this.queryRequest !== request) return;
      try {
        this.executePreparedQuery(sql.trim(), request);
      } catch (error) {
        this.failQuery(request, error);
      }
    };
    try {
      const planned = this.refs.queryEditor.getStatementSource({
        signal: request.controller.signal,
      });
      if (planned?.then) {
        this.status = "Preparing query…";
        this.patch();
        return waitWithSignal(
          planned.then(complete, (error) => this.failQuery(request, error)),
          request.controller.signal,
          () => undefined,
        );
      }
      return complete(planned);
    } catch (error) {
      this.failQuery(request, error);
    }
  }

  executePreparedQuery(sql, request) {
    if (!sql) {
      this.queryRequest = null;
      this.queryStale = this.queryColumns.length > 0;
      this.status = "Select a query or place the cursor inside one.";
      this.patch();
      return;
    }
    if (this.countRequest) {
      this.countRequest = null;
      this.counting = false;
      this.client.cancelCount();
      request.previousStatus = "";
    }
    this.error = null;
    request.preparing = false;
    request.startedAt = Date.now();
    this.status = "Running query…";
    this.patch();
    this.client.runQuery(sql, (event) => this.handleQueryEvent(request, event));
  }

  failQuery(request, error) {
    if (this.destroyed || this.queryRequest !== request) return;
    this.queryRequest = null;
    this.queryStale = this.queryColumns.length > 0;
    if (error?.name === "AbortError" || error?.code === "CANCELLED") {
      this.queryError = null;
      this.status = "Query cancelled.";
    } else {
      this.queryError = {
        code: error?.code || "SQLITE_ERROR",
        message: error?.message || String(error),
      };
      this.status = request.published
        ? `${this.queryRows.length} partial rows`
        : request.previousStatus;
    }
    this.patch();
  }

  handleQueryEvent(request, event) {
    if (!event || this.destroyed || this.queryRequest !== request) return;
    if (event.type === "start") {
      request.columns = event.columns || [];
      return;
    }
    if (event.type === "error") return this.failQuery(request, event.error || event);
    if (event.type !== "done" && !(event.type === "chunk" && event.rows?.length)) return;

    // Publish the new headers together with the first rows, or with a
    // successful empty result. Never append a new stream to the old table.
    if (!request.published) {
      this.queryColumns = request.columns ?? [];
      this.queryRows = [];
      this.queryCellDetail = null;
      this.queryStale = false;
      request.published = true;
      this.queryDataKey++;
    }
    if (event.type === "chunk") {
      this.queryRows.push(...event.rows);
      this.status = `${this.queryRows.length} query rows…`;
    } else {
      this.queryRequest = null;
      this.queryStale = Boolean(event.databaseChangedDuringRun);
      const suffix = event.truncated ? ` · truncated by ${event.truncated}` : "";
      this.status = `${event.rows ?? this.queryRows.length} rows · ${event.elapsedMs ?? Date.now() - request.startedAt} ms${suffix}${this.queryStale ? " · database changed" : ""}`;
    }
    this.patch();
  }

  cancelQuery() {
    const request = this.queryRequest;
    this.queryRequest = null;
    request?.controller.abort();
    const queryCancelled = this.client.cancelQuery() || Boolean(request);
    const countCancelled = this.client.cancelCount() || Boolean(this.countRequest);
    if (!queryCancelled && !countCancelled) return;
    this.countRequest = null;
    this.counting = false;
    if (queryCancelled) {
      this.queryError = null;
      this.queryStale = this.queryColumns.length > 0;
    }
    this.status = "Operation cancelled.";
    this.patch();
  }

  async showCell({ columnDefinition, record }) {
    // CanvasGrid resolves the row asynchronously. A later table can have
    // the same row key but never owns that record.
    if (
      this.destroyed ||
      this.browseBusy ||
      !record?.rowKey ||
      !this.description ||
      !this.refs.dataGrid.windowRows.includes(record)
    )
      return;
    const request = { generation: this.pageGeneration };
    this.cellRequest = request;
    const isCurrent = () =>
      !this.destroyed && this.cellRequest === request && request.generation === this.pageGeneration;
    try {
      const detail = await this.client.request("cell", {
        source: { schema: "main", name: this.selectedName },
        rowKey: record.rowKey,
        columnId: columnDefinition.key,
      });
      if (!isCurrent()) return;
      this.cellDetail = detail;
      await this.patch();
    } catch (error) {
      if (isCurrent()) this.setError(error);
    }
  }

  showQueryCell({ value }) {
    if (this.queryRequest && !this.queryRequest.published) return;
    this.queryCellDetail = detailFromQueryCell(value);
    this.patch();
  }

  closeCellDetail() {
    this.cellRequest = null;
    this.cellDetail = null;
    if (this.transitionSnapshot) this.transitionSnapshot.cellDetail = null;
    this.patch();
  }

  closeQueryCellDetail() {
    this.queryCellDetail = null;
    this.patch();
  }

  renderCellDetail(detail, onClose) {
    if (!detail) return null;
    return dom(
      "div",
      { className: "sqlite-view-cell-detail" },
      dom("pre", { className: "sqlite-view-cell-detail-value" }, formatDetail(detail)),
      dom("button", {
        type: "button",
        className: `btn btn-xs icon ${lumine.icons.classNameFor("x")} sqlite-view-cell-detail-close native-key-bindings`,
        attributes: { "aria-label": "Close cell detail" },
        title: "Close cell detail",
        onClick: onClose,
      }),
    );
  }

  async refresh() {
    this.pageGeneration += 1;
    if (this.queryRows.length) this.queryStale = true;
    this.client.restart(this.props.model.getPath());
    await this.loadCatalog();
  }

  handleDatabaseChange(change) {
    this.queryStale = this.queryRows.length > 0;
    this.loadCatalog(
      change.schemaChanged ? "Schema changed; refreshing…" : "Database changed; refreshing…",
    );
  }

  handleClientFailure(error) {
    if (error.code === "FILE_REPLACED") {
      if (this.queryRows.length) this.queryStale = true;
      this.client.restart(this.props.model.getPath());
      this.loadCatalog("Database replaced; refreshing…");
    } else if (error.code === "FILE_DELETED" || error.code === "FILE_NOT_FOUND") {
      this.handleFileDeleted();
    } else {
      this.setError(error);
    }
  }

  handleExternalChange() {
    this.client.request("check-version").catch((error) => {
      if (!["STALE_REVISION", "RESTARTED"].includes(error.code)) this.setError(error);
    });
  }

  handleFileDeleted() {
    this.retireBrowseOperations();
    this.pageGeneration += 1;
    if (this.queryRows.length) this.queryStale = true;
    this.fileAvailable = false;
    this.client.suspend();
    this.stopLoading();
    this.error = {
      code: "FILE_DELETED",
      message: "The database file was deleted. Waiting for it to reappear.",
    };
    this.status = "Database file missing";
    this.patch();
  }

  handleFileAvailable() {
    this.fileAvailable = true;
    this.error = null;
    this.client.restart(this.props.model.getPath());
    this.loadCatalog();
  }

  handleFileRenamed(newPath) {
    this.fileAvailable = true;
    this.client.restart(newPath);
    this.loadCatalog();
  }

  isSelectedInPane() {
    const { model } = this.props;
    return lumine.workspace.paneForItem(model)?.getActiveItem() === model;
  }

  suspendIfHidden() {
    clearTimeout(this.suspendTimer);
    this.suspendTimer = null;
    if (!this.destroyed && !this.isSelectedInPane()) this.client.suspend();
  }

  retireInteractions() {
    this.modeFocus = null;
    this.stopSidebarResize();
    this.cancelFilterFocus();
    // A retained pane keeps its dimensions. The grid's resize observer
    // won't see a zero size and a column grip need not have keyboard focus.
    this.refs.dataGrid?.finishPointerGesture();
    this.refs.queryGrid?.finishPointerGesture();
  }

  handleActiveItem(item) {
    if (this.destroyed) return;
    if (item === this.props.model) {
      clearTimeout(this.suspendTimer);
      this.suspendTimer = null;
      if (!this.fileAvailable) return;
      if (this.client.resume()) this.loadCatalog();
      return;
    }
    this.retireInteractions();
    // Moving between other tabs must not keep this database awake.
    if (this.suspendTimer == null && this.client.task)
      this.suspendTimer = setTimeout(() => this.suspendIfHidden(), 30_000);
  }

  setError(error) {
    if (!this.fileAvailable && ["SUSPENDED", "RESTARTED", "DESTROYED"].includes(error?.code)) {
      return;
    }
    this.stopLoading();
    this.error = { code: error?.code || "SQLITE_ERROR", message: error?.message || String(error) };
    this.status = this.error.message;
    this.patch();
  }

  getSerializableState() {
    const display = this.getDisplayState();
    const grid = this.refs.dataGrid;
    const widths = grid?.getColumnWidths();
    if (
      Array.isArray(widths) &&
      grid.props.tableName === display.selectedName &&
      display.description?.columns
    ) {
      this.columnWidths = {
        ...this.columnWidths,
        [display.selectedName]: Object.fromEntries(
          display.description.columns.map((column, index) => [column.id, widths[index]]),
        ),
      };
    }
    return {
      selectedObject: display.selectedName,
      mode: this.mode,
      ...(this.queryText.length <= 65536
        ? {
            queryText:
              typeof this.queryText === "string" ? this.queryText : this.queryText.toString(),
          }
        : { queryTextSnapshot: TextBuffer.createTextSnapshot(this.queryText) }),
      sort: display.sort,
      filters: display.filters,
      columnWidths: this.columnWidths,
      sidebarWidth: this.sidebarWidth,
      showSystem: this.showSystem,
    };
  }

  capturePaneViewState() {
    const display = this.getDisplayState();
    const page = (value) =>
      value && {
        ...value,
        pendingTiles: new Map(),
        loadedTiles: new Map(value.loadedTiles),
      };
    return {
      collapsedGroups: [...this.collapsedGroups],
      queryColumns: this.queryColumns,
      queryRows: this.queryRows,
      queryCellDetail: this.queryCellDetail,
      queryError: this.queryError,
      status: this.status,
      queryRunning: Boolean(this.queryRequest),
      queryStale: !!this.queryStale || Boolean(this.queryRequest),
      description: display.description,
      currentPage: page(display.currentPage),
      previousPage: page(display.previousPage),
      nextPage: page(display.nextPage),
      totalRows: display.totalRows,
      visibleColumns: display.visibleColumns,
      dataGrid: this.refs.dataGrid?.captureState(),
      queryGrid: this.refs.queryGrid?.captureState(),
      sidebarScrollTop: this.refs.sidebar?.scrollTop,
    };
  }

  async restoreCopiedPresentation() {
    const state = this.pendingCopyState;
    if (!state) return;
    this.pendingCopyState = null;
    if (state.currentPage && state.description?.name === this.description?.name) {
      const revision = this.currentPage?.before?.revision;
      this.retireBrowseOperations();
      this.pageGeneration++;
      for (const page of [state.previousPage, state.currentPage, state.nextPage].filter(Boolean)) {
        page.generation = this.pageGeneration;
        this.tileClock = Math.max(this.tileClock, ...page.loadedTiles.values());
        for (const cursor of [page.before, page.after, page.request?.cursor].filter(Boolean))
          cursor.revision = revision;
      }
      this.description = state.description;
      this.currentPage = state.currentPage;
      this.previousPage = state.previousPage;
      this.nextPage = state.nextPage;
      this.totalRows = state.totalRows;
      this.visibleColumns = state.visibleColumns;
      this.updatePageStatus();
      this.dataKey++;
    }
    if (this.mode === "query")
      this.status = state.queryRunning ? `${this.queryRows.length} query rows` : state.status;
    await this.patch();
    if (this.destroyed) return;
    this.refs.dataGrid?.restoreState(state.dataGrid);
    this.refs.queryGrid?.restoreState(state.queryGrid);
    if (this.refs.sidebar && state.sidebarScrollTop != null)
      this.refs.sidebar.scrollTop = state.sidebarScrollTop;
  }

  getDefaultFocusTarget() {
    if (this.mode === "query") {
      return this.refs.queryEditor?.editor?.element || this.refs.queryGrid?.element || this.element;
    }
    return this.refs.sidebar || this.refs.dataGrid?.element || this.element;
  }

  focusSchema() {
    if (this.mode === "query" || this.modeFocus)
      return this.showMode(this.mode === "query" ? "data" : this.mode, "schema");
    this.refs.sidebar?.focus({ preventScroll: true });
    return Promise.resolve();
  }

  focusQuery() {
    if (this.mode !== "query" || this.modeFocus) return this.showMode("query", "query");
    this.refs.queryEditor?.focus();
  }

  focusGrid() {
    return this.showMode(this.mode === "structure" ? "data" : this.mode, "grid");
  }

  startSidebarResize(event) {
    if (
      event.button !== 0 ||
      this.resizingSidebar ||
      this.destroyed ||
      this.mode === "query" ||
      !this.element.isConnected
    )
      return;
    event.preventDefault();
    this.resizingSidebar = true;
    this.sidebarDrag = lumine.workspace.beginLayoutDrag();
    this.resizeWindow = this.element.ownerDocument.defaultView;
    this.resizeWindow.addEventListener("mousemove", this.resizeSidebar, true);
    this.resizeWindow.addEventListener("mouseup", this.stopSidebarResize, true);
    this.resizeWindow.addEventListener("blur", this.stopSidebarResize);
  }

  resizeSidebar = (event) => {
    if (!this.resizingSidebar) return;
    if (!(event.buttons & 1)) return this.stopSidebarResize();
    this.resizeClientX = event.clientX;
    this.sidebarResizeFrame.schedule(this.resizeWindow, this.flushSidebarResize);
  };

  flushSidebarResize = () => {
    const x = this.resizeClientX;
    this.resizeClientX = null;
    if (x == null || this.destroyed || this.mode === "query" || !this.refs.layout?.isConnected)
      return;
    const { left, width } = this.refs.layout.getBoundingClientRect();
    if (width > 0) this.setSidebarWidth(x - left);
  };

  stopSidebarResize = (event) => {
    if (!this.resizingSidebar) return;
    if (event?.type === "mouseup" && event.button !== 0) return;
    const drag = this.sidebarDrag;
    this.sidebarDrag = null;
    this.resizingSidebar = false;
    this.resizeWindow.removeEventListener("mousemove", this.resizeSidebar, true);
    this.resizeWindow.removeEventListener("mouseup", this.stopSidebarResize, true);
    this.resizeWindow.removeEventListener("blur", this.stopSidebarResize);
    this.resizeWindow = null;
    this.sidebarResizeFrame.cancel();
    if (event?.type === "mouseup") this.resizeClientX = event.clientX;
    try {
      this.flushSidebarResize();
    } finally {
      drag.dispose();
    }
  };

  setSidebarWidth(width) {
    const maximum = Math.min(600, Math.floor((this.refs.layout?.clientWidth || 1200) / 2));
    if (maximum < 180) return;
    const next = Math.round(Math.min(maximum, Math.max(180, width)));
    if (next === this.sidebarWidth) return;
    this.sidebarWidth = next;
    // Both values are read by render() as well. A drag or a key repeat
    // only changes the splitter, without rebuilding the schema and results.
    this.refs.layout?.style.setProperty("--sqlite-view-sidebar-width", `${this.sidebarWidth}px`);
    this.refs.sidebarResizer?.setAttribute("aria-valuenow", String(this.sidebarWidth));
  }

  resizeSidebarWithKeyboard(event) {
    if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    const width = Math.min(this.sidebarWidth, this.sidebarMaximum);
    this.setSidebarWidth(width + (event.key === "ArrowLeft" ? -16 : 16));
    event.preventDefault();
  }

  renderSidebar() {
    const { selectedName } = this.getDisplayState();
    // Scroll and selection updates only change the status or grid. Etch
    // skips a whole unchanged subtree when passed the same virtual node.
    const inputs = [
      this.catalog,
      selectedName,
      this.mode === "query",
      this.showSystem,
      ...this.collapsedGroups,
    ];
    if (
      this.sidebarInputs?.length === inputs.length &&
      inputs.every((value, index) => value === this.sidebarInputs[index])
    )
      return this.sidebarNode;
    const groups = groupObjects(this.catalog?.objects || []);
    const node = dom(
      "aside",
      { className: `sqlite-view-sidebar ${this.mode === "query" ? "is-hidden" : ""}` },
      dom(
        "div",
        { className: "sqlite-view-sidebar-header", ref: "sidebarHeader" },
        dom("strong", null, "Schema"),
        dom(
          "label",
          { title: "Show SQLite system and shadow objects" },
          dom("input", {
            type: "checkbox",
            attributes: { "aria-label": "Show SQLite system and shadow objects" },
            checked: this.showSystem,
            onChange: (event) => {
              this.showSystem = event.target.checked;
              this.loadCatalog();
            },
          }),
        ),
      ),
      dom(
        "div",
        {
          className: "sqlite-view-object-list",
          attributes: { "data-scroll-wheel": "", "data-scrollbar-kind": "panel" },
          role: "tree",
          tabIndex: "0",
          ref: "sidebar",
        },
        groups.map(([label, objects]) =>
          dom(
            "div",
            { className: "sqlite-view-object-group", role: "group" },
            dom(
              "div",
              {
                className: "sqlite-view-object-group-title",
                role: "treeitem",
                tabIndex: "-1",
                attributes: {
                  "data-group": label,
                  "aria-expanded": this.collapsedGroups.has(label) ? "false" : "true",
                },
              },
              label,
            ),
            this.collapsedGroups.has(label)
              ? null
              : objects.map((object) =>
                  dom(
                    "button",
                    {
                      type: "button",
                      className: `sqlite-view-object ${object.name === selectedName ? "selected" : ""}`,
                      role: "treeitem",
                      tabIndex: "-1",
                      attributes: {
                        "data-object": object.name,
                        "aria-selected": object.name === selectedName ? "true" : "false",
                      },
                      onClick: () => this.selectObject(object.name),
                    },
                    dom("span", null, object.name),
                    object.estimatedRows ? dom("small", null, "≈", object.estimatedRows) : null,
                  ),
                ),
          ),
        ),
      ),
    );
    this.sidebarInputs = inputs;
    this.sidebarNode = node;
    return node;
  }

  get toolbarModes() {
    return MODES;
  }

  get toolbarObjectName() {
    return (this.transitionSnapshot ?? this).selectedName || "No object selected";
  }

  renderToolbar() {
    return dom(
      "header",
      { className: "sqlite-view-toolbar" },
      dom(
        "div",
        { className: "btn-group" },
        MODES.map(([id, label, icon]) =>
          dom(
            "button",
            {
              key: id,
              type: "button",
              className: `btn icon ${lumine.icons.classNameFor(icon)} ${this.mode === id ? "selected" : ""}`,
              onClick: () => this.setMode(id),
            },
            label,
          ),
        ),
      ),
      dom(
        "span",
        { className: `sqlite-view-current-object ${this.mode === "query" ? "is-hidden" : ""}` },
        this.toolbarObjectName,
      ),
      dom(
        "button",
        {
          type: "button",
          className: `btn icon ${lumine.icons.classNameFor("sync")} sqlite-view-refresh`,
          title: "Refresh",
          onClick: () => this.refresh(),
        },
        "Refresh",
      ),
    );
  }

  renderData() {
    const display = this.getDisplayState();
    const columns = display.description?.columns || [];
    const page = display.currentPage;
    const pages = [display.previousPage, page, display.nextPage].filter(Boolean);
    const rows = pages.flatMap((entry) =>
      entry.rows.map((row) => attachRowKey(row.cells, row.rowKey)),
    );
    const firstPage = pages[0];
    const lastPage = pages.at(-1);
    return dom(
      "section",
      { className: `sqlite-view-data ${this.mode === "data" ? "" : "is-hidden"}` },
      dom(
        "div",
        { className: "sqlite-view-data-controls", ref: "dataControls" },
        dom(SelectBox, {
          ref: "sortColumn",
          ariaLabel: "Sort column",
          value: display.sortColumnId,
          disabled: this.loading,
          onDidChange: ({ value }) => this.changeSort(value, this.sortDirection),
          items: [
            { value: "", label: "Sort column…" },
            ...columns.map((column) => ({ value: column.id, label: column.name })),
          ],
        }),
        dom(SelectBox, {
          ref: "sortDirection",
          ariaLabel: "Sort direction",
          value: display.sortDirection,
          disabled: this.loading || display.sortColumnId === "",
          onDidChange: ({ value }) => this.changeSort(this.sortColumnId, value),
          items: [
            { value: "none", label: "Unsorted" },
            { value: "asc", label: "Ascending" },
            { value: "desc", label: "Descending" },
          ],
        }),
        dom(SelectBox, {
          ref: "filterColumn",
          ariaLabel: "Filter column",
          disabled: this.loading,
          value: display.filterColumnId,
          onDidChange: ({ value }) => {
            if (this.browseBusy) return;
            this.filterColumnId = value;
            this.patch();
          },
          items: [
            { value: "", label: "Filter column…" },
            ...columns.map((column) => ({ value: column.id, label: column.name })),
          ],
        }),
        dom(SelectBox, {
          ref: "filterOperator",
          ariaLabel: "Filter operator",
          disabled: this.loading,
          value: display.filterOperator,
          onDidChange: ({ value }) => {
            if (this.browseBusy) return;
            this.filterOperator = value;
            this.patch();
          },
          items: [
            ["eq", "="],
            ["ne", "≠"],
            ["lt", "<"],
            ["lte", "≤"],
            ["gt", ">"],
            ["gte", "≥"],
            ["is-null", "is NULL"],
            ["not-null", "not NULL"],
            ["contains", "contains"],
            ["starts-with", "starts with"],
          ].map(([value, label]) => ({ value, label })),
        }),
        dom("input", {
          ref: "filterValue",
          className: "native-key-bindings",
          type: "text",
          placeholder: "Value",
          attributes: { "aria-label": "Filter value" },
          value: display.filterValue,
          disabled: this.loading || ["is-null", "not-null"].includes(display.filterOperator),
          onInput: (event) => {
            if (this.browseBusy) return;
            this.filterValue = event.target.value;
          },
          onKeyDown: (event) => event.key === "Enter" && this.applyFilter(),
        }),
        dom(
          "button",
          {
            ref: "applyFilter",
            type: "button",
            className: "btn",
            title: display.filterColumnId === "" ? "Choose a filter column first" : "Apply filter",
            onClick: () => this.applyFilter(),
            disabled: this.loading || display.filters.length >= 8,
          },
          "Apply",
        ),
        dom(
          "button",
          {
            type: "button",
            className: "btn",
            onClick: () => this.countRows(),
            disabled: this.loading || this.counting,
          },
          "Count",
        ),
        this.counting
          ? dom(
              "button",
              { type: "button", className: "btn", onClick: () => this.cancelQuery() },
              "Stop",
            )
          : null,
        this.counting
          ? dom("span", { className: "sqlite-view-row-count" }, "Counting…")
          : display.totalRows != null
            ? dom(
                "span",
                { className: "sqlite-view-row-count" },
                display.totalRows,
                " ",
                display.totalRows === "1" ? "row" : "rows",
              )
            : null,
      ),
      display.filters.length
        ? dom(
            "div",
            { className: "sqlite-view-filters" },
            display.filters.map((filter, index) =>
              dom(
                "button",
                {
                  type: "button",
                  className: "sqlite-view-filter",
                  onClick: () => this.removeFilter(index),
                  title: "Remove filter",
                  disabled: this.loading,
                },
                columnName(columns, filter.columnId),
                " ",
                filter.op,
                " ",
                filter.value ? formatScalar(filter.value) : "",
                " ×",
              ),
            ),
          )
        : null,
      dom(SQLiteCanvasGrid, {
        ref: "dataGrid",
        tableName: display.selectedName,
        dataKey: `data:${display.dataKey}`,
        columns: sqliteColumns(
          columns,
          this.columnWidths[display.selectedName] || {},
          display.sort,
        ),
        rows: rows,
        baseRow: Number(firstPage?.before?.offset || 0),
        pageTarget: this.pagerKey === display.dataKey ? Number(page.before.offset) : null,
        totalRows: display.totalRows == null ? null : Number(display.totalRows),
        hasPrevious: Boolean(firstPage?.hasPrevious),
        hasNext: Boolean(lastPage?.hasNext),
        ariaLabel: `Rows from ${display.selectedName || "SQLite object"}`,
        loading: this.loading,
        onNeedPrevious: (request) => this.previous(request),
        onNeedNext: (request) => this.next(request),
        onRequestEnd: () => this.countRows({ goToEnd: true }),
        onSort: (column, _index, request) => this.requestGridSort(column, request),
        onConfirm: (cell) => this.showCell(cell),
        onError: (error) => {
          if (error !== STALE_GRID_READ && !this.browseBusy) this.setError(error);
        },
        onSelectionChange: (_selections, active) => this.announceActiveRow(active),
        onVisibleColumnsChange: (range) => this.handleVisibleColumns(range),
        resolveCell: (context) => this.resolveGridCell(context),
      }),
      dom(
        "div",
        { className: "sqlite-view-pager" },
        dom(
          "button",
          {
            type: "button",
            className: "btn",
            disabled: !page?.hasPrevious || this.loading,
            onClick: () => this.previous(),
          },
          "Previous",
        ),
        dom(
          "button",
          {
            type: "button",
            className: "btn",
            disabled: !page?.hasNext || this.loading,
            onClick: () => this.next(),
          },
          "Next",
        ),
      ),
      this.renderCellDetail(display.cellDetail, () => this.closeCellDetail()),
    );
  }

  renderStructure() {
    const description = this.getDisplayState().description;
    return dom(
      "section",
      {
        attributes: { "data-scroll-wheel": "" },
        className: `sqlite-view-structure ${this.mode === "structure" ? "" : "is-hidden"}`,
      },
      description
        ? dom(
            "div",
            null,
            dom("h2", null, description.name),
            dom(
              "dl",
              null,
              dom("dt", null, "Type"),
              dom("dd", null, description.type),
              dom("dt", null, "Rows"),
              dom(
                "dd",
                null,
                description.estimatedRows ? `≈${description.estimatedRows}` : "Unknown",
              ),
              dom("dt", null, "Identity"),
              dom("dd", null, description.identity?.mode || "n/a"),
            ),
            description.columns?.length
              ? dom(
                  "table",
                  null,
                  dom(
                    "thead",
                    null,
                    dom(
                      "tr",
                      null,
                      dom("th", null, "Name"),
                      dom("th", null, "Type"),
                      dom("th", null, "PK"),
                      dom("th", null, "Nullable"),
                      dom("th", null, "Default"),
                      dom("th", null, "Storage"),
                    ),
                  ),
                  dom(
                    "tbody",
                    null,
                    description.columns.map((column) =>
                      dom(
                        "tr",
                        null,
                        dom("td", null, column.name),
                        dom("td", null, column.declaredType || "—"),
                        dom("td", null, column.primaryKey || ""),
                        dom("td", null, column.notNull ? "No" : "Yes"),
                        dom("td", null, column.defaultSql ?? ""),
                        dom("td", null, column.hidden),
                      ),
                    ),
                  ),
                )
              : null,
            description.indexes?.length ? dom("h3", null, "Indexes") : null,
            (description.indexes || []).map((index) => dom("pre", null, index.sql || index.name)),
            description.foreignKeys?.length ? dom("h3", null, "Foreign keys") : null,
            (description.foreignKeys || []).map((key) =>
              dom("div", null, key.from, " → ", key.table, ".", key.to),
            ),
            description.sql
              ? dom(
                  "pre",
                  { className: "sqlite-view-ddl" },
                  description.sql,
                  description.sqlTruncated ? "\n…" : "",
                )
              : null,
          )
        : dom("p", null, "Select a schema object."),
    );
  }

  renderQuery() {
    const holdResult = Boolean(this.queryRequest && !this.queryRequest.published);
    const previousResult = holdResult && this.queryColumns.length > 0;
    const feedback = this.queryError || previousResult || this.queryStale;
    return dom(
      "section",
      {
        className: `sqlite-view-query ${this.mode === "query" ? "" : "is-hidden"}`,
        ref: "queryPanel",
        attributes: { "aria-busy": String(Boolean(this.queryRequest)) },
      },
      dom(
        "div",
        { className: `sqlite-view-query-actions${feedback ? " has-feedback" : ""}` },
        dom(
          "button",
          {
            type: "button",
            className: `btn btn-primary icon ${lumine.icons.classNameFor("playback-play")}`,
            onClick: () => this.executeQuery(),
            disabled: this.queryRunning,
          },
          "Run",
        ),
        dom(
          "button",
          {
            type: "button",
            className: `btn icon ${lumine.icons.classNameFor("primitive-square")}`,
            onClick: () => this.cancelQuery(),
            disabled: !this.canCancel,
          },
          "Stop",
        ),
        this.queryError
          ? dom(
              "span",
              {
                className: "sqlite-view-query-error",
                role: "alert",
                title: `${this.queryError.code}: ${this.queryError.message}`,
              },
              dom("strong", null, this.queryError.code),
              " ",
              this.queryError.message,
            )
          : null,
        previousResult
          ? dom("span", { className: "text-warning" }, "Previous result")
          : this.queryStale
            ? dom("span", { className: "text-warning" }, "Result is stale")
            : null,
      ),
      dom(QueryEditor, {
        ref: "queryEditor",
        text: this.queryText,
        statementAt: statementAt,
        onDidChange: (text) => {
          this.queryText = text;
        },
      }),
      dom(SQLiteCanvasGrid, {
        ref: "queryGrid",
        dataKey: `query:${this.queryDataKey}:${this.queryRows.length}`,
        columns: sqliteColumns(this.queryColumns),
        rows: this.queryRows,
        bounded: true,
        baseRow: 0,
        totalRows: this.queryRows.length,
        hasPrevious: false,
        hasNext: false,
        ariaLabel: "SQLite query result",
        holdResult: holdResult,
        loading: Boolean(this.queryRequest),
        onConfirm: (cell) => this.showQueryCell(cell),
      }),
      this.renderCellDetail(this.queryCellDetail, () => this.closeQueryCellDetail()),
    );
  }

  render() {
    return dom(
      "div",
      { className: "sqlite-view-shell" },
      this.renderToolbar(),
      dom(
        "div",
        {
          className: `sqlite-view-layout ${this.mode === "query" ? "is-query-mode" : ""}`,
          ref: "layout",
          style: { "--sqlite-view-sidebar-width": `${this.sidebarWidth}px` },
        },
        this.renderSidebar(),
        dom("div", {
          className: `sqlite-view-sidebar-resizer ${this.mode === "query" ? "is-hidden" : ""}`,
          ref: "sidebarResizer",
          role: "separator",
          tabIndex: "0",
          attributes: {
            "aria-orientation": "vertical",
            "aria-valuemin": String(Math.min(180, this.sidebarMaximum)),
            "aria-valuemax": String(this.sidebarMaximum),
            "aria-valuenow": String(Math.min(this.sidebarWidth, this.sidebarMaximum)),
          },
          onMouseDown: (event) => this.startSidebarResize(event),
          onKeyDown: (event) => this.resizeSidebarWithKeyboard(event),
        }),
        dom(
          "main",
          { className: "sqlite-view-main" },
          this.error
            ? dom(
                "div",
                { className: "sqlite-view-error alert alert-error" },
                dom("strong", null, this.error.code),
                " ",
                this.error.message,
              )
            : null,
          this.renderData(),
          this.renderStructure(),
          this.renderQuery(),
        ),
      ),
      dom(
        "footer",
        { className: "sqlite-view-status", role: "status", attributes: { "aria-live": "polite" } },
        this.loadingVisible || this.queryRequest || this.counting
          ? dom("span", {
              className: "loading loading-spinner-tiny",
              attributes: this.loadingVisible ? { "data-loading-ready": "" } : {},
            })
          : null,
        dom(StatusText, { ref: "statusText", text: this.status, loading: this.loadingVisible }),
      ),
    );
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.breadcrumbControls?.dispose();
    this.queryRequest?.controller.abort();
    this.queryRequest = null;
    this.retireBrowseOperations();
    this.pageGeneration += 1;
    this.filterFocusFrame.dispose();
    clearTimeout(this.suspendTimer);
    this.stopLoading();
    this.stopSidebarResize();
    this.subscriptions.dispose();
    this.client.destroy();
    return etch.destroy(this);
  }
}

function isDataObject(object) {
  return ["table", "view", "virtual"].includes(object?.type);
}

function groupObjects(objects) {
  const groups = [
    ["Tables", []],
    ["Views", []],
    ["Indexes", []],
    ["Triggers", []],
  ];
  for (const object of objects) {
    if (object.type === "view") groups[1][1].push(object);
    else if (object.type === "index") groups[2][1].push(object);
    else if (object.type === "trigger") groups[3][1].push(object);
    else groups[0][1].push(object);
  }
  return groups.filter(([, values]) => values.length);
}

function scalarFromInput(value) {
  if (/^-?\d+$/.test(value)) return ["i", value];
  if (/^-?(?:\d+\.\d*|\d*\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return ["r", value];
  return ["t", value];
}

function formatScalar(value) {
  if (value == null) return "NULL";
  return value[1];
}

function attachRowKey(cells, rowKey) {
  cells.rowKey = rowKey;
  return cells;
}

function columnName(columns, id) {
  return columns.find((column) => column.id === id)?.name || `#${id}`;
}

function formatDetail(detail) {
  if (detail.type === "blob")
    return `<BLOB ${detail.byteLength} bytes>\n${detail.base64}${detail.truncated ? "\n…" : ""}`;
  if (detail.type === "blob-preview")
    return `<BLOB ${detail.byteLength} bytes>\n${detail.hex}${detail.truncated ? "\n…" : ""}`;
  const value = detail.type === "text" ? (detail.value ?? "") : formatScalar(detail.value);
  return `${value}${detail.truncated ? "\n…" : ""}`;
}

function detailFromQueryCell(value) {
  if (value == null) return { type: "null", value: null, truncated: false };
  if (!Array.isArray(value)) return { type: "text", value: String(value), truncated: false };
  if (value[0] === "t") {
    return { type: "text", value: value[1] ?? "", truncated: Boolean(value[2]) };
  }
  if (value[0] === "b") {
    const byteLength = Number(value[1]) || 0;
    const hex = value[2] || "";
    return {
      type: "blob-preview",
      byteLength,
      hex,
      truncated: byteLength > hex.length / 2,
    };
  }
  return { type: value[0] === "i" ? "integer" : "real", value, truncated: false };
}

module.exports = SQLiteViewComponent;
module.exports.SQLiteCanvasGrid = SQLiteCanvasGrid;
module.exports.formatCell = formatCell;
module.exports.scalarFromInput = scalarFromInput;
