/**
 * Integration test for the dsh-memory Host plugin (v0.4: agent-maintained index +
 * topic files for long-term experience, local find/grep search, no TODO list).
 *
 * Runs the plugin's real `apply` against a minimal fake Cordis context (no
 * harness process needed), then exercises the registered tools, the prompt
 * contributions, and the lifecycle listeners against a temporary memory dir.
 *
 * Run with: node --test dsh-memory/test/integration.test.js
 */

import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { after, beforeEach, describe, it } from "node:test"

import { apply } from "../index.js"

/** Minimal stand-in for the Cordis plugin context this plugin uses. */
function createFakeContext() {
  const tools = new Map()
  const sections = []
  const contexts = []
  const handlers = new Map()
  const disposers = []
  const agentRegistry = new Map()

  const ctx = {
    effect(callback) {
      const produced = callback()
      for (const disposer of Array.isArray(produced) ? produced : [produced]) if (typeof disposer === "function") disposers.push(disposer)
      return () => {}
    },
    on(event, listener) {
      handlers.set(event, [...(handlers.get(event) ?? []), listener])
      return () => {}
    },
    tools: {
      register(definition) {
        if (tools.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`)
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    systemPrompt: {
      section(section) {
        sections.push(section)
        return () => {}
      },
      context(context) {
        contexts.push(context)
        return () => {}
      },
    },
    fs: {
      processPath(target) {
        return target?.hostPath
      },
    },
    agents: {
      get(id) {
        return agentRegistry.get(id)
      },
    },
    logger() {
      return { debug() {}, info() {}, warn() {}, error() {} }
    },
  }

  return {
    ctx,
    tools,
    sections,
    contexts,
    disposers,
    agents: agentRegistry,
    emit(event, ...args) {
      for (const listener of handlers.get(event) ?? []) listener(...args)
    },
    dispose() {
      for (const disposer of disposers) disposer()
    },
  }
}

function makeMemoryDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dsh-memory-int-"))
}

const exec = { agent: { id: "sess-0123456789abcdef" }, signal: new AbortController().signal }

describe("dsh-memory plugin — legacy snapshot: stable", () => {
  /** @type {string} */
  let dir
  /** @type {ReturnType<typeof createFakeContext>} */
  let fake
  /** @type {string[]} */
  const dirs = []

  beforeEach(() => {
    dir = makeMemoryDir()
    dirs.push(dir)
    fake = createFakeContext()
    apply(fake.ctx, { memoryDir: dir, snapshot: "stable" })
  })

  after(() => {
    for (const created of dirs) fs.rmSync(created, { recursive: true, force: true })
  })

  it("registers exactly six tools and no scratchpad/TODO surface", () => {
    assert.deepEqual([...fake.tools.keys()].sort(), [
      "memory_delete",
      "memory_edit",
      "memory_read",
      "memory_search",
      "memory_status",
      "memory_write",
    ])
    assert.equal(fake.sections.length, 1)
    assert.equal(fake.sections[0].name, "dsh-memory:guidance")
    assert.equal(fake.contexts.length, 1)
    assert.equal(fake.contexts[0].name, "dsh-memory:snapshot")
    assert.equal(fake.contexts[0].required, true)
    assert.doesNotMatch(fake.sections[0].text, /scratchpad/i, "guidance must not advertise a TODO list")

    for (const tool of fake.tools.values()) {
      assert.equal(tool.parameters.type, "object")
      assert.equal(typeof tool.execute, "function")
      assert.equal(typeof tool.output.render, "function")
    }
    assert.deepEqual(fake.tools.get("memory_write").parameters.required, ["file", "section", "content"])
    assert.deepEqual(fake.tools.get("memory_write").parameters.properties.mode.enum, ["replace", "append"])
  })

  it("declares every tool independent of the Session's execution host", () => {
    for (const [name, tool] of fake.tools) {
      assert.equal(tool.host, "independent", `${name} must stay callable on remote execution hosts`)
    }
  })

  it("reads memory files through the Host-side read tool with line windows", async () => {
    const read = fake.tools.get("memory_read")
    fs.writeFileSync(path.join(dir, "lines.md"), "one\ntwo\nthree\nfour\n")

    const all = await read.execute({ file: "lines.md" }, exec)
    assert.match(all.text, /^lines\.md \(lines 1-4 of 4\)/)
    assert.match(all.text, /1: one\n2: two\n3: three\n4: four/)
    assert.match(all.text, /\(End of file - total 4 lines\)/)

    const window = await read.execute({ file: "lines.md", offset: 2, limit: 2 }, exec)
    assert.match(window.text, /^lines\.md \(lines 2-3 of 4\)/)
    assert.match(window.text, /2: two\n3: three/)
    assert.match(window.text, /Use offset=4 to continue/)
    assert.doesNotMatch(window.text, /1: one|4: four/)

    const tail = await read.execute({ file: "lines.md", offset: 4, limit: 2 }, exec)
    assert.match(tail.text, /4: four/)
    assert.match(tail.text, /\(End of file - total 4 lines\)/)

    await assert.rejects(() => read.execute({ file: "missing.md" }, exec), /does not exist/)
    await assert.rejects(() => read.execute({ file: "../escape.md" }, exec), /memory directory/)
    await assert.rejects(() => read.execute({ file: "lines.md", offset: 5 }, exec), /out of range/)
    await assert.rejects(() => read.execute({ file: "lines.md", offset: 0 }, exec), /offset must be a positive integer/)
  })

  it("writes and edits memory files through the plugin, and the snapshot follows", async () => {
    const write = fake.tools.get("memory_write")
    const edit = fake.tools.get("memory_edit")

    const topic = await write.execute({ file: "pnpm.md", section: "# pnpm", content: "always pnpm, never npm" }, exec)
    assert.match(topic.text, /Created pnpm\.md with section "# pnpm"/)
    assert.equal(fs.readFileSync(path.join(dir, "pnpm.md"), "utf8"), "# pnpm\nalways pnpm, never npm\n")

    const index = await write.execute({ file: "MEMORY.md", section: "# Memory index", content: "Index of topics." }, exec)
    assert.match(index.text, /Created MEMORY\.md with section "# Memory index"/)

    const added = await write.execute(
      { file: "MEMORY.md", section: "## Preferences", content: "- [[pnpm]] — always pnpm #preference" },
      exec,
    )
    assert.match(added.text, /Added section "## Preferences" to MEMORY\.md/)
    const replaced = await write.execute(
      { file: "MEMORY.md", section: "## Preferences", content: "- [[pnpm]] — always pnpm #preference\n- [[git]] — jj", mode: "replace" },
      exec,
    )
    assert.match(replaced.text, /Replaced section "## Preferences" in MEMORY\.md/)

    const context = fake.contexts[0].text()
    assert.match(context, /\[\[pnpm\]\] — always pnpm #preference/)
    assert.match(context, /\[\[git\]\] — jj/)
    assert.match(context, /pnpm\.md \(\d+ B, updated /)

    const edited = await edit.execute({ file: "pnpm.md", oldText: "never npm", newText: "never npm or yarn" }, exec)
    assert.match(edited.text, /Edited pnpm\.md: 1 replacement/)
  })

  it("rejects writes that leave the memory surface or touch pi's scratchpad", async () => {
    const write = fake.tools.get("memory_write")
    await assert.rejects(() => write.execute({ file: "../escape.md", section: "# X", content: "x" }, exec), /memory directory/)
    await assert.rejects(() => write.execute({ file: path.join(dir, "abs.md"), section: "# X", content: "x" }, exec), /relative/)
    await assert.rejects(() => write.execute({ file: "SCRATCHPAD.md", section: "# X", content: "x" }, exec), /pi-memory/)
    await assert.rejects(() => write.execute({ file: "daily/notes.md", section: "# X", content: "x" }, exec), /YYYY-MM-DD/)
    await assert.rejects(() => write.execute({ file: "notes.txt", section: "# X", content: "x" }, exec), /Markdown/)
    await assert.rejects(() => write.execute({ file: "notes.md", section: "# X" }, exec), /content is required/)
  })

  it("requires a section and defaults mode to append", async () => {
    const write = fake.tools.get("memory_write")
    await assert.rejects(() => write.execute({ file: "no-section.md", content: "x" }, exec), /section is required/)
    assert.equal(fs.existsSync(path.join(dir, "no-section.md")), false)

    const created = await write.execute({ file: "default-mode.md", section: "# Title", content: "first" }, exec)
    assert.match(created.text, /Created default-mode\.md with section "# Title"/)
    await write.execute({ file: "default-mode.md", section: "# Title", content: "second" }, exec)
    assert.equal(fs.readFileSync(path.join(dir, "default-mode.md"), "utf8"), "# Title\nfirst\n\nsecond\n")

    await assert.rejects(
      () => write.execute({ file: "bad-mode.md", section: "# T", content: "x", mode: "overwrite" }, exec),
      /mode must be "append" \(default\) or "replace"/,
    )
    assert.equal(fs.existsSync(path.join(dir, "bad-mode.md")), false)
  })

  it("deletes a topic file", async () => {
    await fake.tools.get("memory_write").execute({ file: "gone.md", section: "# gone", content: "content" }, exec)
    const deleted = await fake.tools.get("memory_delete").execute({ file: "gone.md" }, exec)
    assert.match(deleted.text, /Deleted gone\.md/)
    assert.equal(fs.existsSync(path.join(dir, "gone.md")), false)
    await assert.rejects(() => fake.tools.get("memory_delete").execute({ file: "gone.md" }, exec), /does not exist/)
  })

  it("tells the model the memory directory even when memory is empty", () => {
    const context = fake.contexts[0].text()
    assert.match(context, /## Memory/)
    assert.match(context, new RegExp(`Memory dir: \`${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\``))
    assert.match(context, /Empty/)
    assert.equal(fs.existsSync(path.join(dir, "MEMORY.md")), false)
  })

  it("reflects files the agent creates directly (index + topic files)", () => {
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n\n## Prefs\n- [[package-manager]] — always pnpm #preference\n")
    fs.writeFileSync(path.join(dir, "package-manager.md"), "# Package manager\n\nAlways use pnpm, never npm.\n")

    const context = fake.contexts[0].text()
    assert.match(context, /### MEMORY\.md \(index\)/)
    assert.match(context, /\[\[package-manager\]\]/)
    assert.match(context, /### Topic files/)
    assert.match(context, /package-manager\.md \(\d+ B, updated /)
    assert.doesNotMatch(context, /### Daily log/)
  })

  it("refreshes the snapshot when the model edits a memory file (fs/observed)", () => {
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n")
    fake.emit("fs/observed", { hostPath: path.join(dir, "MEMORY.md") }, { kind: "present", version: "v2" })
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n\n- [[auth]] — token refresh is 15m #decision\n")
    const context = fake.contexts[0].text()
    assert.match(context, /token refresh is 15m/)

    // Observations outside the memory directory must not invalidate anything.
    const before = fake.contexts[0].text()
    fake.emit("fs/observed", { hostPath: "/tmp/elsewhere.md" }, { kind: "present", version: "v2" })
    assert.equal(fake.contexts[0].text(), before)
  })

  it("appends daily journal entries and reports them in status", async () => {
    const write = fake.tools.get("memory_write")
    const first = await write.execute(
      { file: "daily/2026-10-23.md", section: "## 10:00 — finding", content: "bind mounts survive packing" },
      exec,
    )
    assert.match(first.text, /Created daily\/2026-10-23\.md with section "## 10:00 — finding"/)
    assert.match(first.text, /first line: "## 10:00 — finding"/)
    const second = await write.execute(
      { file: "daily/2026-10-23.md", section: "## 11:00 — decision", content: "keep the original layer" },
      exec,
    )
    assert.match(second.text, /Added section "## 11:00 — decision" to daily\/2026-10-23\.md/)
    // The result must show the whole file growing, not only the added block.
    assert.match(second.text, /\+\d+ B, file \d+ B -> \d+ B, 2 -> 5 lines/)
    assert.match(second.text, /first line: "## 10:00 — finding"/)
    assert.match(second.text, /2 headings, last: "## 11:00 — decision"/)

    const third = await write.execute(
      { file: "daily/2026-10-23.md", section: "## 10:00 — finding", content: "also note the mount order" },
      exec,
    )
    assert.match(third.text, /Appended to section "## 10:00 — finding" in daily\/2026-10-23\.md/)

    const content = fs.readFileSync(path.join(dir, "daily", "2026-10-23.md"), "utf8")
    assert.match(content, /bind mounts survive packing\n\nalso note the mount order/)
    assert.match(content, /## 11:00 — decision\nkeep the original layer/)
    // The journal is never injected into the snapshot.
    assert.doesNotMatch(fake.contexts[0].text(), /bind mounts survive packing/)

    const status = await fake.tools.get("memory_status").execute({}, exec)
    assert.match(status.text, /Daily journal: 1 file\(s\), latest daily\/2026-10-23\.md/)

    const hit = await fake.tools.get("memory_search").execute({ query: "bind mounts" }, exec)
    assert.match(hit.text, /Found 1 of 1 matching file/)
    assert.match(hit.text, /daily\/2026-10-23\.md/)
  })

  it("snapshots the memory repo best-effort after writes, edits and deletes", async () => {
    const write = fake.tools.get("memory_write")
    const edit = fake.tools.get("memory_edit")
    const remove = fake.tools.get("memory_delete")
    const bin = path.join(dir, "bin")
    const marker = path.join(dir, "jj-calls.txt")
    fs.mkdirSync(bin)
    fs.mkdirSync(path.join(dir, ".jj"))
    fs.writeFileSync(path.join(bin, "jj"), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(marker)}\n`, { mode: 0o755 })
    const previousPath = process.env.PATH
    process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ""}`
    try {
      await write.execute({ file: "snap.md", section: "# Snap", content: "body" }, exec)
      await edit.execute({ file: "snap.md", oldText: "body", newText: "body2" }, exec)
      await remove.execute({ file: "snap.md" }, exec)
      const calls = fs.readFileSync(marker, "utf8").trim().split("\n")
      assert.equal(calls.length, 3)
      for (const call of calls) assert.match(call, /^-R .* util snapshot$/)
    } finally {
      process.env.PATH = previousPath
    }
  })

  it("searches memory files with local find/grep", async () => {
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n- [[package-manager]] — always pnpm #preference\n")
    fs.writeFileSync(path.join(dir, "package-manager.md"), "# Package manager\n\nAlways use pnpm, never npm.\n")

    // keyword mode is grep-like substring matching, so "npm" would also match
    // inside "pnpm"; use a term pair that only the topic file contains.
    const hit = await fake.tools.get("memory_search").execute({ query: "pnpm never" }, exec)
    assert.match(hit.text, /Found 1 of 1 matching file/)
    assert.match(hit.text, /package-manager\.md/)
    assert.match(hit.text, /> 3: Always use pnpm, never npm\./)

    const regex = await fake.tools.get("memory_search").execute({ query: "pnp?m", mode: "regex" }, exec)
    assert.match(regex.text, /matching file/)

    const miss = await fake.tools.get("memory_search").execute({ query: "kubernetes" }, exec)
    assert.match(miss.text, /No matches/)
    await assert.rejects(() => fake.tools.get("memory_search").execute({ query: "([", mode: "regex" }, exec))
  })

  it("reports memory status with paths, topics and configuration", async () => {
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n- [[x]] — y\n")
    fs.writeFileSync(path.join(dir, "x.md"), "# x\n\ny\n")
    fs.writeFileSync(path.join(dir, "SCRATCHPAD.md"), "# Scratchpad\n\n- [ ] pi-owned\n")

    const status = await fake.tools.get("memory_status").execute({}, exec)
    assert.match(status.text, /# Memory status/)
    assert.match(status.text, new RegExp(`Memory dir: ${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`))
    assert.match(status.text, /MEMORY\.md \(index\): \d+ chars/)
    assert.match(status.text, /Topic files: 1/)
    assert.match(status.text, /x\.md \(\d+ B/)
    assert.doesNotMatch(status.text, /Scratchpad/)
    assert.match(status.text, /snapshot: stable/)
    assert.match(status.text, /local|no external|find\/grep/i)
  })

  it("refreshes on agent creation and removes registrations on unload", () => {
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n- [[hello]] — world\n")
    fake.emit("agent/created", { agent: { id: "s" }, source: "resume" })
    assert.match(fake.contexts[0].text(), /\[\[hello\]\]/)

    fake.dispose()
    assert.equal(fake.tools.size, 0)
  })
})

/**
 * Minimal session stand-in: the surface scan the plugin uses (plus the log it
 * keeps for realism).
 * @param {{nodes?: number[], events?: Record<number, any>}} [input]
 */
function makeSession(input = {}) {
  const nodes = input.nodes ?? []
  const events = input.events ?? {}
  return {
    id: input.id ?? "sess-once",
    surface: { nodes },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => Object.values(events),
  }
}

describe("dsh-memory plugin — snapshot: once (default)", () => {
  /** @type {string} */
  let dir
  /** @type {string[]} */
  const dirs = []

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-memory-once-"))
    dirs.push(dir)
  })

  after(() => {
    for (const created of dirs) fs.rmSync(created, { recursive: true, force: true })
  })

  /** Fake context plus the agent/session surface the injection path needs. */
  function onceContext(input = {}) {
    const fake = createFakeContext()
    const injected = []
    const session = makeSession(input)
    const agent = { session, inbox: { nextStep: [], nextTurn: [] }, inject: (message) => injected.push(message) }
    fake.agents.set(session.id ?? "sess-once", agent)
    apply(fake.ctx, { memoryDir: dir })
    return { fake, agent, session, injected }
  }

  const flush = async () => {
    await Promise.resolve()
    await Promise.resolve()
  }

  it("registers guidance only — no runtime-context contribution", () => {
    const { fake } = onceContext()
    assert.equal(fake.sections.length, 1)
    assert.equal(fake.sections[0].name, "dsh-memory:guidance")
    assert.deepEqual(fake.contexts, [], "once mode must not register dsh-memory:snapshot as runtime context")
    assert.match(fake.sections[0].text, /once, at session start/)
    assert.match(fake.sections[0].text, /never because a file changed/)
    assert.match(fake.sections[0].text, /if a compaction dropped it/)
    assert.match(fake.sections[0].text, /memory_search/)
    assert.doesNotMatch(fake.sections[0].text, /NOT written by a tool/)
  })

  it("injects the snapshot exactly once, as its own context message", async () => {
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n- [[hello]] — world\n")
    fs.writeFileSync(path.join(dir, "hello.md"), "# hello\n")
    const { fake, agent, injected } = onceContext()

    fake.emit("agent/created", { agent, source: "fresh" })
    assert.deepEqual(injected, [], "delivery is deferred out of the listener")
    await flush()

    assert.equal(injected.length, 1)
    const [message] = injected
    assert.equal(message.role, "user")
    assert.equal(typeof message.id, "string")
    assert.equal(message.source.kind, "memory-snapshot")
    assert.equal(message.source.form, "snapshot")
    assert.equal(message.source.sections[0].name, "dsh-memory:snapshot")
    assert.match(message.content[0].text, /\[\[hello\]\]/)
    assert.match(message.source.sections[0].text, /\[\[hello\]\]/)
  })

  it("never injects again when memory files change or the session resumes", async () => {
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n- [[alpha]] — first\n")
    const first = onceContext()
    first.fake.emit("agent/created", { agent: first.agent, source: "fresh" })
    await flush()
    assert.equal(first.injected.length, 1)
    const snapshotMessage = first.injected[0]

    // The same session's surface still carries the message: a resumed agent and
    // any number of later memory writes must not queue another one.
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n- [[beta]] — second\n")
    fs.writeFileSync(path.join(dir, "beta.md"), "# beta\n")
    const resumed = onceContext({
      nodes: [3, 7],
      events: {
        3: { type: "user/message", data: { source: { kind: "user" } } },
        7: { type: "user/message", data: snapshotMessage },
      },
    })
    resumed.fake.emit("agent/created", { agent: resumed.agent, source: "resume" })
    await flush()
    assert.deepEqual(resumed.injected, [])
  })

  it("re-sends once after a compaction dropped the snapshot from the surface", async () => {
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n- [[alpha]] — first\n")
    const first = onceContext()
    first.fake.emit("agent/created", { agent: first.agent, source: "fresh" })
    await flush()
    const snapshotMessage = first.injected[0]

    // Compaction shadowed the snapshot: the event is still in the log, but it is
    // no longer a surface node, so the model lost it and the next agent start
    // (source: compaction) has to re-send the current map.
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n- [[alpha]] — first\n- [[gamma]] — third\n")
    const compacted = onceContext({
      nodes: [11],
      events: {
        7: { type: "user/message", data: snapshotMessage },
        11: { type: "user/message", data: { source: { kind: "user" } } },
      },
    })
    compacted.fake.emit("agent/created", { agent: compacted.agent, source: "compaction" })
    await flush()

    assert.equal(compacted.injected.length, 1)
    assert.match(compacted.injected[0].content[0].text, /gamma/)
  })

  it("does not queue a second copy while one is still pending in the inbox", async () => {
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n- [[alpha]] — first\n")
    const injected = { source: { kind: "memory-snapshot", form: "snapshot", sections: [] } }
    const pending = onceContext()
    pending.agent.inbox.nextStep.push(injected)
    pending.fake.emit("agent/created", { agent: pending.agent, source: "resume" })
    await flush()
    assert.deepEqual(pending.injected, [])
  })

  it("gives each separate session its own single snapshot", async () => {
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n- [[alpha]] — first\n")
    const a = onceContext()
    a.fake.emit("agent/created", { agent: a.agent, source: "fresh" })
    await flush()

    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n- [[alpha]] — first\n- [[beta]] — second\n")
    const b = onceContext()
    b.fake.emit("agent/created", { agent: b.agent, source: "fresh" })
    await flush()

    assert.equal(a.injected.length, 1)
    assert.equal(b.injected.length, 1)
    assert.doesNotMatch(a.injected[0].content[0].text, /beta/)
    assert.match(b.injected[0].content[0].text, /beta/)
  })

  it("reports the once mode in memory_status", async () => {
    const { fake } = onceContext()
    const status = await fake.tools.get("memory_status").execute({}, exec)
    assert.match(status.text, /snapshot: once/)
  })

  it("stops injecting after unload", async () => {
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n- [[alpha]] — first\n")
    const { fake, agent, injected } = onceContext()
    fake.dispose()
    fake.emit("agent/created", { agent, source: "fresh" })
    await flush()
    assert.deepEqual(injected, [])
  })

  it("re-sends when a compaction ends and the snapshot is gone from the surface", async () => {
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n- [[alpha]] — first\n")
    const ctxOnce = onceContext()
    ctxOnce.fake.emit("agent/created", { agent: ctxOnce.agent, source: "fresh" })
    await flush()
    const first = ctxOnce.injected[0]

    // /compact replaces surface nodes in the same agent: no agent/created, just
    // a durable compaction/end. The snapshot is no longer a surface node.
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n- [[alpha]] — first\n- [[delta]] — fourth\n")
    ctxOnce.session.surface.nodes.splice(0, ctxOnce.session.surface.nodes.length, 21)
    ctxOnce.session.eventAt = (seq) =>
      seq === 21 ? { type: "user/message", data: { source: { kind: "user" } } } : seq === 9 ? { type: "user/message", data: first } : undefined
    ctxOnce.fake.emit("session/event", ctxOnce.session, { type: "compaction/end", data: {} })
    await flush()

    assert.equal(ctxOnce.injected.length, 2)
    assert.match(ctxOnce.injected[1].content[0].text, /delta/)
  })

  it("does not re-send after a compaction that kept the snapshot on the surface", async () => {
    const snapshotMessage = { source: { kind: "memory-snapshot", form: "snapshot", sections: [] } }
    const ctxOnce = onceContext({
      nodes: [5],
      events: { 5: { type: "user/message", data: snapshotMessage } },
    })
    ctxOnce.fake.emit("session/event", ctxOnce.session, { type: "compaction/end", data: {} })
    await flush()
    assert.deepEqual(ctxOnce.injected, [])
  })

  it("ignores a failed compaction", async () => {
    const ctxOnce = onceContext()
    ctxOnce.fake.emit("session/event", ctxOnce.session, { type: "compaction/end", data: { error: "summary failed" } })
    await flush()
    assert.deepEqual(ctxOnce.injected, [])
  })

  it("warns instead of throwing when the agent cannot take the message", async () => {
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n- [[alpha]] — first\n")
    const fake = createFakeContext()
    const warnings = []
    fake.ctx.logger = () => ({ debug() {}, info() {}, warn: (message) => warnings.push(String(message)), error() {} })
    apply(fake.ctx, { memoryDir: dir })
    const agent = { session: makeSession(), inject() { throw new Error("agent is disposed") } }

    fake.emit("agent/created", { agent, source: "fresh" })
    await flush()

    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /could not inject the memory snapshot/)
  })
})
