# Changelog

All notable changes to `dsh-memory` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `memory_read`: read one memory Markdown file with line numbers and an optional
  `offset` / `limit` window. It runs on the Host and stays callable from remote
  execution-host Sessions.
- Per-file write lock (`.memory.lock` beside the target) around section writes,
  exact edits and deletes, so concurrent `memory_write` appends from several
  sessions no longer lose blocks.
- Best-effort `jj util snapshot` after every successful `memory_write`,
  `memory_edit` or `memory_delete` when the memory directory contains `.jj`.
  Missing `jj`, lock contention and timeouts are ignored; the memory operation
  still succeeds.

### Changed

- **Breaking:** `memory_write` is now **section-scoped**, not file-scoped.
  `file`, `section` and `content` are required; `section` is a Markdown heading
  line (`## Title`, fixes the level) or a bare title. Sections are heading
  blocks ending before the next heading of any level; the rest of the file is
  preserved. `mode` only accepts `append` (default) and `replace`: `append`
  adds to the section body or creates the missing section (and file) at the
  end; `replace` rewrites an existing section's body, keeps its heading line,
  and errors when the section is missing. Whole-file replace/append is gone.
- Memory guidance now directs reads to `memory_read` / `memory_search`. The
  generic `read` / `grep` tools are `host: "bound"`, so in a remote Session they
  read the execution host instead of the Host memory directory.

### Fixed

- Memory tools now declare `host: "independent"` so they remain callable when a
  Session's tool calls run on a remote execution host (SSH or Archon VM).
  Previously they defaulted to local-only and remote calls failed with
  `HOST_UNSUPPORTED`. The tools still run in the Host plugin against the Host
  memory directory.

## [2.0.0] — 2026-12-17

### Added

- `templates/`: a reference starter memory directory (index, conventions,
  preferences, `/tmp` registry, daily/fragments notes). It is not installed,
  copied, or seeded by the plugin; runtime behavior is unchanged.

### Changed

- **Breaking:** `memory_write` now requires an explicit `mode` (`replace` or `append`) on every
  call. The previous implicit `replace` default is gone: a call without `mode`
  is refused instead of overwriting the file.
- `memory_write(mode="append")` now verifies the write: an append can never
  shrink a file, so if the file is smaller afterwards (the write landed on an
  inode that a concurrent `replace` renamed over the path), the plugin writes
  the previous text plus the appended block back and fails with the sizes
  instead of silently losing content.
- `memory_write` results describe the **resulting file** instead of echoing the
  submitted block (the caller already knows its own input):
  `Appended to x.md: +27 B, file 34 B -> 62 B, 4 -> 7 lines.` followed by
  `first line: "# probe" · 2 headings, last: "## new section"`. `replace`
  reports `size, lines (was N B)` plus the same shape line; `memory_edit`
  reports `File: 62 B -> 69 B`. A clobbered or misplaced write is visible from
  the sizes and the heading summary alone.
- Documentation cleanup: removed version-history and machine-specific notes
  from `DESIGN.md`, shortened the README's snapshot and sharing sections, fixed
  the stale `createSnapshotStore` signature, and corrected "once per session"
  wording to "once per context epoch" in the manifest, locales, and patch
  comments.
- `engines.dsh` upper bound raised to `<0.4.0` so the plugin loads on DSH 0.3
  release candidates (verified on 0.3.0-rc.4).

## [1.0.0] — 2026-11-28

First public release. The plugin is feature-complete for its scope: an
index-based Markdown memory of long-term experience with a plugin-owned write
path and one memory snapshot per context epoch.

### Changed

- The injected snapshot header no longer claims that it refreshes when memory
  files change and no longer points at the generic file tools. It now names
  `memory_write` / `memory_edit` / `memory_delete` and calls itself a starting
  map whose current state must be read from `MEMORY.md`. This matches the
  one-shot snapshot semantics and the sandbox-free write path.
- The guidance no longer says memory is "not written by a tool" (it is written
  by this plugin's `memory_*` tools).
- Packaging metadata for a public release: `version` 1.0.0, `private` removed,
  `engines.dsh` range, keywords, author, `LICENSE`, this changelog.
- Documentation drift fixed: README test count, DESIGN §4.2 snapshot content,
  §6 registration order, and the §8 trade-off table now describe the v0.6+
  one-shot default correctly.

## [0.6.2] — 2026-11-24

### Fixed

- The snapshot is re-sent after a compaction (`/compact`) that shadowed it.
  `compaction/end` is now the trigger: `/compact` replaces surface nodes in the
  same agent and never fires `agent/created`, so the session-start hook alone
  could not see it.

## [0.6.0] — 2026-11-23

### Changed

- `snapshot: "once"` is the default: the snapshot is injected as one
  `agent.inject()` message per context epoch (session start, and again only
  when a compaction dropped it). File changes never re-inject it, so the
  request prefix stays byte-stable between compactions.
- The one-shot decision is read from the session itself (`session.surface`
  plus `agent.inbox`), not from a plugin cache, so resume / re-activation /
  fork with the message still on the surface do not duplicate it.
- `snapshot: "stable"` and `snapshot: "per-turn"` remain available as legacy
  live runtime-context modes.

## [0.5.0] — 2026-10-23

### Added

- `daily/YYYY-MM-DD.md` running journal: append-only, shared with `pi-memory`,
  searchable, never injected.

## [0.4.0] — 2026-10-23

### Removed

- The scratchpad / cross-session TODO surface. Memory stores long-term
  experience only; in-session tasks belong to the session's own todo surface.

## [0.3.1] — 2026-10-23

### Changed

- Raised the injection budgets: 10 000 characters / 300 lines for the index and
  18 000 characters for the whole context (the index grew after the memory
  directory was shared with `pi-memory`).

## [0.2.0] — 2026-10-23

### Added

- Bundle packaging (`dsh.bundle.patch` + `cordis.patch.yml`) and installation as
  a profile bundle.
- Plugin-owned write path: `memory_write`, `memory_edit`, `memory_delete`
  (Host `node:fs`, contained to the memory directory), so any session file
  policy can maintain `~/.dsh/memory`.
- `memory_search` (local find/grep) and `memory_status`.
- `systemPrompt` guidance and the injected memory snapshot.

## [0.1.0] — 2026-10-22

### Added

- Initial Host plugin: `MEMORY.md` index + topic files, context injection, and
  the first tool set.

[2.0.0]: https://github.com/way-zer/dsh-plugins/releases/tag/dsh-memory@2.0.0
[1.0.0]: https://github.com/way-zer/dsh-plugins/releases/tag/dsh-memory@1.0.0
