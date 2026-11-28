/**
 * Contract check: validate the plugin against the *installed* harness.
 *
 * This is deliberately an external check — it imports the installed
 * `@deepseek-ai/dsh-tools` and `@deepseek-ai/dsh-session-title` packages and
 * runs the plugin's real `apply`, so a shape mistake or a changed title-service
 * interface fails here instead of at profile activation time.
 *
 * Checks:
 *   1. every tool schema is inside the registry's supported JSON-Schema subset;
 *   2. the tool definition has the runtime fields the registry needs;
 *   3. the installed `SessionTitleService.rename`/`get` interfaces still match
 *      what the plugin calls, and `SessionTitleInvalidError` still names the
 *      empty-title rejection;
 *   4. an end-to-end call through the installed normalizer produces the
 *      accepted title the tool reports;
 *   5. the injected title context is a message shape the installed
 *      `createUserMessage` also produces, carrying the plugin's source kind and
 *      the `notice` form the client understands.
 *
 * Usage:
 *   node dsh-tool-session-title/scripts/check-contracts.mjs [packages-root]
 *
 * Defaults to the packages of the currently installed harness, resolved from
 * `DSH_INSTALL_DIR` (set inside a DSH session), `DSH_PACKAGES_ROOT`, or
 * `$DSH_HOME`. No machine-specific install directory is assumed.
 */

import * as fs from "node:fs"
import { createRequire } from "node:module"
import * as os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

import { apply, inject } from "../index.js"

const require = createRequire(import.meta.url)

/**
 * Resolve one package's entry from an installation anchor.
 *
 * `DSH_INSTALL_DIR` (set inside a running DSH session) is the same anchor the
 * harness uses to resolve its own packages. An explicit root (argv[2]),
 * `DSH_PACKAGES_ROOT`, or the profile's `$DSH_HOME` are fallbacks; no
 * machine-specific install directory is hard-coded.
 *
 * @param {string} packageName - installed package name
 * @param {string} [explicitRoot] - packages root passed as argv[2]
 * @returns {string} absolute path to the package entry
 */
function resolvePackage(packageName, explicitRoot) {
  const roots = []
  if (explicitRoot) roots.push(explicitRoot)
  if (process.env.DSH_PACKAGES_ROOT) roots.push(process.env.DSH_PACKAGES_ROOT)
  if (process.env.DSH_INSTALL_DIR) roots.push(process.env.DSH_INSTALL_DIR)
  roots.push(process.env.DSH_HOME ?? path.join(os.homedir(), ".dsh"))

  const failures = []
  for (const root of roots) {
    for (const start of [root, path.join(root, "node_modules")]) {
      try {
        return require.resolve(packageName, { paths: [start] })
      } catch (error) {
        failures.push(`${start}: ${error?.code ?? String(error)}`)
      }
    }
    const direct = path.join(root, packageName, "lib", "index.js")
    if (fs.existsSync(direct)) return direct
  }
  throw new Error(
    `could not resolve ${packageName} from the installed harness; ` +
      `set DSH_INSTALL_DIR or pass the packages root as argv[2]\n` +
      failures.map((line) => `  ${line}`).join("\n"),
  )
}

/** Minimal fake Cordis context for running `apply`. */
function createFakeContext() {
  const tools = new Map()
  const listeners = new Map()
  return {
    tools,
    emit(event, ...args) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(...args)
    },
    ctx: {
      effect(callback) {
        void callback()
        return () => {}
      },
      on(event, listener) {
        const bucket = listeners.get(event) ?? []
        bucket.push(listener)
        listeners.set(event, bucket)
        return () => {}
      },
      tools: {
        register(definition) {
          tools.set(definition.name, definition)
          return () => {}
        },
      },
      agents: {
        get() {
          return undefined
        },
      },
      sessionTitle: {
        rename() {
          throw new Error("contract check must not reach the real service")
        },
        get() {
          return undefined
        },
      },
      logger() {
        return { debug() {}, info() {}, warn() {}, error() {} }
      },
    },
  }
}

const failures = []
const root = process.argv[2]

// --- 1-2. tool schemas and definition shape --------------------------------
const dshToolsPath = resolvePackage("@deepseek-ai/dsh-tools", root)
const { assertSupportedJsonSchema } = await import(pathToFileURL(dshToolsPath).href)

const fake = createFakeContext()
apply(fake.ctx)
if (fake.tools.size !== 1) failures.push(`expected exactly one tool, got ${fake.tools.size}`)
if (JSON.stringify(inject) !== JSON.stringify(["tools", "sessionTitle", "agents"])) {
  failures.push(`inject must be ["tools", "sessionTitle", "agents"], got ${JSON.stringify(inject)}`)
}

for (const [toolName, definition] of fake.tools) {
  for (const [label, schema] of [
    ["parameters", definition.parameters],
    ["output.schema", definition.output.schema],
  ]) {
    try {
      assertSupportedJsonSchema(schema)
    } catch (error) {
      failures.push(`${toolName}.${label}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (definition.parameters?.type !== "object") failures.push(`${toolName}.parameters: root must be type "object"`)
  if (definition.parameters?.additionalProperties !== false) failures.push(`${toolName}.parameters: additionalProperties must be false`)
  if (!Array.isArray(definition.parameters?.required) || definition.parameters.required.length !== 1) {
    failures.push(`${toolName}.parameters: expected exactly one required parameter`)
  }
  if (typeof definition.output.render !== "function") failures.push(`${toolName}.output.render: must be a function`)
  if (typeof definition.execute !== "function") failures.push(`${toolName}.execute: must be a function`)
  if (typeof definition.description !== "string" || !definition.description.trim()) failures.push(`${toolName}.description: must be a non-empty string`)
}

// --- 3. installed title-service interface ---------------------------------
const titlePath = resolvePackage("@deepseek-ai/dsh-session-title", root)
const titleModule = await import(pathToFileURL(titlePath).href)
const { SessionTitleService, SessionTitleInvalidError, normalizeSessionTitle } = titleModule

if (typeof SessionTitleService?.prototype?.rename !== "function") {
  failures.push("installed SessionTitleService has no prototype.rename(session, title) method")
}
if (typeof SessionTitleService?.prototype?.get !== "function") {
  failures.push("installed SessionTitleService has no prototype.get(session) method")
}
if (!(SessionTitleInvalidError?.prototype instanceof Error)) {
  failures.push("installed SessionTitleInvalidError is not an Error subclass")
}

// --- 4. end-to-end call through the installed normalizer -------------------
if (!failures.some((failure) => failure.includes("SessionTitleService"))) {
  const normalized = normalizeSessionTitle("  Session   标题工具  ", 80)
  const fakeTitle = {
    rename(_session, title) {
      const accepted = normalizeSessionTitle(title, 80)
      if (accepted.length === 0) {
        throw Object.assign(new Error("session title must contain visible characters"), { name: "SessionTitleInvalidError" })
      }
      return { title: accepted, eventSeq: 0, updatedAt: 0, messageSeqs: [], source: { kind: "user" } }
    },
  }
  const toolsCtx = createFakeContext()
  toolsCtx.ctx.sessionTitle = fakeTitle
  apply(toolsCtx.ctx)
  const tool = toolsCtx.tools.get("set_session_title")
  const value = await tool.execute({ title: "  Session   标题工具  " }, { agent: { session: { id: "sess-contract" } } })
  if (value.title !== normalized) {
    failures.push(`execute returned "${value.title}" but the installed normalizer yields "${normalized}"`)
  }
  const rendered = tool.output.render({ title: "  Session   标题工具  " }, value)[0]?.text ?? ""
  if (!rendered.includes(normalized)) failures.push(`render output does not name the accepted title: ${rendered}`)
}

// --- 5. injected title context -------------------------------------------
const llmPath = resolvePackage("@deepseek-ai/dsh-llm", root)
const { createUserMessage, CONTEXT_SUMMARY_MAX_CHARS } = await import(pathToFileURL(llmPath).href)

const contextFake = createFakeContext()
const contextSession = { id: "sess-context" }
const injected = []
const contextAgent = { session: contextSession, inject: (message) => injected.push(message) }
contextFake.ctx.sessionTitle = {
  get: () => ({
    title: "Title context check",
    messageSeqs: [],
    source: { kind: "user" },
    eventSeq: 1,
    updatedAt: 0,
  }),
  rename() {
    throw new Error("contract check must not reach the real service")
  },
}
contextFake.ctx.agents = { get: () => contextAgent }
apply(contextFake.ctx)
contextFake.emit("agent/created", { agent: contextAgent, source: "resume" })
await Promise.resolve()
await Promise.resolve()

if (injected.length !== 1) {
  failures.push(`agent/created must inject exactly one title notice, got ${injected.length}`)
} else {
  const [notice] = injected
  const reference = createUserMessage({ content: notice.content, source: notice.source })
  const shape = (message) =>
    JSON.stringify({ role: message.role, keys: Object.keys(message).sort(), blocks: message.content.map((block) => block.type) })
  if (shape(notice) !== shape(reference)) {
    failures.push(`injected notice shape ${shape(notice)} differs from the installed createUserMessage shape ${shape(reference)}`)
  }
  if (notice.source?.kind !== "session-title") {
    failures.push(`injected notice source kind must be "session-title", got ${String(notice.source?.kind)}`)
  }
  if (notice.source?.form !== "notice") {
    failures.push(`injected notice source form must be "notice", got ${String(notice.source?.form)}`)
  }
  if (typeof notice.source?.summary !== "string" || notice.source.summary.length > CONTEXT_SUMMARY_MAX_CHARS) {
    failures.push(`injected notice summary must be a string of at most ${CONTEXT_SUMMARY_MAX_CHARS} characters`)
  }
  if (!notice.content?.[0]?.text?.includes("Title context check")) {
    failures.push("injected notice does not name the session title")
  }
}

if (failures.length > 0) {
  console.error(`FAIL (${failures.length}):`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}

console.log("OK — tool schemas, definition shape, title-service interface, normalizer roundtrip, and injected context shape validated")
console.log(`tools: ${[...fake.tools.keys()].join(", ")}`)
console.log(`packages: ${dshToolsPath}`)
console.log(`          ${titlePath}`)
console.log(`          ${llmPath}`)
