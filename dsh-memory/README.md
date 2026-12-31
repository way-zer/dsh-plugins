# @wayzer/dsh-memory

**Index-based Markdown memory of long-term experience for DSH.**

A Host-only DSH plugin that gives every session in a profile a persistent memory
made of ordinary Markdown files: one **index** (`MEMORY.md`), one file per
**topic**, and an optional **daily journal** (`daily/YYYY-MM-DD.md`). It stores
**long-term experience** — decisions, lessons, preferences and reusable recipes —
not TODOs or progress: every task has its own session, so there is deliberately no
cross-session checklist here. The daily journal may be written as a running log,
but only entries with lasting value belong there. There is no memory database and
no embedding index: the plugin injects a one-shot snapshot of the index into
context, offers `memory_read` and local find/grep (index, topics and journal), and — because a
session's file sandbox may forbid writes outside its workspace — owns the write
path itself with `memory_write` / `memory_edit` / `memory_delete`, so every
session can maintain the shared `~/.dsh/memory` regardless of its file policy.

The idea descends from the `pi` extension `pi-memory`, but this implementation is
intentionally smaller: no external search engine, no background indexer. The
files stay ordinary Markdown: readable, greppable and hand-editable. The current
design is documented in [DESIGN.md](./DESIGN.md).

```text
# Session 1
you ▸ I always use pnpm in this repo, never npm. Remember that.
agent ▸ (memory_write section="# Package manager" package-manager.md, then add one line to MEMORY.md)
        Noted in memory.

# …days later, a brand-new session…
you ▸ add prettier as a dev dependency
agent ▸ pnpm add -D prettier
        (recalled the preference from the injected memory index)
```

## Layout

```text
$DSH_HOME/memory/            # default: ~/.dsh/memory
  MEMORY.md                  # the INDEX — maintained with `memory_write` / `memory_edit`
  package-manager.md         # topic file: details of one topic
  deploy-runbook.md          # topic file
  daily/2026-10-23.md        # optional running journal (not injected; read on demand)
```

`MEMORY.md` is a map, not a diary:

```markdown
# Memory index

## Preferences
- [[package-manager]] — always pnpm, never npm #preference
- [[editor]] — Neovim with LazyVim #preference

## Projects
- [[deploy-runbook]] — release checklist and rollback steps #ops #recipe
```

`[[package-manager]]` refers to `package-manager.md` in the same directory.
Topics have no timestamps and no append-only entries: the model edits the
matching section of the topic file and keeps one accurate index line for it.
Timestamped, append-only records go to the daily journal
(`daily/YYYY-MM-DD.md`, one `## <entry>` section per record via
`memory_write`), which is searchable and read on demand but never injected —
and only entries with long-term value belong there.

## Templates

**These templates are primarily for personal use.** They encode the author's own
collaboration preferences (approval discipline, version-control habits,
background-job rules, and so on). They are shipped as a reference for others,
not as recommended defaults; adapt or ignore any of it.

`templates/` ships a reference starter for a fresh memory directory. It is **not
installed, copied, or seeded** by the plugin: the plugin still starts with an
empty memory directory and behaves exactly as before. To use it, copy the files
you want into the memory directory:

- `MEMORY.md` — index with global rules and the consolidation watermark;
- `memory-conventions.md` — how the memory is organized and maintained;
- `user-preferences.md` — example collaboration preferences;
- `tmp-dirs.md` — `/tmp` directory registry;
- `daily/` and `fragments/` — optional usage notes and the fragment index.

The templates contain personal preferences and no machine, project, or
credential data; treat them as a starting point, not a neutral default.

## Install

The package is a DSH bundle (its `package.json` declares `dsh.bundle.patch` and
ships a `cordis.patch.yml` that inserts one Host plugin row). Install it from
the GitHub repository:

```text
plugin_manager(action="install_bundle", target="git+https://github.com/way-zer/dsh-plugins.git#path:/dsh-memory")
```

For development, install the checkout you are editing instead (the profile then
keeps a pnpm `link:` to that directory):

```text
plugin_manager(action="install_bundle", target="~/.dsh/plugins/dsh-plugins/dsh-memory")
```

Row id: `dsh-memory`; toggle later with `plugin_manager` `set_plugin`. No
dependencies, install scripts, build step, network access, or external
binaries.

## Tools

| Tool | Description |
|------|-------------|
| `memory_read` | Read one memory Markdown file with line numbers and an optional `offset` / `limit` line window; runs on the Host so it also works from remote execution-host Sessions |
| `memory_write` | Write **one Markdown section**: `file`, `section` (a heading line `## Title` or bare title) and `content` (the section body, without the heading line) are required. `mode` defaults to `append` — append to the section body, or create the missing section (and file) at the end; `replace` rewrites an existing section's body and keeps its heading line. Sections end before the next heading of any level; the rest of the file is untouched |
| `memory_edit` | Replace exact text in an existing memory file (one occurrence unless `replaceAll`) |
| `memory_delete` | Delete one memory file (a removed or merged topic) |
| `memory_search` | Local find/grep across `MEMORY.md`, topic files and past daily journals; `keyword` (all terms, case-insensitive) or `regex` mode; returns `file:line` + matching lines |
| `memory_status` | Memory dir, index size, topic files (name/size/updated), daily journal count/latest, active configuration |

All six tools are registered with `host: "independent"`: they run in the Host
plugin against the Host's memory directory and are not forwarded to the
Session's selected execution host. They therefore remain callable when a
Session's tool calls run on a remote execution host (an SSH host or an Archon
VM); without that declaration DSH would treat them as local-only and reject the
call with `HOST_UNSUPPORTED`.

**Why the plugin writes instead of the agent's file tools.** Under
`workspace-write`, the fs sandbox refuses every mutation outside the session
workspace, so `write` / `edit` cannot maintain `~/.dsh/memory` (they would need
an approval or full access). A Host plugin is not fenced by the session sandbox:
`memory_write` / `memory_edit` / `memory_delete` write with `node:fs` and contain
every target to the memory directory (relative `.md` names only, no `..`, no
absolute paths, symlinks resolved before the containment check). Reads use
`memory_read` / `memory_search`: the generic `read` / `grep` tools are
`host: "bound"` and read the Session's selected execution host, so a remote
Session must not use them for `~/.dsh/memory`.

**Section-scoped writes.** `memory_write` never replaces a whole file. It finds
the section by its Markdown heading: `section: "## Title"` fixes the heading
level, a bare `"Title"` matches at any level and is refused when ambiguous.
Writes are serialized with a per-file lock (atomic temp+rename under the lock),
so concurrent journal appends from several sessions do not lose blocks. After
every successful write, edit or delete, the plugin runs a **best-effort**
`jj util snapshot` when the memory directory contains `.jj`; a missing `jj`,
lock contention or timeout is ignored and never fails the memory operation.
Memory files are therefore recoverable from jj history when the memory
directory is a jj repository.

**Shared directories.** In a directory shared with the sibling `pi-memory`
agent, `SCRATCHPAD.md` belongs to pi; this plugin ignores and refuses to write it.
In-session work items belong to that session's own todo surface, not to memory.
The daily journal (`daily/YYYY-MM-DD.md`) is an append-only running log,
searchable and read on demand, never injected; its bar is long-term value —
decisions, findings, evidence paths and lessons, not turn-by-turn narration.

**Workflow.** While working, add the day's experience to `daily/<date>.md`
(one new `## <entry>` section per record; `memory_write` defaults to `append`).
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
| memory files change (the memory tools, another session, an external editor) | **nothing** — file changes never re-inject |
| compaction dropped the message from the surface | re-sent **right after the compaction ends** (`compaction/end`), with the current disk state — `/compact` replaces surface nodes in the same agent and never fires `agent/created`, so the event itself is the trigger |
| the message sits in the inbox, not claimed yet (resumed idle session) | **nothing** — pending counts as "already there" |
| a new, separate session starts | its own single snapshot (current disk state) |

That keeps the request prefix byte-stable between compactions and the session log
free of repeated 10 KB snapshots, without leaving the model without the map after
a compaction. The guidance tells the model the snapshot is one-shot and that it
must read the files when it needs the current state.

**Legacy live modes.** `snapshot: "stable"` (checkpoint-refreshed runtime
context) and `snapshot: "per-turn"` (re-rendered at every assembly) remain for
profiles that want the index in every request; they register the
`dsh-memory:snapshot` runtime-context section instead of injecting a message.

## Configuration

Every key is optional; set it on the bundle row in `cordis.patch.yml`.

```yaml
- id: dsh-memory
  name: '@wayzer/dsh-memory'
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
default with a `warn` log; unknown keys are ignored.

### Writable memory directory

Memory writes use the plugin's own tools (`node:fs` in the Host process), not the
session sandbox, so the default `~/.dsh/memory` works under every file policy.
The Harness process must be able to write the directory (it belongs to the user
running DSH); reads are never sandboxed.

`memoryDir` may be absolute or start with `~`. Point it inside a workspace if the
memory should travel with that workspace — the tools and snapshot logic work the
same way.

## Sharing the directory

This plugin was derived from `pi-memory` (`~/.pi/agent/memory`) and can share a
directory with it, for example by symlinking `~/.dsh/memory` to the pi memory
directory and merging the indexes. When sharing, `SCRATCHPAD.md` is pi's file
(ignored here) and `daily/` is a joint journal — both agents append to the same
date file. `recovery/` is ignored and left untouched.

## Development

```bash
node --test test/*.test.js          # 43 tests: core + writes + search + plugin integration
node scripts/check-contracts.mjs    # validate the 5 tool schemas against the installed harness
node --check index.js
```

`test/integration.test.js` runs the real `apply()` against a fake Cordis context
and a temporary memory directory — no harness process or API key needed.
`check-contracts.mjs` resolves the installed harness from `DSH_INSTALL_DIR` (or
an explicit `lib/index.js` path); it is a development check, not a runtime
dependency.

## Design

See [DESIGN.md](./DESIGN.md) for the current design: the data model, context
injection and snapshot checkpoints, the six tools including the sandbox-free
write path, configuration, and the trade-offs behind each decision.

## License

MIT. `pi-memory` (MIT, © jayzeng) is the design ancestor.
