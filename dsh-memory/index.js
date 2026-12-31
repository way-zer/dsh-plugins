/**
 * dsh-memory — persistent, agent-edited Markdown memory for DSH.
 *
 * Current design (index + topic files + optional daily journal, no TODO list,
 * no external search engine):
 *
 *   <memoryDir>/
 *     MEMORY.md          INDEX the agent maintains with the memory tools: one
 *                        `- [[topic-slug]] — summary #tag` line per topic
 *     <topic>.md         one file per topic, holding the details
 *     daily/<date>.md    running journal (shared with pi-memory, read on demand;
 *                        only entries with long-term value belong here)
 *
 * Memory stores **long-term experience** — decisions, lessons, preferences and
 * recipes. It is deliberately not a cross-session TODO list (every task has its
 * own session, and in-session tasks belong to that session's todo surface), so
 * there is no scratchpad here; a `SCRATCHPAD.md` in a shared directory belongs
 * to the sibling `pi-memory` agent and is ignored.
 *
 * The plugin owns the **write path** for `MEMORY.md` and topic files. The
 * model's generic `write` / `edit` tools are fenced by the session file
 * sandbox, which refuses writes outside the workspace under `workspace-write`;
 * a tool running inside this Host plugin writes with `node:fs` and is governed
 * only by the plugin's own containment checks. Memory is still ordinary
 * Markdown on disk (readable, greppable, hand-editable); the plugin:
 *
 *   1. tells the model the layout and the index convention (system-prompt
 *      section — byte-stable for the session);
 *   2. injects a *snapshot* of the index + topic-file listing once per context
 *      epoch: at session start, and again only after a compaction dropped it
 *      from the context (the same reason the harness re-baselines the system
 *      prompt). File changes never re-inject it: the snapshot is a starting map,
 *      not a live view, so a session's request prefix stays stable;
 *   3. refreshes the snapshot text only when a *new* session starts (legacy
 *      `snapshot: "stable"|"per-turn"` keeps the old live runtime-context
 *      behaviour for anyone who explicitly configures it);
 *   4. provides six tools: `memory_read` (Host-local read), `memory_write`,
 *      `memory_edit` and `memory_delete` (the sandbox-free write path,
 *      contained to the memory directory),
 *      `memory_search` (local find/grep) and `memory_status`
 *      (paths/inventory/config).
 *
 * There is no external search engine, no embeddings, no background indexer and
 * no network access.
 * Configuration comes from the bundle patch row (see README.md).
 *
 * @module dsh-memory
 */

import { randomUUID } from "node:crypto"
import * as path from "node:path"

import * as core from "./lib/core.js"
import { searchMemory } from "./lib/search.js"

/** Stable plugin name (also used for logger labels). */
export const name = "dsh-memory"

/** Required services: tool registry, prompt registry, and the composed filesystem. */
export const inject = ["tools", "systemPrompt", "fs", "agents"]

const PLUGIN = "dsh-memory"
const GUIDANCE_SECTION = "dsh-memory:guidance"
const SNAPSHOT_CONTEXT = "dsh-memory:snapshot"
/** Message-source kind of the one-shot snapshot injected at session start. */
const SNAPSHOT_SOURCE = "memory-snapshot"
/** Accepted `snapshot` modes; `once` is the default. */
const SNAPSHOT_MODES = ["once", "stable", "per-turn"]
const DEFAULT_SECTION_ORDER = 3200
const DEFAULT_CONTEXT_ORDER = 150

/** Mode-independent guidance body. */
const GUIDANCE_BODY = [
  "## Memory",
  "",
  "You have a persistent memory directory of plain Markdown files, shared by every session in this",
  "profile. It is NOT a journal: you maintain it with this plugin's",
  "`memory_write`, `memory_edit` and `memory_delete` tools and read it with `memory_read` /",
  "`memory_search`. They run inside the plugin, so they work in every session even when the session's",
  "file sandbox forbids writes outside the workspace, and from remote execution-host Sessions.",
  "",
  "- `MEMORY.md` is the **index**: one line per topic, `- [[topic-slug]] — one-line summary #tag`,",
  "  grouped under headings. Keep it small; it is the map, not the territory.",
  "- `<topic-slug>.md` holds the details of one topic. The link `[[topic-slug]]` refers to that file.",
  "- `daily/<YYYY-MM-DD>.md` is the running journal (shared with pi-memory; not injected — read it",
  "  on demand). Journal entries are allowed, but only with **long-term value**: a decision, a finding,",
  "  an evidence path, a lesson. Not narration of what happened turn by turn.",
  "",
  "Memory is for **long-term experience**: decisions, lessons learned, preferences, reusable",
  "recipes. It is not a cross-session TODO list and not progress logging — each task keeps its own",
  "session, and in-session tasks belong to that session's todo list.",
  "",
  "Workflow: **while working, record experience in the daily journal** — add the decisions,",
  "findings, evidence paths and lessons of the day to `daily/<date>.md` with `memory_write`",
  "(one `## <entry>` section per entry; `mode` defaults to `append`). **When a task wraps up and",
  "the user is satisfied, take the time to consolidate**: promote",
  "the durable entries into topic files + one index line each, and drop what no longer matters.",
  "Do not restructure memory mid-task; keep `MEMORY.md` free of pending items.",
  "",
  "- `memory_write` writes ONE Markdown section, not a whole file: `section` is required (a heading",
  "  line such as `## Title`, or its bare title). A section is its heading line plus its own body,",
  "  ending just before the next heading of any level; nested headings are separate sections.",
  "  `mode: \"append\"` (the default) appends to that section's body, or creates the section at the",
  "  end of the file when it does not exist (creating the file when needed); `mode: \"replace\"`",
  "  replaces an existing section's body, keeps its heading line, and fails when the section is",
  "  missing. `content` is the section body, without its heading line.",
  "",
  "Maintaining it:",
  "1. Before recording something, check the injected index and read the matching topic file with",
  "   `memory_read` (or use `memory_search`). Do not rely on the generic `read` / `grep` tools for",
  "   memory in a remote Session: they run on the Session's execution host, not the Host memory dir.",
  "2. New topic: `memory_write` its first section (`section: \"# <title>\"`), then add ONE index line",
  "   under the right heading of `MEMORY.md` with `memory_write` (`section` + `mode: \"append\"`).",
  "3. Existing topic: update the matching section with `memory_write` (`mode: \"replace\"` to rewrite",
  "   its body, default `append` to add to it); keep the index summary accurate.",
  "4. Removed or merged topic: `memory_delete` the topic file and `memory_edit` its index line away.",
  "5. Write durable facts, decisions, preferences and lessons; not turn-by-turn narration.",
  "6. When the user says \"remember this\", update the memory immediately in this session.",
  "",
]

/**
 * Build the static system-prompt guidance. Registered once and never rebuilt;
 * only the snapshot-delivery paragraph depends on the configured mode.
 *
 * @param {{snapshot: string}} config
 * @returns {string}
 */
function guidanceText(config) {
  const oneShot = config.snapshot === "once"
  return [
    ...GUIDANCE_BODY,
    oneShot
      ? [
          "If this session received a memory snapshot, it was delivered **once, at session start** (and again",
          "only if a compaction dropped it from your context — never because a file changed, including changes",
          "made by another session, which shares this directory). When you need the current state of memory,",
          "read `MEMORY.md` with `memory_read` or use `memory_search`; treat the snapshot as a starting map, not a live view.",
          "Do not edit memory files with the generic `write` / `edit` tools: outside full-access sessions",
          "the file sandbox refuses them; the memory tools above are the supported write path.",
        ].join("\n")
      : [
          "The memory snapshot in the runtime context is refreshed at checkpoints; if it looks stale",
          "after your edits, read the file with `memory_read` or use `memory_search`.",
          "Do not edit memory files with the generic `write` / `edit` tools: outside full-access sessions",
          "the file sandbox refuses them; the memory tools above are the supported write path.",
        ].join("\n"),
  ].join("\n")
}

/**
 * Normalize the bundle row config.
 * Unknown keys are ignored. Invalid known values fall back to defaults and are
 * reported through `warn`.
 *
 * @param {unknown} raw row `config` object from `cordis.patch.yml`
 */
function normalizeConfig(raw) {
  const warnings = []
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  const env = process.env

  const configDir = nonEmptyString(source.memoryDir)
  if (source.memoryDir !== undefined && configDir === undefined) warnings.push("`memoryDir` must be a non-empty string; using the default")

  const envSnapshot = SNAPSHOT_MODES.includes(env.DSH_MEMORY_SNAPSHOT) ? env.DSH_MEMORY_SNAPSHOT : "once"
  let snapshot = envSnapshot
  if (source.snapshot !== undefined) {
    if (SNAPSHOT_MODES.includes(source.snapshot)) snapshot = source.snapshot
    else warnings.push('`snapshot` must be "once", "stable" or "per-turn"; using the environment/default')
  }

  const contextOrder = Number.isFinite(source.contextOrder) ? source.contextOrder : DEFAULT_CONTEXT_ORDER
  if (source.contextOrder !== undefined && !Number.isFinite(source.contextOrder)) warnings.push("`contextOrder` must be a finite number; using the default")
  const sectionOrder = Number.isFinite(source.sectionOrder) ? source.sectionOrder : DEFAULT_SECTION_ORDER
  if (source.sectionOrder !== undefined && !Number.isFinite(source.sectionOrder)) warnings.push("`sectionOrder` must be a finite number; using the default")

  return {
    dir: core.resolveMemoryDir({ configDir, env }),
    snapshot,
    contextOrder,
    sectionOrder,
    warnings,
  }
}

/** @param {unknown} value */
function nonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

/**
 * Snapshot store: keeps the injected memory text byte-stable between checkpoints.
 *
 * Rebuilds on:
 *   - plugin start / agent creation (a session adopts current disk state)
 *   - `fs/observed` for a file inside the memory directory (the model just
 *     edited memory with its own write/edit tool)
 *   - external edits detected by the file signature (names/sizes/mtimes)
 *   - compaction end (tool history was dropped)
 *   - `per-turn` mode: every assembly
 *
 * @param {ReturnType<typeof normalizeConfig>} config
 * @param {{warn: Function}} log
 */
function createSnapshotStore(config, log) {
  /** @type {string | null} */
  let text = null
  /** @type {string | null} */
  let signature = null
  let takenAt = null
  let reason = null
  let dirty = true

  /** @param {string} why */
  function rebuild(why) {
    try {
      const paths = core.ensureDirs(config.dir)
      text = core.buildMemoryContext(paths.dir)
      signature = core.memorySignature(paths.dir)
    } catch (error) {
      log.warn("failed to build the memory snapshot: %s", error instanceof Error ? error.message : String(error))
      text = ""
      signature = null
    }
    takenAt = core.nowTimestamp()
    reason = why
    dirty = false
  }

  /** @returns {string} */
  function ensure() {
    if (config.snapshot === "per-turn") {
      rebuild("per_turn")
      return text ?? ""
    }
    if (text === null || dirty) {
      rebuild(text === null ? "plugin_start" : "memory_changed")
      return text ?? ""
    }
    // Cheap external-edit detection: the model's own edits arrive through
    // fs/observed, but a human editor or another session changes only mtimes.
    try {
      if (core.memorySignature(config.dir) !== signature) rebuild("files_changed")
    } catch {
      // A read failure is not worth invalidating a good snapshot over.
    }
    return text ?? ""
  }

  /** @param {string} [why] */
  function markDirty(why = "memory_changed") {
    dirty = true
    if (why) reason = why
  }

  return {
    ensure,
    markDirty,
    refresh: rebuild,
    get takenAt() {
      return takenAt
    },
    get reason() {
      return reason
    },
  }
}

/**
 * Render the model-facing memory context. A fresh, empty memory directory still
 * gets a minimal context so the model knows the directory path it may edit.
 *
 * @param {ReturnType<typeof normalizeConfig>} config
 * @param {ReturnType<typeof createSnapshotStore>} store
 * @returns {string}
 */
function renderSnapshot(config, store) {
  const body = store.ensure()
  if (body.trim()) return body
  const paths = core.memoryPaths(config.dir)
  return [
    "## Memory",
    "",
    `Memory dir: \`${paths.dir}\``,
    "",
    "(Empty: no index or topic files yet. When the user asks you to remember",
    "something durable, create a topic file and keep `MEMORY.md` as the index — see the Memory guidance.)",
  ].join("\n")
}

/**
 * Build the one-shot memory snapshot message.
 *
 * A plain user-role message with this plugin's own source kind — the same shape
 * the harness uses for its runtime-context snapshot, so clients render it as an
 * injected context card instead of something the user typed. The text also
 * travels in `source.sections`, which is what keeps it readable when a client
 * collapses long context.
 *
 * @param {string} text - rendered snapshot
 * @returns {{role: "user", id: string, content: Array<{type: "text", text: string}>, source: object}}
 */
function createSnapshotMessage(text) {
  return {
    role: "user",
    id: randomUUID(),
    content: [{ type: "text", text }],
    source: {
      kind: SNAPSHOT_SOURCE,
      form: "snapshot",
      sections: [{ name: SNAPSHOT_CONTEXT, text }],
    },
  }
}

/**
 * Whether the model's *current* context still carries a memory snapshot.
 *
 * Two places count, and both are read from the session rather than from a
 * plugin cache:
 *
 *   - the surface (`session.surface.nodes`): a snapshot that is still part of
 *     the request prefix. A compaction that shadowed the message removes it
 *     from here, which is exactly when the snapshot has to be sent again — the
 *     same reason the harness re-baselines the system prompt after compaction;
 *   - the pending inbox: a snapshot queued for the next step but not claimed
 *     yet (a resumed idle session), so two activations cannot queue two copies.
 *
 * File changes never affect this decision, so the snapshot is still one per
 * context epoch: once at session start, and once again after a compaction that
 * dropped it.
 *
 * @param {{session?: any, inbox?: {nextStep?: readonly any[], nextTurn?: readonly any[]}}} agent
 * @returns {boolean}
 */
function hasSnapshotInContext(agent) {
  for (const message of [...(agent?.inbox?.nextStep ?? []), ...(agent?.inbox?.nextTurn ?? [])]) {
    if (message?.source?.kind === SNAPSHOT_SOURCE) return true
  }
  const session = agent?.session
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes) || typeof session?.eventAt !== "function") return false
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const event = session.eventAt(nodes[index])
    if (event?.type !== "user/message") continue
    if (event?.data?.source?.kind === SNAPSHOT_SOURCE) return true
  }
  return false
}

/** Canonical lossless-JSON output contract shared by every memory tool. */
const TOOL_OUTPUT = {
  schema: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
    additionalProperties: false,
  },
  /**
   * @param {unknown} _args
   * @param {{text: string}} value
   */
  render(_args, value) {
    return [{ type: "text", text: value.text }]
  },
}

/**
 * Wrap a tool spec into the raw ToolDefinition shape accepted by
 * `ctx.tools.register` (no dependency on the dsh-tools package needed).
 *
 * Memory tools always run in this Host plugin against the Host's memory
 * directory; they do not use the Session's selected execution host. Declaring
 * `host: "independent"` keeps them callable when a Session's tool calls run on
 * a remote execution host (without it DSH treats a tool as local-only and
 * rejects remote calls with HOST_UNSUPPORTED).
 * @param {object} spec
 * @returns {object}
 */
function defineMemoryTool(spec) {
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    output: TOOL_OUTPUT,
    ...(spec.presentCall ? { presentCall: spec.presentCall } : {}),
    host: "independent",
    timeoutMs: spec.timeoutMs,
    execute: spec.execute,
  }
}

/**
 * Register the six memory tools.
 *
 * The three writing tools call `lib/core.js` directly instead of `ctx.fs`, on
 * purpose: `ctx.fs` is the sandbox-enforcing backend, while a Host plugin may
 * write its own directory with `node:fs`. Containment to `memoryDir` is the
 * plugin's job (`core.resolveMemoryFile`), so a session can only reach memory
 * files, never arbitrary paths.
 *
 * @param {object} ctx host context (tools, systemPrompt, fs, agents)
 * @param {ReturnType<typeof normalizeConfig>} config
 * @param {ReturnType<typeof createSnapshotStore>} store
 * @returns {Array<() => void>} disposers
 */
function registerTools(ctx, config, store) {
  const tools = []
  /** Serialize best-effort jj snapshots from this process; failures never surface. */
  let snapshotQueue = Promise.resolve()
  function triggerJjSnapshot() {
    snapshotQueue = snapshotQueue
      .then(() => core.snapshotMemory(config.dir, { timeoutMs: 5000 }))
      .then(() => undefined, () => undefined)
    return snapshotQueue
  }

  // --- memory_read --------------------------------------------------------
  tools.push(
    defineMemoryTool({
      name: "memory_read",
      description: [
        "Read one memory Markdown file with line numbers. Use this instead of `read` for memory:",
        "the tool runs inside the plugin on the Host memory directory, so it reads the same file",
        "from local and remote execution-host Sessions. `offset` is 1-based; `limit` defaults to",
        `${core.READ_LIMITS.defaultLines} lines (max ${core.READ_LIMITS.maxLines}). Use \`memory_search\` to find content across files.`,
      ].join("\n"),
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          file: {
            type: "string",
            description: "File name relative to the memory directory, e.g. `MEMORY.md`, `topic-slug.md`, or `daily/2026-10-23.md`",
          },
          offset: { type: "integer", description: "1-based first line to return. Defaults to 1." },
          limit: {
            type: "integer",
            description: `Maximum number of lines to return (1-${core.READ_LIMITS.maxLines}). Defaults to ${core.READ_LIMITS.defaultLines}.`,
          },
        },
        required: ["file"],
      },
      presentCall(args) {
        const from = Number.isInteger(args?.offset) && args.offset > 1 ? ` (from line ${args.offset})` : ""
        return {
          card: "generic",
          title: `Read memory: ${typeof args?.file === "string" ? args.file : "file"}${from}`,
          kind: "read",
        }
      },
      async execute(args, exec) {
        exec?.signal?.throwIfAborted?.()
        const result = core.readMemoryFile(config.dir, args?.file, {
          offset: args?.offset ?? 1,
          limit: args?.limit ?? core.READ_LIMITS.defaultLines,
        })
        return { text: result.text }
      },
    }),
  )

  // --- memory_write -------------------------------------------------------
  tools.push(
    defineMemoryTool({
      name: "memory_write",
      description: [
        "Write ONE Markdown section of a memory file (`MEMORY.md`, a topic file such as `topic-slug.md`,",
        "a subdirectory file, or a daily journal entry `daily/YYYY-MM-DD.md`). Use this instead of",
        "`write` for memory: the tool runs inside the plugin, so it works in every session even when the",
        "session's file sandbox forbids writes outside the workspace.",
        "`section` is required: a heading line (`## Title`, fixing the level) or a bare title (matched",
        "at any level; ambiguous matches are refused). A section is its heading line plus its own body,",
        "ending just before the next heading of ANY level, so nested headings are separate sections and",
        "editing one section never touches the rest of the file.",
        "`mode` is optional and defaults to `append`: `append` appends `content` to that section's body,",
        "or creates the section at the end of the file when missing (creating the file when needed);",
        "`replace` replaces an existing section's body, keeps its heading line, and fails when the",
        "section is missing. `content` is the section body WITHOUT the heading line. New sections",
        "without a level prefix default to `#` in a new/headingless file and `##` otherwise.",
        "Use `memory_edit` for exact-text changes inside a section, and `memory_read` / `memory_search`",
        "to inspect memory first.",
      ].join("\n"),
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          file: {
            type: "string",
            description: "File name relative to the memory directory, e.g. `MEMORY.md`, `topic-slug.md`, or `daily/2026-10-23.md` (Markdown only)",
          },
          section: {
            type: "string",
            description: "Required. Markdown heading line (`## Title`) or bare title; selects the section being written",
          },
          content: { type: "string", description: "Markdown body of the section, without its heading line" },
          mode: {
            type: "string",
            enum: ["replace", "append"],
            description: "Optional. `append` (default) adds to the section's body or creates a missing section; `replace` replaces an existing section's body (heading kept)",
          },
        },
        required: ["file", "section", "content"],
      },
      presentCall(args) {
        const verb = args?.mode === "replace" ? "Replace" : "Write"
        const where =
          typeof args?.file === "string"
            ? `${args.file}${typeof args?.section === "string" ? ` (${args.section})` : ""}`
            : "file"
        return {
          card: "generic",
          title: `${verb} memory: ${where}`,
          kind: "other",
        }
      },
      async execute(args, exec) {
        exec?.signal?.throwIfAborted?.()
        const mode = args?.mode ?? "append"
        if (mode !== "replace" && mode !== "append") {
          throw new Error('mode must be "append" (default) or "replace"')
        }
        const result = core.writeMemoryFile(config.dir, args?.file, args?.section, args?.content, { mode })
        store.markDirty("memory_write")
        await triggerJjSnapshot()
        const size = core.formatBytes(result.size)
        const lines = `${result.lines} line${result.lines === 1 ? "" : "s"}`
        const delta = result.size - result.previousBytes
        const changed = `${delta >= 0 ? "+" : ""}${core.formatBytes(Math.abs(delta))}`
        const verb =
          result.action === "created-file"
            ? `Created ${result.rel} with section ${JSON.stringify(result.section.heading)}`
            : result.action === "created-section"
              ? `Added section ${JSON.stringify(result.section.heading)} to ${result.rel}`
              : result.action === "replaced-section"
                ? `Replaced section ${JSON.stringify(result.section.heading)} in ${result.rel}`
                : `Appended to section ${JSON.stringify(result.section.heading)} in ${result.rel}`
        const detail =
          result.action === "replaced-section"
            ? `${size}, ${lines} (was ${core.formatBytes(result.previousBytes)})`
            : result.created
              ? `${size}, ${lines}`
              : `${changed}, file ${core.formatBytes(result.previousBytes)} -> ${size}, ${result.previousLines} -> ${lines}`
        // Report the file's state, not the caller's own text: the block just
        // written is already known, the shape of the resulting file is not.
        const shape = [
          result.firstLine ? `first line: ${JSON.stringify(result.firstLine)}` : "empty file",
          result.headings > 0
            ? `${result.headings} heading${result.headings === 1 ? "" : "s"}, last: ${JSON.stringify(result.lastHeading)}`
            : "no headings",
        ].join(" · ")
        return {
          text: `${verb}: ${detail}.\n${shape}`,
        }
      },
    }),
  )

  // --- memory_edit --------------------------------------------------------
  tools.push(
    defineMemoryTool({
      name: "memory_edit",
      description: [
        "Replace exact text in an existing memory file. Use this instead of `edit` for memory: the tool",
        "runs inside the plugin, so it works in every session even when the session's file sandbox",
        "forbids writes outside the workspace. `oldText` must occur exactly once unless `replaceAll`",
        "is true; read the file first with `memory_read` when unsure of its exact text.",
      ].join("\n"),
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          file: {
            type: "string",
            description: "File name relative to the memory directory, e.g. `MEMORY.md` or `topic-slug.md`",
          },
          oldText: { type: "string", description: "Exact existing text to replace" },
          newText: { type: "string", description: "Replacement text" },
          replaceAll: { type: "boolean", description: "Replace every occurrence instead of requiring exactly one" },
        },
        required: ["file", "oldText", "newText"],
      },
      presentCall(args) {
        return {
          card: "generic",
          title: `Edit memory: ${typeof args?.file === "string" ? args.file : "file"}`,
          kind: "other",
        }
      },
      async execute(args, exec) {
        exec?.signal?.throwIfAborted?.()
        const result = core.editMemoryFile(config.dir, args?.file, args?.oldText, args?.newText, {
          replaceAll: args?.replaceAll === true,
        })
        store.markDirty("memory_edit")
        await triggerJjSnapshot()
        return {
          text: `Edited ${result.rel}: ${result.replaced} replacement${result.replaced === 1 ? "" : "s"}. File: ${core.formatBytes(result.previousBytes)} -> ${core.formatBytes(result.bytes)}.`,
        }
      },
    }),
  )

  // --- memory_delete ------------------------------------------------------
  tools.push(
    defineMemoryTool({
      name: "memory_delete",
      description: [
        "Delete one memory file, e.g. a removed or merged topic file. Use this instead of shelling out or",
        "relying on the file tools: it runs inside the plugin, so it works in every session even when the",
        "session's file sandbox forbids writes outside the workspace. If the file was indexed, remove its",
        "`MEMORY.md` line with `memory_edit` in the same step.",
      ].join("\n"),
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          file: {
            type: "string",
            description: "File name relative to the memory directory, e.g. `topic-slug.md`",
          },
        },
        required: ["file"],
      },
      presentCall(args) {
        return {
          card: "generic",
          title: `Delete memory: ${typeof args?.file === "string" ? args.file : "file"}`,
          kind: "other",
        }
      },
      async execute(args, exec) {
        exec?.signal?.throwIfAborted?.()
        const result = core.deleteMemoryFile(config.dir, args?.file)
        store.markDirty("memory_delete")
        await triggerJjSnapshot()
        return {
          text: `Deleted ${result.rel} (${core.formatBytes(result.bytes)}). If it was indexed, remove its line from MEMORY.md with memory_edit.`,
        }
      },
    }),
  )

  // --- memory_search ------------------------------------------------------
  tools.push(
    defineMemoryTool({
      name: "memory_search",
      description: [
        "Search the persistent memory directory with a local find/grep (no external tools, no index).",
        "Modes:",
        "- 'keyword' (default): every whitespace-separated term must appear in the file, case-insensitive;",
        "  #tags and [[links]] match literally.",
        "- 'regex': a JavaScript regular expression, matched line by line.",
        "Returns matching files with `file:line` and the matching lines across MEMORY.md, the topic",
        "files and past daily journal entries. Use it to find past decisions or the topic file that holds a fact.",
        "Use `memory_read` to see a whole file at the hits.",
      ].join("\n"),
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          query: { type: "string", description: "Keywords (all must match) or a JavaScript regular expression" },
          mode: { type: "string", enum: ["keyword", "regex"], description: "Search mode. Default: keyword." },
          limit: { type: "integer", description: "Maximum number of matching files to return (1-25, default 8)" },
        },
        required: ["query"],
      },
      presentCall(args) {
        return {
          card: "generic",
          title: `Search memory${typeof args?.query === "string" ? `: ${args.query.slice(0, 60)}` : ""}`,
          kind: "search",
        }
      },
      async execute(args, exec) {
        exec?.signal?.throwIfAborted?.()
        const result = searchMemory(config.dir, typeof args?.query === "string" ? args.query : "", {
          mode: args?.mode === "regex" ? "regex" : "keyword",
          limit: Number.isInteger(args?.limit) ? args.limit : undefined,
        })
        if (!result.ok) throw new Error(result.error)
        return { text: result.text }
      },
    }),
  )

  // --- memory_status ------------------------------------------------------
  tools.push(
    defineMemoryTool({
      name: "memory_status",
      description:
        "Report the persistent memory directory: where it is, the index status, topic files (name/size/updated), " +
        "and the active configuration. Use it when you need to know which memory files " +
        "exist, where to edit them, or why the injected snapshot looks stale.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      presentCall() {
        return { card: "generic", title: "Memory status", kind: "read" }
      },
      async execute() {
        const inventory = core.memoryInventory(config.dir)
        const lines = [
          "# Memory status",
          "",
          `- Memory dir: ${inventory.dir}`,
          `- MEMORY.md (index): ${inventory.index.exists ? `${inventory.index.chars} chars, updated ${inventory.index.updated}` : "missing"}`,
          `- Topic files: ${inventory.topics.length}`,
        ]
        for (const topic of inventory.topics.slice(0, 20)) lines.push(`  - ${topic.name} (${core.formatBytes(topic.bytes)}, updated ${topic.updated})`)
        if (inventory.topics.length > 20) lines.push(`  - ... and ${inventory.topics.length - 20} more`)
        lines.push(
          "- Search: local find/grep (keyword/regex, no external dependency, no index)",
          `- Daily journal: ${inventory.daily.files} file(s)${inventory.daily.latest ? `, latest ${inventory.daily.latest} (${core.formatBytes(inventory.daily.latestBytes ?? 0)}, updated ${inventory.daily.latestUpdated})` : ""}`,
          `- Snapshot: ${config.snapshot}${inventory.topics.length === 0 && !inventory.index.exists ? " (empty memory)" : ""}`,
          "",
          "## Configuration",
          `- memoryDir: ${config.dir}${config.dir === core.resolveMemoryDir({ env: process.env }) ? " (default)" : ""}`,
          `- snapshot: ${config.snapshot}`,
          `- runtime context order: ${config.contextOrder}`,
          `- system-prompt section order: ${config.sectionOrder}`,
          "",
          "Write sections of `MEMORY.md`, topic files and `daily/` journal entries with `memory_write`",
          "(section-scoped; `mode: append` default, or `replace`), or use `memory_edit` for exact text",
          "(plugin-owned, so the session file sandbox does not block them); keep MEMORY.md as the index and",
          "the journal for entries with long-term value.",
        )
        return { text: lines.join("\n") }
      },
    }),
  )

  return tools.map((tool) => ctx.tools.register(tool))
}

/**
 * @param {string} child absolute path
 * @param {string} parent absolute path
 * @returns {boolean}
 */
function isInside(child, parent) {
  const relative = path.relative(parent, child)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

/**
 * Plugin entry point: register tools, prompt contributions, and lifecycle
 * listeners. Called once per profile composition (Host-wide), so the memory
 * surface is shared by every session in this harness process.
 *
 * @param {object} ctx host context (tools, systemPrompt, fs, agents)
 * @param {unknown} rawConfig bundle row `config`
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const logger = ctx.logger ? ctx.logger(PLUGIN) : console
  const log = {
    debug: (...args) => (process.env.DSH_MEMORY_DEBUG === "1" ? logger.debug(...args) : undefined),
    info: (...args) => logger.info(...args),
    warn: (...args) => logger.warn(...args),
  }

  for (const warning of config.warnings) log.warn(warning)

  try {
    core.ensureDirs(config.dir)
  } catch (error) {
    log.warn("could not create the memory directory %s: %s", config.dir, error instanceof Error ? error.message : String(error))
  }

  const store = createSnapshotStore(config, log)
  store.refresh("plugin_start")

  // Static guidance lives in the system prompt (byte-stable per session).
  ctx.effect(() =>
    ctx.systemPrompt.section({
      name: GUIDANCE_SECTION,
      order: config.sectionOrder,
      interpolate: false,
      text: guidanceText(config),
    }),
  )

  const oneShot = config.snapshot === "once"
  let disposed = false
  ctx.effect(() => () => {
    disposed = true
  })

  // Legacy modes keep the live runtime-context section: the model then sees the
  // index at every request, and every memory change appends a fresh snapshot
  // message. `once` (the default) deliberately does not register it.
  if (!oneShot) {
    ctx.effect(() =>
      ctx.systemPrompt.context({
        name: SNAPSHOT_CONTEXT,
        order: config.contextOrder,
        interpolate: false,
        required: true,
        text: () => renderSnapshot(config, store),
      }),
    )
  }

  ctx.effect(() => registerTools(ctx, config, store))

  /**
   * Queue the snapshot for one live agent, unless its context already has it.
   *
   * Delivery is deferred one microtask: a `session/event` observer must not
   * append while another append is being published
   * (`session append cannot reenter ...`), and `agent/created` is likewise safer
   * outside the creation stack.
   *
   * @param {{session?: any, inject?: (message: any) => void}} agent
   * @param {string} why - diagnostic label for the store refresh
   */
  function scheduleSnapshot(agent, why) {
    if (agent?.session === undefined || typeof agent.inject !== "function") return
    queueMicrotask(() => {
      if (disposed) return
      if (hasSnapshotInContext(agent)) return
      store.refresh(why)
      try {
        agent.inject(createSnapshotMessage(renderSnapshot(config, store)))
      } catch (error) {
        log.warn("could not inject the memory snapshot: %s", error instanceof Error ? error.message : String(error))
      }
    })
  }

  // --- lifecycle ---------------------------------------------------------
  //
  // `once`: one injected snapshot per context epoch. The decision is read from
  // the session itself (surface + pending inbox), so a resume/fork that still
  // carries it gets nothing while a compaction that shadowed it gets one fresh
  // copy.
  ctx.on("agent/created", ({ agent, source }) => {
    // Every new session adopts the current disk state as its starting map.
    if (!oneShot) {
      store.refresh(`session_start:${source ?? "fresh"}`)
      return
    }
    scheduleSnapshot(agent, `session_start:${source ?? "fresh"}`)
  })

  // A compaction replaces surface nodes IN THE SAME AGENT — `/compact` calls
  // `compaction.compactNow()`, which never fires `agent/created`, so the
  // session-start hook above cannot see it. React to the durable end marker
  // instead: if the snapshot was inside the shadowed range the model just lost
  // it, and the next step must get the map back.
  if (oneShot) {
    ctx.on("session/event", (session, event) => {
      if (event?.type !== "compaction/end") return
      if (event.data?.error !== undefined) return
      const agent = ctx.agents.get(session.id)
      if (agent === undefined) return
      scheduleSnapshot(agent, "compaction_end")
    })
  }

  // Legacy modes only: keep the live text current between checkpoint reads. In
  // `once` mode nothing here can change what a session already received, so
  // these listeners are not registered at all.
  if (!oneShot) {
    // The model edits memory with its own file tools; DSH reports every
    // authoritative filesystem observation, so the next step sees its edit.
    ctx.on("fs/observed", (target) => {
      try {
        const hostPath = ctx.fs?.processPath?.(target)
        if (typeof hostPath === "string" && isInside(path.resolve(hostPath), config.dir)) store.markDirty("file_change")
      } catch {
        // Observation bookkeeping failures must never break a tool call.
      }
    })

    ctx.on("session/event", (session, event) => {
      if (event?.type !== "compaction/end") return
      // Compaction drops tool history from the request: refresh so the index the
      // model sees still matches disk (cheap insurance; file signatures usually
      // already cover it).
      store.markDirty("compaction_end")
    })
  }

  log.info("memory plugin active (dir=%s, snapshot=%s)", config.dir, config.snapshot)
}
