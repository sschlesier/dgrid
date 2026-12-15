# Changelog

## 1.9.0

- macOS: the app is now signed and notarized by Apple, so the downloaded DMG opens without a Gatekeeper warning and the `xattr` workaround is no longer needed

## 1.8.0

### AI assistant (new)

- Chat about the query in any tab, and insert or auto-run what it suggests (anything not read-only asks for confirmation first)
- Bring your own provider: Anthropic, OpenAI, local Ollama or another OpenAI-compatible service (Settings → AI)
- You choose what it can see: only your query, also database metadata, or also your loaded results

### Working with results

- Select one or more rows and copy them as CSV or straight into a spreadsheet, with or without headers for a single row
- Copy actions are now grouped under a Copy submenu, and the menu shows keyboard shortcuts

### Connections and history

- See a server's version and details by right-clicking a connection
- Browse query history with the arrow keys and press Enter to load a query

### Fixes

- Query errors and format suggestions are readable in dark and light themes
- Running a new query before the last one finishes no longer mixes up results or breaks Cancel

## 1.7.0

- Support `db.aggregate()` for collectionless pipelines
- Fix: aggregate pipelines ending in `$out` or `$merge` are no longer paginated
- Fix: `$currentOp` pipelines run against the admin database
- Human-readable duration for TTL indexes
- Fix: field completions quote dotted field paths
- Filter the query history dropdown
- Query history now keeps up to 200 entries
- Fix: keyboard shortcuts no longer fire while a modal is open
- Fix: `createIndex` applies every option (TTL, name, sparse, ...) and rejects unknown ones
- Fix: `getIndexes` shows every index option

## 1.6.0

- Insert and edit documents as JSON
- Export split button with options to save as CSV file or copy CSV to clipboard
- Cmd/Ctrl+W keyboard shortcut to close the active tab
- Configurable default query for new tabs (Settings → Editor)
- Tabbed Settings modal
- Fix: show full ObjectId value in tree view document summary row
- Add "Copy Document" option to tree view context menu
- Replace database indicator with cross-connection dropdown selector for switching databases without leaving the current tab
- Two-line preview and hover popup for query history entries

## 1.5.0

- Improved run query shortcuts: Cmd+Enter now runs the statement at cursor (or all queries if the cursor is on a blank line); Shift+Enter runs the current selection, or all queries if nothing is selected; Cmd+Shift+Enter always runs all queries
- Fix: timestamps now always display in UTC instead of the local timezone

## 1.4.2

- Support multi-host MongoDB URIs (replica sets and sharded clusters)
- Fix: databases and collections are now scoped per-connection — switching connections no longer bleeds sidebar state from a previous connection

## 1.4.1

- Replace native confirm dialog with custom ConfirmDialog component
- Fix: restore lazy index expansion in sidebar

## 1.4.0

- Display indexes in sidebar tree under collection nodes

## 1.3.1

- Fix: allow whitespace and newlines between collection name and operation in queries

## 1.3.0

- Add sidebar collection filter
- Add cancellable slow-operation modal when testing a connection
- Show ObjectId timestamps on hover in grid, tree, and JSON views

## 1.2.0

- Add update preview in edit field dialog showing the operation that will be executed
- Warn when editing \_id fields that could change document identity
- Add query auto-formatting with keyboard shortcut support
- Update keyboard shortcuts modal with new shortcuts

## 1.1.2

- Fix: query parser now ignores inline comments (e.g. `// comment`)

## 1.1.1

- Fix: allow saving to iCloud Drive and surface file errors to user
- Remove path restriction blocklist from file validation

## 1.1.0

- Make sidebar version a clickable release notes link
- Replace update badge link with context-aware popover
- Collection stats tooltip on sidebar hover
- Support full set of find() chained methods
- Fix: parse find().count() chain as count operation

## 1.0.5

- Faster sidebar expansion with two-phase collection loading
- Remove index nodes from sidebar tree

## 1.0.4

- Use native system file dialogs everywhere
- Internal code quality improvements and build tooling updates

## 1.0.3

- Improved query performance by eliminating redundant count scan on find/aggregate queries

## 1.0.2

- Use native OS file dialogs for open/save instead of browser-based pickers

## 1.0.1

- Support MongoDB shell helpers (ObjectId, ISODate, new Date, NumberLong, NumberInt, NumberDecimal, UUID, BinData) in query parser

## 1.0.0

- Rewrite backend from Node.js/Fastify to Tauri v2 (Rust)
- Replace HTTP API with Tauri IPC commands (no network exposure)
- Add native DMG/EXE/deb/AppImage packaging via Tauri bundler
- Add configurable keyboard shortcuts with editing UI
- Add delayed loading spinner on sidebar tree nodes
- New tab inherits active tab's database
- Fix Alt+key shortcuts on macOS where Option key produces dead keys
- Prerelease GitHub Releases are now marked as such; Homebrew stays on stable

## 0.6.0

- Add multi-query execution: write multiple queries in a single editor buffer
- Add split-button execute modes: Run All (Cmd+Enter), Run Current (Cmd+Shift+Enter), Run Selected (Cmd+Alt+Enter)
- Show results for multiple queries as switchable sub-tabs with independent pagination
- Errors in one query no longer block execution of others

## 0.5.0

- Add write operations to query execution (insertOne, updateMany, deleteMany, etc.)
- Add right-click context menus to sidebar tree nodes
- Add context menu actions in results grid (copy, edit, delete document)
- Add Copy Sub-Document context menu item
- Add syntax highlighting to CodeMirror editors
- Support bracket notation and db.getCollection() in query parser
- Fix query parsing for queries with leading comments
- Fix editor selection highlight visibility in vim visual mode

## 0.4.1

- Add update-available indicator in header
- Add keyboard navigation to autocomplete popup
- Fix connection state sync when MongoDB server becomes unreachable
- Add MIT license
- Add usage instructions to README

## 0.4.0

- Add resizable editor/results splitter
- Improve sidebar tree expansion: collapse all on connect, auto-expand Collections group

## 0.3.2

- Fix crash on startup in SEA build due to keyring module loading

## 0.3.1

- Fix app not quitting properly when exiting from system tray

## 0.3.0

- Support MongoDB URI and SRV connections
- Add save password option with OS keyring storage

## 0.2.0

- Add Windows x64 build support

## 0.1.1

- Move keyboard shortcuts help to header and add `?` shortcut
- Fix Gatekeeper workaround documentation
- Fix Homebrew cask revision line stripping on new releases
