/**
 * Unit/integration tests for the dsh-tool-session-title Host plugin.
 *
 * Runs the plugin's real `apply` against a minimal fake Cordis context (no
 * harness process needed) and exercises both halves: the registered
 * `set_session_title` tool through a fake `sessionTitle` service, and the
 * injected title context through fake `agent/created` + `session/event`
 * dispatches.
 *
 * Run with: node --test dsh-tool-session-title/test/plugin.test.js
 */

import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { apply, inject, name } from "../index.js"

/** Collapse whitespace like the real title normalizer, keeping the test simple. */
function normalize(title) {
  return title.replace(/\s+/gu, " ").trim()
}

/**
 * Minimal stand-in for the Cordis plugin context this plugin uses.
 *
 * @param {{rename?: (session: unknown, title: string) => {title: string}, title?: (session: unknown) => object | undefined}} [options]
 */
function createFakeContext(options = {}) {
  const tools = new Map()
  const listeners = new Map()
  const agents = new Map()
  const disposers = []
  const calls = []
  const warned = []

  const sessionTitle = {
    rename(session, title) {
      calls.push({ session, title })
      const accepted = (options.rename ?? ((_session, raw) => ({ title: normalize(raw) })))(session, title)
      const snapshot = { ...accepted, source: { kind: "user" } }
      // The real service commits `session/title` inside rename, before it returns.
      ctx.emit("session/event", session, { type: "session/title", data: snapshot })
      return snapshot
    },
    get(session) {
      return options.title?.(session)
    },
  }

  const ctx = {
    effect(callback) {
      const produced = callback()
      const disposer = typeof produced === "function" ? produced : () => {}
      disposers.push(disposer)
      return disposer
    },
    on(event, listener) {
      const bucket = listeners.get(event) ?? []
      bucket.push(listener)
      listeners.set(event, bucket)
      return () => {
        const current = listeners.get(event) ?? []
        const index = current.indexOf(listener)
        if (index >= 0) current.splice(index, 1)
      }
    },
    emit(event, ...args) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(...args)
    },
    tools: {
      register(definition) {
        if (tools.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`)
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    agents: {
      get(id) {
        return agents.get(id)
      },
    },
    sessionTitle,
    logger() {
      return {
        debug() {},
        info() {},
        warn(message) {
          warned.push(message)
        },
        error() {},
      }
    },
  }

  return {
    ctx,
    tools,
    calls,
    agents,
    warned,
    /** Live agent stand-in that records injected context. */
    liveAgent(session) {
      const injected = []
      const agent = {
        session,
        injected,
        inbox: { nextStep: [], nextTurn: [] },
        inject(message) {
          injected.push(message)
          // The real agent.inject commits an inbox/spliced event, so the
          // pending queue is part of the session's visible state immediately.
          agent.inbox.nextStep.push(message)
        },
      }
      agents.set(session.id, agent)
      return agent
    },
    dispose() {
      for (const disposer of disposers.splice(0).reverse()) disposer()
    },
  }
}

/** Let the plugin's deferred delivery (one microtask) run. */
async function flush() {
  await Promise.resolve()
  await Promise.resolve()
}

/** A tool-run context as the agent loop supplies it. */
function runContext(session = { id: "sess-0123456789abcdef" }) {
  return { agent: { session }, signal: new AbortController().signal }
}

describe("dsh-tool-session-title", () => {
  it("declares the services it needs", () => {
    assert.equal(name, "tool-session-title")
    assert.deepEqual(inject, ["tools", "sessionTitle", "agents"])
  })

  it("registers exactly one tool named set_session_title", () => {
    const fake = createFakeContext()
    apply(fake.ctx)
    assert.deepEqual([...fake.tools.keys()], ["set_session_title"])

    const tool = fake.tools.get("set_session_title")
    assert.equal(typeof tool.execute, "function")
    assert.equal(typeof tool.output.render, "function")
    assert.equal(tool.parameters.type, "object")
    assert.equal(tool.parameters.additionalProperties, false)
    assert.deepEqual(tool.parameters.required, ["title"])
    assert.deepEqual(Object.keys(tool.parameters.properties), ["title"])
    assert.equal(tool.parameters.properties.title.type, "string")
    assert.ok(tool.description.length > 100)
  })

  it("renames the calling agent's session through the title service", async () => {
    const fake = createFakeContext()
    apply(fake.ctx)
    const session = { id: "sess-1" }
    const tool = fake.tools.get("set_session_title")

    const value = await tool.execute({ title: "Release checklist" }, runContext(session))

    assert.deepEqual(fake.calls, [{ session, title: "Release checklist" }])
    assert.deepEqual(value, { title: "Release checklist" })
    assert.equal(
      tool.output.render({ title: "Release checklist" }, value)[0].text,
      "Session title set to: Release checklist",
    )
  })

  it("reports when the service normalized the requested text", async () => {
    const fake = createFakeContext()
    apply(fake.ctx)
    const tool = fake.tools.get("set_session_title")

    const value = await tool.execute({ title: "  spaced    title  " }, runContext())
    assert.deepEqual(value, { title: "spaced title" })

    const rendered = tool.output.render({ title: "  spaced    title  " }, value)[0].text
    assert.match(rendered, /normalized the text/)
  })

  it("feeds the accepted title to the call card", () => {
    const fake = createFakeContext()
    apply(fake.ctx)
    const tool = fake.tools.get("set_session_title")

    assert.deepEqual(tool.presentCall({ title: "Session 标题工具" }), {
      card: "generic",
      title: "Set session title: Session 标题工具",
      kind: "edit",
    })
    assert.equal(tool.presentCall({}).title, "Set session title")
  })

  it("rejects a whitespace-only title without calling the service", async () => {
    const fake = createFakeContext()
    apply(fake.ctx)
    const tool = fake.tools.get("set_session_title")

    await assert.rejects(tool.execute({ title: "   " }, runContext()), /non-empty text/)
    assert.equal(fake.calls.length, 0)
  })

  it("rejects a title that normalizes to nothing, with a readable message", async () => {
    const fake = createFakeContext({
      rename() {
        const error = new Error("session title must contain visible characters")
        error.name = "SessionTitleInvalidError"
        throw error
      },
    })
    apply(fake.ctx)
    const tool = fake.tools.get("set_session_title")

    await assert.rejects(tool.execute({ title: "\u0007" }, runContext()), /no visible characters/)
  })

  it("surfaces other service failures unchanged", async () => {
    const fake = createFakeContext({
      rename() {
        throw new Error('session "sess-1" is not live in this store')
      },
    })
    apply(fake.ctx)
    const tool = fake.tools.get("set_session_title")

    await assert.rejects(tool.execute({ title: "x" }, runContext()), /is not live in this store/)
  })

  it("requires a caller agent", async () => {
    const fake = createFakeContext()
    apply(fake.ctx)
    const tool = fake.tools.get("set_session_title")

    await assert.rejects(tool.execute({ title: "x" }, { signal: new AbortController().signal }), /live agent session/)
    await assert.rejects(tool.execute({ title: "x" }, { agent: {}, signal: new AbortController().signal }), /current session/)
  })

  it("unregisters the tool when the plugin effect is disposed", () => {
    const fake = createFakeContext()
    apply(fake.ctx)
    assert.equal(fake.tools.size, 1)
    fake.dispose()
    assert.equal(fake.tools.size, 0)
  })

  describe("injected title context", () => {
    it("tells a starting agent the title the session already has", async () => {
      const session = { id: "sess-resumed" }
      const fake = createFakeContext({
        title: () => ({ title: "Release checklist", messageSeqs: [], source: { kind: "user" }, eventSeq: 12, updatedAt: 1 }),
      })
      const agent = fake.liveAgent(session)
      apply(fake.ctx)

      fake.ctx.emit("agent/created", { agent, source: "resume" })

      await flush()

      assert.equal(agent.injected.length, 1)
      const [notice] = agent.injected
      assert.equal(notice.role, "user")
      assert.match(notice.content[0].text, /Session title: "Release checklist"/)
      assert.match(notice.content[0].text, /not as a new instruction/)
      assert.match(notice.content[0].text, /set_session_title/)
      assert.deepEqual(
        { kind: notice.source.kind, form: notice.source.form, summary: notice.source.summary },
        { kind: "session-title", form: "notice", summary: 'Session title: "Release checklist".' },
      )
      assert.equal(typeof notice.id, "string")
      assert.ok(notice.id.length > 0)
    })

    it("does not repeat a resume announcement the log already carries", async () => {
      const session = {
        id: "sess-known",
        surface: { nodes: [3, 9] },
        eventAt(seq) {
          if (seq === 3) return { type: "user/message", data: { source: { kind: "user" } } }
          if (seq === 9) {
            return { type: "user/message", data: { source: { kind: "session-title", form: "notice", summary: 'Session title: "Release checklist".' } } }
          }
          return undefined
        },
      }
      const fake = createFakeContext({
        title: () => ({ title: "Release checklist", messageSeqs: [], source: { kind: "user" }, eventSeq: 9, updatedAt: 1 }),
      })
      const agent = fake.liveAgent(session)
      apply(fake.ctx)

      fake.ctx.emit("agent/created", { agent, source: "resume" })
      await flush()

      assert.deepEqual(agent.injected, [])
    })

    it("re-announces the title after a compaction dropped the notice", async () => {
      const session = { id: "sess-compacted", surface: { nodes: [] }, eventAt() { return undefined } }
      const fake = createFakeContext({
        title: () => ({ title: "Release checklist", messageSeqs: [], source: { kind: "user" }, eventSeq: 12, updatedAt: 1 }),
      })
      const agent = fake.liveAgent(session)
      apply(fake.ctx)

      fake.ctx.emit("agent/created", { agent, source: "resume" })
      await flush()
      assert.equal(agent.injected.length, 1)

      // Compaction shadows the notice from the surface and the inbox is claimed.
      session.surface.nodes.length = 0
      agent.inbox.nextStep.length = 0
      agent.inbox.nextTurn.length = 0
      fake.ctx.emit("agent/created", { agent, source: "compaction" })
      await flush()

      assert.equal(agent.injected.length, 2)
      assert.match(agent.injected[1].content[0].text, /Session title: "Release checklist"/)
    })

    it("does not repeat a title that is still waiting in the inbox", async () => {
      const session = { id: "sess-pending" }
      const fake = createFakeContext({
        title: () => ({ title: "Queued title", messageSeqs: [], source: { kind: "user" }, eventSeq: 4, updatedAt: 1 }),
      })
      const agent = fake.liveAgent(session)
      agent.inbox.nextStep.push({ source: { kind: "session-title", form: "notice", summary: 'Session title: "Queued title".' } })
      apply(fake.ctx)

      fake.ctx.emit("agent/created", { agent, source: "resume" })
      await flush()

      assert.deepEqual(agent.injected, [])
    })

    it("announces the current title when the log only names an older one", async () => {
      const session = {
        id: "sess-stale",
        surface: { nodes: [7] },
        eventAt(seq) {
          if (seq === 7) {
            return { type: "user/message", data: { source: { kind: "session-title", form: "notice", summary: 'Session title: "Old title".' } } }
          }
          return undefined
        },
      }
      const fake = createFakeContext({
        title: () => ({ title: "New title", messageSeqs: [], source: { kind: "user" }, eventSeq: 11, updatedAt: 1 }),
      })
      const agent = fake.liveAgent(session)
      apply(fake.ctx)

      fake.ctx.emit("agent/created", { agent, source: "resume" })
      await flush()

      assert.equal(agent.injected.length, 1)
      assert.match(agent.injected[0].content[0].text, /Session title changed from "Old title" to "New title"/)
    })

    it("says nothing when a fresh session has no title yet", async () => {      const session = { id: "sess-fresh" }
      const fake = createFakeContext({ title: () => undefined })
      const agent = fake.liveAgent(session)
      apply(fake.ctx)

      fake.ctx.emit("agent/created", { agent, source: "fresh" })

      await flush()

      assert.deepEqual(agent.injected, [])
    })

    it("injects the first revision as the session's title", async () => {
      const session = { id: "sess-fresh" }
      const fake = createFakeContext({ title: () => undefined })
      const agent = fake.liveAgent(session)
      apply(fake.ctx)
      fake.ctx.emit("agent/created", { agent, source: "fresh" })

      await flush()

      fake.ctx.emit("session/event", session, {
        type: "session/title",
        data: { title: "新增会话标题注入", messageSeqs: [3], source: { kind: "fallback" } },
      })
      await flush()

      assert.equal(agent.injected.length, 1)
      assert.match(agent.injected[0].content[0].text, /Session title: "新增会话标题注入" \(derived automatically from the first message\)/)
    })

    it("reports a later revision as a change from the announced title", async () => {
      const session = { id: "sess-live" }
      const fake = createFakeContext({ title: () => undefined })
      const agent = fake.liveAgent(session)
      apply(fake.ctx)
      fake.ctx.emit("session/event", session, {
        type: "session/title",
        data: { title: "Old title", messageSeqs: [3], source: { kind: "fallback" } },
      })
      await flush()
      fake.ctx.emit("session/event", session, {
        type: "session/title",
        data: { title: "New title", messageSeqs: [], source: { kind: "user" } },
      })
      await flush()

      assert.equal(agent.injected.length, 2)
      const [latest] = agent.injected.slice(-1)
      assert.match(latest.content[0].text, /Session title changed from "Old title" to "New title" \(renamed by the user\)/)
      assert.equal(latest.source.summary, 'Session title changed from "Old title" to "New title".')
    })

    it("does not repeat a title the agent already knows", async () => {
      const session = { id: "sess-same" }
      const fake = createFakeContext({ title: () => undefined })
      const agent = fake.liveAgent(session)
      apply(fake.ctx)
      const event = { type: "session/title", data: { title: "Stable", messageSeqs: [1], source: { kind: "fallback" } } }

      fake.ctx.emit("session/event", session, event)
      fake.ctx.emit("session/event", session, event)
      await flush()

      assert.equal(agent.injected.length, 1)
    })

    it("delivers outside the observed append publication", async () => {
      const session = { id: "sess-reentry" }
      const fake = createFakeContext({ title: () => undefined })
      const agent = fake.liveAgent(session)
      apply(fake.ctx)

      fake.ctx.emit("session/event", session, {
        type: "session/title",
        data: { title: "Deferred", messageSeqs: [1], source: { kind: "fallback" } },
      })
      // Injecting while the title append is still publishing would throw
      // `session append cannot reenter ...`, so nothing may happen yet.
      assert.deepEqual(agent.injected, [])

      await flush()
      assert.equal(agent.injected.length, 1)
    })

    it("ignores title events for sessions with no live agent", async () => {
      const session = { id: "sess-cold" }
      const fake = createFakeContext({ title: () => undefined })
      apply(fake.ctx)

      fake.ctx.emit("session/event", session, {
        type: "session/title",
        data: { title: "Cold", messageSeqs: [1], source: { kind: "fallback" } },
      })
      await flush()

      assert.deepEqual(fake.agents.size, 0)
    })

    it("does not echo a rename made by its own tool", async () => {
      const session = { id: "sess-tool" }
      const fake = createFakeContext({ title: () => undefined })
      const agent = fake.liveAgent(session)
      apply(fake.ctx)

      await fake.tools.get("set_session_title").execute({ title: "Tool set title" }, { agent })

      assert.deepEqual(agent.injected, [])
    })

    it("announces the next change after a tool rename, from the tool's title", async () => {
      const session = { id: "sess-tool" }
      const fake = createFakeContext({ title: () => undefined })
      const agent = fake.liveAgent(session)
      apply(fake.ctx)
      await fake.tools.get("set_session_title").execute({ title: "Tool set title" }, { agent })

      fake.ctx.emit("session/event", session, {
        type: "session/title",
        data: { title: "Renamed by hand", messageSeqs: [], source: { kind: "user" } },
      })
      await flush()

      assert.equal(agent.injected.length, 1)
      assert.match(agent.injected[0].content[0].text, /from "Tool set title" to "Renamed by hand"/)
    })

    it("warns instead of throwing when a notice cannot be queued", async () => {
      const session = { id: "sess-disposed" }
      const fake = createFakeContext({ title: () => undefined })
      const agent = {
        session,
        inject() {
          throw new Error("agent is disposed")
        },
      }
      fake.agents.set(session.id, agent)
      apply(fake.ctx)

      fake.ctx.emit("session/event", session, {
        type: "session/title",
        data: { title: "Doomed", messageSeqs: [1], source: { kind: "fallback" } },
      })
      await flush()

      assert.equal(fake.warned.length, 1)
      assert.match(fake.warned[0], /not delivered as context/)
    })

    it("bounds the notice summary to the shared context-summary length", async () => {
      const session = { id: "sess-long" }
      const long = "很".repeat(200)
      const fake = createFakeContext({ title: () => undefined })
      const agent = fake.liveAgent(session)
      apply(fake.ctx)

      fake.ctx.emit("session/event", session, {
        type: "session/title",
        data: { title: long, messageSeqs: [1], source: { kind: "fallback" } },
      })
      await flush()

      assert.equal(agent.injected[0].source.summary.length, 120)
      assert.ok(agent.injected[0].source.summary.endsWith("…"))
    })

    it("stops injecting after the plugin effect is disposed", async () => {
      const session = { id: "sess-unload" }
      const fake = createFakeContext({ title: () => undefined })
      const agent = fake.liveAgent(session)
      apply(fake.ctx)
      fake.dispose()

      fake.ctx.emit("session/event", session, {
        type: "session/title",
        data: { title: "After unload", messageSeqs: [1], source: { kind: "fallback" } },
      })
      await flush()

      assert.deepEqual(agent.injected, [])
    })
  })
})
