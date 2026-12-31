/**
 * Unit tests for dsh-memory core (index/topic layout, writes, context).
 * Run: node --test dsh-memory/test/core.test.js
 */

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { after, describe, it } from "node:test"

import * as core from "../lib/core.js"

/** @type {string[]} */
const tempDirs = []

/** @returns {string} */
function makeDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-memory-core-"))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
})

describe("paths", () => {
  it("resolves configDir > DSH_MEMORY_DIR > DSH_HOME/memory > ~/.dsh/memory", () => {
    assert.equal(core.resolveMemoryDir({ configDir: "/a/b", env: { DSH_MEMORY_DIR: "/c", DSH_HOME: "/d" } }), path.resolve("/a/b"))
    assert.equal(core.resolveMemoryDir({ env: { DSH_MEMORY_DIR: "/c", DSH_HOME: "/d" } }), path.resolve("/c"))
    assert.equal(core.resolveMemoryDir({ env: { DSH_HOME: "/d" } }), path.resolve("/d/memory"))
    assert.equal(core.resolveMemoryDir({ env: { HOME: "/home/u" } }), path.resolve("/home/u/.dsh/memory"))
  })

  it("derives the reserved file paths and creates the memory directory", () => {
    const root = path.join(os.tmpdir(), `dsh-memory-paths-${process.pid}-${Date.now()}`)
    const paths = core.memoryPaths(root)
    assert.equal(paths.indexFile, path.join(root, "MEMORY.md"))
    assert.equal(fs.existsSync(root), false)
    core.ensureDirs(root)
    assert.ok(fs.existsSync(root))
    fs.rmSync(root, { recursive: true, force: true })
  })
})

describe("inventory", () => {
  it("lists index, topics and nested files, skipping non-markdown/hidden/legacy/pi-owned files", () => {
    const dir = makeDir()
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n\n- [[pnpm]] — always pnpm\n")
    fs.writeFileSync(path.join(dir, "pnpm.md"), "# pnpm\n\nalways pnpm\n")
    // SCRATCHPAD.md belongs to pi-memory in a shared dir: never part of this surface.
    fs.writeFileSync(path.join(dir, "SCRATCHPAD.md"), "# Scratchpad\n\n- [ ] fix auth\n")
    fs.mkdirSync(path.join(dir, "sub"))
    fs.writeFileSync(path.join(dir, "sub", "nested.md"), "# nested\n")
    fs.mkdirSync(path.join(dir, "recovery"))
    fs.writeFileSync(path.join(dir, "recovery", "old.json"), "{}")
    fs.mkdirSync(path.join(dir, "daily"))
    fs.writeFileSync(path.join(dir, "daily", "2026-10-22.md"), "journal")
    fs.writeFileSync(path.join(dir, "ignored.txt"), "no")
    fs.writeFileSync(path.join(dir, ".hidden.md"), "no")
    fs.mkdirSync(path.join(dir, ".git"))
    fs.writeFileSync(path.join(dir, ".git", "x.md"), "no")

    const files = core.listMemoryFiles(dir)
    assert.deepEqual(
      files.map((file) => file.rel),
      ["MEMORY.md", "pnpm.md", "sub/nested.md"],
    )
    assert.deepEqual(
      files.map((file) => file.kind),
      ["index", "topic", "topic"],
    )

    const inventory = core.memoryInventory(dir)
    assert.equal(inventory.index.exists, true)
    assert.equal(inventory.index.chars, "# Memory index\n\n- [[pnpm]] — always pnpm\n".length)
    assert.deepEqual(inventory.topics.map((topic) => topic.name), ["pnpm.md", "sub/nested.md"])
    assert.ok(inventory.topics.every((topic) => topic.updated.length === 16))
    // Daily journal files stay out of the topic surface but are inventoried separately.
    assert.equal(inventory.daily.files, 1)
    assert.equal(inventory.daily.latest, "daily/2026-10-22.md")
  })

  it("changes the directory signature when files are added or resized", () => {
    const dir = makeDir()
    const empty = core.memorySignature(dir)
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "abc")
    const withIndex = core.memorySignature(dir)
    assert.notEqual(empty, withIndex)
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "abcdef")
    assert.notEqual(core.memorySignature(dir), withIndex)
  })
})

describe("preview", () => {
  it("truncates by lines and characters in start/end/middle modes", () => {
    const text = Array.from({ length: 10 }, (_, index) => `line ${index}`).join("\n")
    const start = core.buildPreview(text, { maxLines: 3, mode: "start" })
    assert.equal(start.preview, "line 0\nline 1\nline 2")
    assert.equal(start.truncated, true)
    const end = core.buildPreview(text, { maxLines: 3, mode: "end" })
    assert.equal(end.preview, "line 7\nline 8\nline 9")
    const middle = core.buildPreview(text, { maxLines: 3, mode: "middle" })
    assert.match(middle.preview, /^line 0\n\.\.\. \(truncated\) \.\.\.\nline 9$/)
    const chars = core.buildPreview("x".repeat(50), { maxLines: 5, maxChars: 10 })
    assert.equal(chars.preview.length, 10)
  })

  it("renders labelled preview blocks and byte sizes", () => {
    assert.equal(core.formatPreviewBlock("Topic", ""), "Topic: empty.")
    assert.match(core.formatPreviewBlock("Topic", "a\nb"), /^Topic \(2 lines, 3 chars\)\n\na\nb$/)
    assert.equal(core.formatBytes(999), "999 B")
    assert.equal(core.formatBytes(2048), "2.0 KB")
    assert.equal(core.formatBytes(3 * 1024 * 1024), "3.0 MB")
  })
})

describe("context injection", () => {
  it("returns an empty string for an empty memory directory", () => {
    const dir = makeDir()
    assert.equal(core.buildMemoryContext(dir), "")
  })

  it("injects the index and topic listing, and never pi's scratchpad", () => {
    const dir = makeDir()
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n\n## Prefs\n- [[pnpm]] — always pnpm #preference\n")
    fs.writeFileSync(path.join(dir, "pnpm.md"), "# pnpm\n\nalways pnpm, never npm\n")
    fs.writeFileSync(path.join(dir, "SCRATCHPAD.md"), "# Scratchpad\n\n- [ ] fix auth\n- [x] done item\n")

    const context = core.buildMemoryContext(dir)
    assert.match(context, /Memory dir: `.*dsh-memory-core-/)
    assert.match(context, /## Memory/)
    assert.match(context, /### MEMORY\.md \(index\)/)
    assert.match(context, /\[\[pnpm\]\]/)
    assert.match(context, /### Topic files/)
    assert.match(context, /pnpm\.md \(\d+ B, updated \d{4}-\d{2}-\d{2} \d{2}:\d{2}\)/)
    assert.doesNotMatch(context, /Scratchpad/)
    assert.doesNotMatch(context, /fix auth/)
  })

  it("caps the total context and shows a truncation marker", () => {
    const dir = makeDir()
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# index\n" + "x".repeat(20000))
    const context = core.buildMemoryContext(dir, { limits: { ...core.LIMITS, contextMaxChars: 500 } })
    assert.ok(context.length <= 500)
    assert.match(context, /truncated/)
  })

  it("points at the memory tools and a starting map instead of a refresh on file changes", () => {
    const dir = makeDir()
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n\n- [[pnpm]] — always pnpm\n")
    const context = core.buildMemoryContext(dir)
    // v0.6 injects the snapshot once per context epoch and owns the write path:
    // the header must not tell the model to use the generic file tools or that
    // the snapshot refreshes when files change.
    assert.match(context, /memory_write/)
    assert.match(context, /memory_edit/)
    assert.match(context, /memory_read/)
    assert.match(context, /starting map/)
    assert.match(context, /read `MEMORY\.md`/)
    assert.doesNotMatch(context, /refreshes when memory files change/)
    assert.doesNotMatch(context, /Edit these files directly with your file\s+tools/)
  })
})

describe("memory file writes", () => {
  it("creates, appends and replaces sections without touching the rest of the file", () => {
    const dir = makeDir()

    const created = core.writeMemoryFile(dir, "MEMORY.md", "# Memory index", "The map, not the territory.")
    assert.equal(created.rel, "MEMORY.md")
    assert.equal(created.action, "created-file")
    assert.equal(created.created, true)
    assert.equal(fs.readFileSync(path.join(dir, "MEMORY.md"), "utf8"), "# Memory index\nThe map, not the territory.\n")

    const added = core.writeMemoryFile(dir, "MEMORY.md", "## Rules", "1. first rule")
    assert.equal(added.action, "created-section")
    assert.equal(added.section.heading, "## Rules")

    const appended = core.writeMemoryFile(dir, "MEMORY.md", "## Rules", "2. second rule")
    assert.equal(appended.action, "appended-section")
    assert.ok(appended.size > added.size)
    assert.equal(
      fs.readFileSync(path.join(dir, "MEMORY.md"), "utf8"),
      "# Memory index\nThe map, not the territory.\n\n## Rules\n1. first rule\n\n2. second rule\n",
    )

    core.writeMemoryFile(dir, "MEMORY.md", "## Other", "keep me")
    const replaced = core.writeMemoryFile(dir, "MEMORY.md", "## Rules", "only rule now", { mode: "replace" })
    assert.equal(replaced.action, "replaced-section")
    assert.equal(
      fs.readFileSync(path.join(dir, "MEMORY.md"), "utf8"),
      "# Memory index\nThe map, not the territory.\n\n## Rules\nonly rule now\n\n## Other\nkeep me\n",
    )
    assert.throws(() => core.writeMemoryFile(dir, "MEMORY.md", "## Missing", "x", { mode: "replace" }), /was not found/)

    const nested = core.writeMemoryFile(dir, "topics/pnpm.md", "# pnpm", "always pnpm")
    assert.equal(nested.created, true)
    assert.equal(nested.rel, "topics/pnpm.md")

    const edited = core.editMemoryFile(dir, "topics/pnpm.md", "always pnpm", "always pnpm, never npm")
    assert.equal(edited.replaced, 1)
    assert.match(fs.readFileSync(path.join(dir, "topics/pnpm.md"), "utf8"), /never npm/)

    const deleted = core.deleteMemoryFile(dir, "topics/pnpm.md")
    assert.equal(deleted.rel, "topics/pnpm.md")
    assert.equal(fs.existsSync(path.join(dir, "topics/pnpm.md")), false)
    assert.throws(() => core.deleteMemoryFile(dir, "topics/pnpm.md"), /does not exist/)
  })

  it("requires a section and a valid mode, and resolves sections by title or heading level", () => {
    const dir = makeDir()
    assert.throws(() => core.writeMemoryFile(dir, "x.md", "", "body"), /section is required/)
    assert.throws(() => core.writeMemoryFile(dir, "x.md", "## X", "body", { mode: "overwrite" }), /mode must be/)
    assert.throws(() => core.writeMemoryFile(dir, "x.md", "## X"), /content is required/)

    fs.writeFileSync(path.join(dir, "x.md"), "# Title\n\n## Same\none\n\n### Same\ntwo\n\n## Next\nthree\n")
    assert.throws(() => core.writeMemoryFile(dir, "x.md", "Same", "x"), /ambiguous/)
    core.writeMemoryFile(dir, "x.md", "## Same", "ONE")
    const after = fs.readFileSync(path.join(dir, "x.md"), "utf8")
    assert.equal(after, "# Title\n\n## Same\none\n\nONE\n\n### Same\ntwo\n\n## Next\nthree\n")
    core.writeMemoryFile(dir, "x.md", "### Same", "TWO", { mode: "replace" })
    assert.match(fs.readFileSync(path.join(dir, "x.md"), "utf8"), /### Same\nTWO\n\n## Next/)

    // Headings inside fenced code blocks are content, not sections.
    fs.writeFileSync(path.join(dir, "fence.md"), "# T\n\n```sh\n## not a heading\n```\n\n## Real\nold\n")
    core.writeMemoryFile(dir, "fence.md", "## Real", "new", { mode: "replace" })
    assert.match(fs.readFileSync(path.join(dir, "fence.md"), "utf8"), /```sh\n## not a heading\n```\n\n## Real\nnew\n/)

    // Plain titles choose a level: `#` in a new/headingless file, `##` otherwise.
    core.writeMemoryFile(dir, "plain.md", "Title", "body")
    assert.equal(core.readFileSafe(path.join(dir, "plain.md")), "# Title\nbody\n")
    core.writeMemoryFile(dir, "plain.md", "Extra", "more")
    assert.match(core.readFileSafe(path.join(dir, "plain.md")), /\n## Extra\nmore\n$/)
  })

  it("reads memory files as line-numbered windows and stays inside the memory surface", () => {
    const dir = makeDir()
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "a\nb\nc\nd\n")

    const all = core.readMemoryFile(dir, "MEMORY.md")
    assert.equal(all.startLine, 1)
    assert.equal(all.endLine, 4)
    assert.equal(all.totalLines, 4)
    assert.equal(all.truncated, false)
    assert.match(all.text, /^MEMORY\.md \(lines 1-4 of 4\)/)
    assert.match(all.text, /1: a\n2: b\n3: c\n4: d/)
    assert.match(all.text, /\(End of file - total 4 lines\)/)

    const window = core.readMemoryFile(dir, "MEMORY.md", { offset: 2, limit: 2 })
    assert.match(window.text, /^MEMORY\.md \(lines 2-3 of 4\)/)
    assert.match(window.text, /2: b\n3: c/)
    assert.match(window.text, /Use offset=4 to continue/)
    assert.doesNotMatch(window.text, /1: a|4: d/)
    assert.equal(window.truncated, true)

    const tail = core.readMemoryFile(dir, "MEMORY.md", { offset: 4, limit: 2 })
    assert.match(tail.text, /4: d/)
    assert.match(tail.text, /\(End of file - total 4 lines\)/)

    assert.throws(() => core.readMemoryFile(dir, "MEMORY.md", { offset: 0 }), /offset must be a positive integer/)
    assert.throws(() => core.readMemoryFile(dir, "MEMORY.md", { limit: core.READ_LIMITS.maxLines + 1 }), /limit must be an integer/)
    assert.throws(() => core.readMemoryFile(dir, "MEMORY.md", { offset: 5 }), /out of range/)
    assert.throws(() => core.readMemoryFile(dir, "missing.md"), /does not exist/)
    assert.throws(() => core.readMemoryFile(dir, "SCRATCHPAD.md"), /pi-memory/)
    assert.throws(() => core.readMemoryFile(dir, "../escape.md"), /memory directory/)
  })

  it("appends daily journal entries and keeps them out of the topic surface", () => {
    const dir = makeDir()
    const first = core.writeMemoryFile(dir, "daily/2026-10-23.md", "## 10:00 — decision", "use pnpm")
    assert.equal(first.created, true)
    assert.equal(first.action, "created-file")
    assert.equal(first.previousBytes, 0)
    assert.equal(first.size, Buffer.byteLength("## 10:00 — decision\nuse pnpm\n", "utf8"))
    assert.equal(core.readFileSafe(path.join(dir, "daily", "2026-10-23.md")), "## 10:00 — decision\nuse pnpm\n")

    const second = core.writeMemoryFile(dir, "daily/2026-10-23.md", "## 11:00 — lesson", "bind mounts survive pack")
    assert.equal(second.created, false)
    assert.equal(second.action, "created-section")
    assert.equal(second.previousBytes, first.size)
    const suffix = "\n## 11:00 — lesson\nbind mounts survive pack\n"
    assert.equal(second.size, first.size + Buffer.byteLength(suffix, "utf8"))
    const content = core.readFileSafe(path.join(dir, "daily", "2026-10-23.md"))
    assert.match(content, /use pnpm[\s\S]*bind mounts survive pack/)

    // Daily files are never listed as topics and never injected, but they are counted and searchable.
    assert.deepEqual(core.listMemoryFiles(dir), [])
    assert.deepEqual(core.listDailyFiles(dir).map((file) => file.rel), ["daily/2026-10-23.md"])
    const inventory = core.memoryInventory(dir)
    assert.equal(inventory.daily.files, 1)
    assert.equal(inventory.daily.latest, "daily/2026-10-23.md")
    assert.doesNotMatch(core.buildMemoryContext(dir), /bind mounts survive pack/)
  })

  it("never drops the existing text of an appended file", () => {
    const dir = makeDir()
    const original = "# Topic\n\n- old fact A\n- old fact B\n\n## Old\nold section\n"
    fs.writeFileSync(path.join(dir, "topic.md"), original)
    const result = core.writeMemoryFile(dir, "topic.md", "## 2026-12-09", "- new fact")
    const content = core.readFileSafe(path.join(dir, "topic.md"))
    assert.ok(content.startsWith(original), "the previous content must stay at the head of the file")
    assert.match(content, /new fact\n$/)
    assert.equal(result.previousBytes, Buffer.byteLength(original, "utf8"))
    assert.equal(result.size, Buffer.byteLength(content, "utf8"))
    assert.equal(result.previousLines, 7)
    assert.equal(result.lines, 10)
    assert.equal(result.firstLine, "# Topic")
  })

  it("keeps every block when several appends race", async () => {
    const dir = makeDir()
    core.writeMemoryFile(dir, "daily/2026-10-23.md", "## Entries", "")
    const blocks = 8
    const script = `
      import * as core from ${JSON.stringify(new URL("../lib/core.js", import.meta.url).href)}
      const [, dir, n] = process.argv
      core.writeMemoryFile(dir, "daily/2026-10-23.md", "## Entries", "block-" + n)
    `
    const run = (n) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", script, dir, String(n)], { stdio: ["ignore", "ignore", "pipe"] })
        let stderr = ""
        child.stderr.on("data", (chunk) => (stderr += chunk))
        child.on("error", reject)
        child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`append ${n} failed: ${stderr}`))))
      })
    await Promise.all(Array.from({ length: blocks }, (_, n) => run(n)))
    const content = core.readFileSafe(path.join(dir, "daily", "2026-10-23.md"))
    for (let n = 0; n < blocks; n += 1) assert.ok(content.includes(`block-${n}`), `missing block-${n}`)
  })

  it("requires exactly one match unless replaceAll is set", () => {
    const dir = makeDir()
    fs.writeFileSync(path.join(dir, "x.md"), "a\n(needle)\nb\n(needle)\n")
    assert.throws(() => core.editMemoryFile(dir, "x.md", "needle", "pin"), /occurs 2 times/)
    const all = core.editMemoryFile(dir, "x.md", "needle", "pin", { replaceAll: true })
    assert.equal(all.replaced, 2)
    assert.doesNotMatch(fs.readFileSync(path.join(dir, "x.md"), "utf8"), /needle/)
    assert.throws(() => core.editMemoryFile(dir, "x.md", "absent", "x"), /not found/)
    assert.throws(() => core.editMemoryFile(dir, "missing.md", "a", "b"), /does not exist/)
  })

  it("keeps every write inside the managed memory surface", () => {
    const dir = makeDir()
    for (const bad of ["../escape.md", "/etc/passwd.md", "x.txt", " ", "a\0b.md", "daily/notes.md", "daily/2026-10-22.txt", "daily/sub/2026-10-22.md"]) {
      assert.throws(() => core.resolveMemoryFile(dir, bad), core.MemoryFileError, `expected ${JSON.stringify(bad)} to be refused`)
    }
    // Valid daily entries are the one allowed subdirectory shape.
    assert.equal(core.resolveMemoryFile(dir, "daily/2026-10-23.md").rel, "daily/2026-10-23.md")
    // pi-memory owns SCRATCHPAD.md in a shared directory.
    assert.throws(() => core.resolveMemoryFile(dir, "SCRATCHPAD.md"), /pi-memory/)
    // A symlink inside the memory dir must not redirect a write outside it.
    const outside = makeDir()
    fs.symlinkSync(outside, path.join(dir, "link"))
    assert.throws(() => core.resolveMemoryFile(dir, "link/escape.md"), /resolves outside/)
    assert.equal(core.resolveMemoryFile(dir, "topic.md").rel, "topic.md")
  })

  it("best-effort snapshots the memory repo when it is a jj repository", async () => {
    const dir = makeDir()
    assert.deepEqual(await core.snapshotMemory(dir), { attempted: false, ok: true, reason: "no-jj" })

    fs.mkdirSync(path.join(dir, ".jj"))
    const jj = path.join(dir, "fake-jj")
    const log = path.join(dir, "jj-args.txt")
    fs.writeFileSync(jj, `#!/bin/sh\nprintf '%s\\n' "$*" > ${JSON.stringify(log)}\n`, { mode: 0o755 })
    assert.deepEqual(await core.snapshotMemory(dir, { jj }), { attempted: true, ok: true })
    assert.match(fs.readFileSync(log, "utf8"), /^-R .* util snapshot/)

    const failing = path.join(dir, "failing-jj")
    fs.writeFileSync(failing, "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    const result = await core.snapshotMemory(dir, { jj: failing })
    assert.equal(result.attempted, true)
    assert.equal(result.ok, false)
    assert.ok(result.error)
  })
})
