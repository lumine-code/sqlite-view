# sqlite-view

Browse SQLite databases in a fast, keyboard-driven grid.

## Features

- **Database browsing**: opens `.sqlite`, `.sqlite3`, `.db`, and `.db3` files in a dedicated workspace tab.
- **Schema explorer**: lists tables, views, indexes, triggers, and columns, with a toggle for SQLite's internal objects.
- **Canvas grid**: draws only the visible rows and columns instead of building a DOM table.
- **Keyboard navigation**: moves and extends the active cell selection by cell, page, row, column, or table boundary.
- **Read-only queries**: runs `SELECT`, read-only `WITH`, `VALUES`, and `EXPLAIN QUERY PLAN` statements in an embedded query editor and lets long work be cancelled.
- **Bounded reads**: pages through results and keeps fixed row and visible-column caches around the viewport, independent of database size.
- **Clipboard export**: copies the selected cells as tab-separated text for pasting into a spreadsheet or text editor.

![Browse the samples table and query a SQLite database.](.github/demo.png)

## Installation

The Metadata panel shows the loaded database's encoding, application ID, user version and SQLite version without opening another database connection.

To install `sqlite-view` search for it in the Install pane of the Lumine settings, or run the command `lumine --install lumine-code/sqlite-view`.

## Breadcrumb controls

When [Breadcrumbs](https://github.com/lumine-code/breadcrumbs) is visible, the database toolbar occupies a second row below the file path. Choose **Data**, **Structure** or **Query** on the left. The first two modes show the selected object. Query adds **Run Query** and **Stop Query** beside **Refresh** on the right. Each pane acts on its own database and SQL selection.

Sorting, filters, query errors and result warnings stay beside the data. Hiding Breadcrumbs restores the local toolbar and query buttons without resetting the draft.

## Commands

Commands available in `.sqlite-view`:

- `sqlite-view:execute-query`: run the statement in the query editor,
- `sqlite-view:cancel-query`: interrupt the query that is currently running,
- `sqlite-view:refresh`: read the database schema and visible data again,
- `sqlite-view:focus-schema`: move focus to the schema explorer,
- `sqlite-view:focus-query`: move focus to the query editor,
- `sqlite-view:focus-grid`: move focus to the result grid.

## Usage

The package opens databases read-only. Browsing, sorting, filtering, and running a query never write to the file; statements that could modify the database are refused before they run.

Selecting a table or view loads its columns and the first page of rows, clearing the previous object's sort, filters, and horizontal position. SQLite's own `sqlite_*` objects stay hidden until the system-object toggle is enabled, and refreshing re-reads both the schema and the visible result after another program changes the file.

The grid keeps one active cell and rectangular selections. Navigation scrolls that cell into view without materializing rows outside the bounded page cache, and copying emits tab-separated rows without formatting values into HTML.

Large query drafts are retained as immutable text snapshots through edits, pane copies and session recovery. Statement lookup scans source chunks cooperatively, preserving SQL quote and comment boundaries, so a small selected statement can run inside a much larger draft. A statement sent to SQLite is limited to 1 Mi UTF-16 units and is checked before starting its worker. Changing the draft or selection cancels pending preparation; Cancel also stops preparation before execution.

## Services

- [`breadcrumbs.controls`](https://github.com/lumine-code/breadcrumbs/blob/master/docs/breadcrumbs.controls.md) provides the database controls in the optional second row.

## Customization

Add non-standard filename extensions with **Additional Database Extensions** in the package settings. Values may include or omit the leading dot, and SQLite View still verifies the SQLite header before opening a matching file.

Canvas-backed tables share the editor's `--data-grid-*` theme tokens. Adjust them globally from `styles.css`, or scope the same declarations to `.sqlite-view-grid` when only this package should change:

```css
:root {
  --data-grid-row-height: 22px;
  --data-grid-header-height: 26px;
  --data-grid-accent-color: var(--accent-indicator-color);
  --data-grid-null-color: var(--text-color-subtle);
}
```

## Contributing

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!
