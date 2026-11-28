# dsh-memory

**Index-based Markdown memory of long-term experience for DSH.**

A Host-only DSH plugin that gives every session in a profile a persistent memory
made of ordinary Markdown files: one **index** (`MEMORY.md`), one file per
**topic**, and an optional **daily journal** (`daily/YYYY-MM-DD.md`). It stores
**long-term experience** — decisions, lessons, preferences and reusable recipes —
not TODOs or progress: every task has its own session, so there is deliberately no
cross-session checklist here. The daily journal may be written as a running log,
but only entries with lasting value belong there. There is no memory database and
no search engine: the plugin injects the index into context, offers local
find/grep (index, topics and journal), and — because a session's file sandbox may
forbid writes outside its workspace — owns the write path itself with
`memory_write` / `memory_edit` / `memory_delete`, so every session can maintain
the shared `~/.dsh/memory` regardless of its file policy.

The idea descends from the `pi` extension `pi-memory`, but this implementation is
intentionally smaller: no external search engine, no background indexer. The
files stay ordinary Markdown: readable, greppable and hand-editable. The current
design is documented in [DESIGN.md](./DESIGN.md).

```text
# Session 1
you ▸ I always use pnpm in this repo, never npm. Remember that.
agent ▸ (memory_write package-manager.md, then memory_edit one line into MEMORY.md)
        Noted in memory.

# …days later, a brand-new session…
you ▸ add prettier as a dev dependency
agent ▸ pnpm add -D prettier
        (recalled the preference from the injected memory index)
```

## Layout

```text
$DSH_HOME/memory/            # default: ~/.dsh/memory
  MEMORY.md                  # the INDEX — the model maintains it with `memory_edit`
  package-manager.md         # topic file: details of one topic
  windows-vm-install.md      # topic file
  daily/2026-10-23.md        # optional running journal (not injected; read on demand)
```

`MEMORY.md` is a map, not a diary:

```markdown
# Memory index

## Preferences
- [[package-manager]] — always pnpm, never npm #preference
- [[editor]] — Neovim with LazyVim #preference

## Projects
- [[windows-vm-install]] — Windows GPU-PV 装机流程、镜像打包与踩坑 #wingpu #lesson
```

`[[package-manager]]` refers to `package-manager.md` in the same directory.
Topics have no timestamps and no append-only entries: the model edits the topic
file and keeps one accurate index line for it. Timestamped, append-only records
go to the daily journal (`daily/YYYY-MM-DD.md`, written with
`memory_write(mode="append")`), which is searchable and read on demand but never
injected — and only entries with long-term value belong there.

## Install

The package is a DSH bundle (its `package.json` declares `dsh.bundle.patch` and
ships a `cordis.patch.yml` that inserts one Host plugin row). Install it from
the GitHub repository:

```text
plugin_manager(action="install_bundle", target="git+https://github.com/way-zer/dsh-memory")
```

For development, install the checkout you are editing instead (the profile then
keeps a pnpm `link:` to that directory):

```text
plugin_manager(action="install_bundle", target="~/.dsh/plugins/dsh-memory")
```

Row id: `dsh-memory`; toggle later with `plugin_manager` `set_plugin`. No
dependencies, install scripts, build step, network access, or external
binaries.

## Tools

| Tool | Description |
|------|-------------|
| `memory_write` | Create/replace (atomic) or `mode="append"` one memory Markdown file: `MEMORY.md`, a topic file, a subdirectory file, or a `daily/YYYY-MM-DD.md` journal entry |
| `memory_edit` | Replace exact text in an existing memory file (one occurrence unless `replaceAll`) |
| `memory_delete` | Delete one memory file (a removed or merged topic) |
| `memory_search` | Local find/grep across `MEMORY.md`, topic files and past daily journals; `keyword` (all terms, case-insensitive) or `regex` mode; returns `file:line` + matching lines |
| `memory_status` | Memory dir, index size, topic files (name/size/updated), daily journal count/latest, active configuration |

**Why the plugin writes instead of the agent's file tools.** Under
`workspace-write`, the fs sandbox refuses every mutation outside the session
workspace, so `write` / `edit` cannot maintain `~/.dsh/memory` (they would need
an approval or full access). A Host plugin is not fenced by the session sandbox:
`memory_write` / `memory_edit` / `memory_delete` write with `node:fs` and contain
every target to the memory directory (relative `.md` names only, no `..`, no
absolute paths, symlinks resolved before the containment check). Reads still use
the normal `read` / `grep` tools.

**No scratchpad.** In a directory shared with the sibling `pi-memory` agent,
`SCRATCHPAD.md` belongs to pi; this plugin ignores and refuses to write it.
In-session work items belong to that session's own todo surface, not to memory.

**Daily journal.** `daily/YYYY-MM-DD.md` is a running, append-only log (shared with
pi-memory in the shared directory). It is searchable and read on demand, never
injected, and its bar is long-term value: record decisions, findings, evidence
paths and lessons — not turn-by-turn narration.

**Workflow.** While working, append the day's experience to `daily/<date>.md`.
When a task wraps up and the user is satisfied, take the time to consolidate:
promote the durable entries into topic files plus one index line each, and drop
what no longer matters. Memory restructuring happens at wrap-up, not mid-task.

Plus context injection:

- a static **guidance section** in the system prompt explaining the index
  convention, the `memory_*` workflow, the "long-term experience only" scope, and
  whether the snapshot is live or one-shot;
- a **memory snapshot**, injected **once per context epoch** as its own context
  message: the memory directory path, `MEMORY.md` content and a listing of topic
  files (name/size/updated). It is sent at session start, and again only after a
  compaction dropped it from the context.

The snapshot is a *starting map*, not a live view. The decision reads the session
itself (the current surface plus the pending inbox), never a plugin cache:

| Event | Effect on the snapshot |
|-------|------------------------|
| session starts (fresh) | one injected snapshot |
| session resumes / re-activates / forks with the message still on the surface | **nothing** |
| memory files change (own tools, `fs/observed`, another session, external editor) | **nothing** — file changes never re-inject |
| compaction dropped the message from the surface | re-sent **right after the compaction ends** (`compaction/end`), with the current disk state — `/compact` replaces surface nodes in the same agent and never fires `agent/created`, so the event itself is the trigger |
| the message sits in the inbox, not claimed yet (resumed idle session) | **nothing** — pending counts as "already there" |
| a new, separate session starts | its own single snapshot (current disk state) |

That keeps the request prefix byte-stable between compactions and the session log
free of repeated 10 KB snapshots, without leaving the model without the map after
a compaction. The guidance tells the model the snapshot is one-shot and that it
must read the files when it needs the current state.

**Legacy live modes.** `snapshot: "stable"` (checkpoint-refreshed runtime
context) and `snapshot: "per-turn"` (re-rendered at every assembly) are still
available for profiles that want the index in every request. They register the
`dsh-memory:snapshot` runtime-context section and re-emit it whenever its text
changes — which, with a shared memory directory, is every write by any session.

## Configuration

Every key is optional; set it on the bundle row in `cordis.patch.yml`.

```yaml
- id: dsh-memory
  name: dsh-memory
  config:
    memoryDir: ~/.dsh/memory   # default: $DSH_HOME/memory
    snapshot: once             # once (default) | stable | per-turn
    contextOrder: 150          # legacy modes only: runtime-context position
    sectionOrder: 3200         # system-prompt position of the guidance
```

| Environment variable | Values | Default |
|----------------------|--------|---------|
| `DSH_MEMORY_DIR` | directory | `$DSH_HOME/memory` |
| `DSH_MEMORY_SNAPSHOT` | `once`, `stable`, `per-turn` | `once` |
| `DSH_MEMORY_DEBUG` | `1` | unset |

The bundle row wins over the environment. Invalid known values fall back to the
default with a `warn` log; unknown keys (e.g. old qmd settings) are ignored.

### Writable memory directory

Memory writes go through the plugin's own tools (`node:fs` in the Host process),
so the default `~/.dsh/memory` works under every session file policy — a
`workspace-write` session no longer needs `memoryDir` inside its workspace.
What still matters is that the **Harness process** can write the directory (it
belongs to the user running DSH) and that memory reads are unrestricted (reads
are never sandboxed).

`memoryDir` may be absolute or start with `~`. If the directory must stay inside
a workspace for portability, point it there — the tools and the shared-snapshot
logic work the same way.

## Migration notes

- **Legacy journal data**: an old journal-style `MEMORY.md` is still injected
  (it is just Markdown); `daily/YYYY-MM-DD.md` files are now supported as the
  running journal, while `recovery/` is ignored — those files stay on disk
  untouched. Reorganize durable parts into topic files and a fresh index whenever
  convenient (the agent can do it in-session).
- **From `pi-memory`** (`~/.pi/agent/memory`): this plugin was derived from it
  and can share the directory (for example by symlinking `~/.dsh/memory` to the
  pi memory dir and merging the indexes). When sharing,
  `SCRATCHPAD.md` is pi's file (ignored here) and `daily/` is a joint journal —
  both agents append to the same date file.

## Development

```bash
node --test test/*.test.js          # 43 tests: core + writes + search + plugin integration
node scripts/check-contracts.mjs    # validate the 5 tool schemas against the installed harness
node --check index.js
```

`test/integration.test.js` runs the real `apply()` against a fake Cordis context
and a temporary memory directory — no harness process or API key needed.

## Design

See [DESIGN.md](./DESIGN.md) for the current design: the data model, context
injection and snapshot checkpoints, the five tools including the sandbox-free
write path, configuration, and the trade-offs behind each decision.

## License

MIT. `pi-memory` (MIT, © jayzeng) is the design ancestor.
