/**
 * Contract check: validate every registered memory tool against the installed
 * DSH tool registry's own JSON-Schema subset validator.
 *
 * This is deliberately an *external* check (it imports the installed
 * `dsh-tools` package and the plugin's real `apply`), so a shape mistake in the
 * raw ToolDefinition objects fails here instead of at profile activation time.
 *
 * Usage:
 *   node scripts/check-contracts.mjs [path-to-dsh-tools | packages-root]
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

import { apply } from "../index.js"

const require = createRequire(import.meta.url)

/** @returns {string} absolute path to the installed dsh-tools entry. */
function resolveDshTools() {
  const explicit = process.argv[2]
  if (explicit && path.extname(explicit) === ".js") return explicit

  const roots = []
  if (explicit) roots.push(explicit)
  if (process.env.DSH_PACKAGES_ROOT) roots.push(process.env.DSH_PACKAGES_ROOT)
  if (process.env.DSH_INSTALL_DIR) roots.push(process.env.DSH_INSTALL_DIR)
  roots.push(process.env.DSH_HOME ?? path.join(os.homedir(), ".dsh"))

  const failures = []
  for (const root of roots) {
    for (const start of [root, path.join(root, "node_modules")]) {
      try {
        return require.resolve("@deepseek-ai/dsh-tools", { paths: [start] })
      } catch (error) {
        failures.push(`${start}: ${error?.code ?? String(error)}`)
      }
    }
  }
  throw new Error(
    "could not resolve @deepseek-ai/dsh-tools from the installed harness; " +
      "set DSH_INSTALL_DIR or pass its lib/index.js path or packages root as argv[2]\n" +
      failures.map((line) => `  ${line}`).join("\n"),
  )
}

function createFakeContext() {
  const tools = new Map()
  const sections = []
  const contexts = []
  return {
    tools,
    sections,
    contexts,
    ctx: {
      effect(callback) {
        const produced = callback()
        for (const disposer of Array.isArray(produced) ? produced : [produced]) void disposer
        return () => {}
      },
      on() {
        return () => {}
      },
      tools: {
        register(definition) {
          tools.set(definition.name, definition)
          return () => {}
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
      logger() {
        return { debug() {}, info() {}, warn() {}, error() {} }
      },
    },
  }
}

const dshToolsPath = resolveDshTools()
const { assertSupportedJsonSchema } = await import(pathToFileURL(dshToolsPath).href)

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-memory-contract-"))
const fake = createFakeContext()
apply(fake.ctx, { memoryDir: dir })

const failures = []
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
  if (typeof definition.output.render !== "function") failures.push(`${toolName}.output.render: must be a function`)
  if (typeof definition.execute !== "function") failures.push(`${toolName}.execute: must be a function`)
  if (typeof definition.description !== "string" || !definition.description.trim()) failures.push(`${toolName}.description: must be a non-empty string`)
}

if (fake.sections.length !== 1) failures.push(`expected exactly one prompt section, got ${fake.sections.length}`)
if (fake.contexts.length !== 0) {
  failures.push(`the default \`snapshot: "once"\` mode must register no runtime-context section, got ${fake.contexts.length}`)
}
// The legacy live mode still has to register its single runtime context.
const legacy = createFakeContext()
apply(legacy.ctx, { memoryDir: dir, snapshot: "stable" })
if (legacy.contexts.length !== 1) failures.push(`legacy \`snapshot: "stable"\` must register one prompt context, got ${legacy.contexts.length}`)
for (const contribution of [...fake.sections, ...fake.contexts]) {
  if (typeof contribution.name !== "string" || !contribution.name) failures.push("prompt contribution needs a name")
  if (typeof contribution.order !== "number" || !Number.isFinite(contribution.order)) failures.push(`${contribution.name}: order must be a finite number`)
  if (contribution.text === undefined) failures.push(`${contribution.name}: text must be a string or provider`)
}

fs.rmSync(dir, { recursive: true, force: true })

const tools = [...fake.tools.keys()].join(", ")
if (failures.length > 0) {
  console.error(`FAIL (${failures.length}):`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
console.log(`OK — ${fake.tools.size} tools validated against ${dshToolsPath}`)
console.log(`tools: ${tools}`)
console.log(`prompt: section ${fake.sections[0]?.name}#${fake.sections[0]?.order}, contexts now=${fake.contexts.length} legacy=${legacy.contexts.length}`)
