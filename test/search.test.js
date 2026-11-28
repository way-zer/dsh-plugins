/**
 * Unit tests for dsh-memory's local find/grep search.
 * Run: node --test dsh-memory/test/search.test.js
 */

import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { after, beforeEach, describe, it } from "node:test"

import { searchMemory } from "../lib/search.js"

/** @type {string[]} */
const tempDirs = []
/** @type {string} */
let dir

function makeDir() {
  const created = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-memory-search-"))
  tempDirs.push(created)
  return created
}

beforeEach(() => {
  dir = makeDir()
})

after(() => {
  for (const created of tempDirs) fs.rmSync(created, { recursive: true, force: true })
})

describe("memory search (find/grep)", () => {
  it("matches every keyword case-insensitively and reports file:line", () => {
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n\n- [[pnpm]] — always pnpm #preference\n")
    fs.writeFileSync(path.join(dir, "pnpm.md"), "# pnpm\n\nalways pnpm, never npm.\nPnpm workspaces are enabled.\n")

    const result = searchMemory(dir, "PNPM never")
    assert.equal(result.ok, true)
    assert.equal(result.files, 1) // only pnpm.md has BOTH terms
    assert.match(result.text, /pnpm\.md/)
    assert.match(result.text, /> 3: always pnpm, never npm\./)
  })

  it("ranks the index above topic files and keeps matching lines", () => {
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "- [[windows]] — windows vm notes\n")
    fs.writeFileSync(path.join(dir, "windows.md"), "windows vm notes here\n")
    const result = searchMemory(dir, "windows")
    assert.equal(result.ok, true)
    const indexPosition = result.text.indexOf("### MEMORY.md")
    const topicPosition = result.text.indexOf("### windows.md")
    assert.ok(indexPosition >= 0 && topicPosition > indexPosition, "index should rank first")
  })

  it("supports regex mode and rejects an invalid regular expression", () => {
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# index\n- [[ledger]] — ledger IDs are 12 chars\n")
    const hit = searchMemory(dir, "ledge[a-z]+", { mode: "regex" })
    assert.equal(hit.ok, true)
    assert.match(hit.text, /MEMORY\.md/)
    assert.match(hit.text, /ledger IDs/)

    const invalid = searchMemory(dir, "([", { mode: "regex" })
    assert.equal(invalid.ok, false)
    assert.match(invalid.error, /invalid regular expression/)
  })

  it("returns a helpful empty result and rejects an empty query", () => {
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# index\n")
    const miss = searchMemory(dir, "does-not-exist")
    assert.equal(miss.ok, true)
    assert.match(miss.text, /No matches/)
    assert.match(miss.text, /memory_status/)
    assert.equal(searchMemory(dir, "   ").ok, false)
  })

  it("clamps the file limit and never scans non-markdown files", () => {
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "term one\n")
    fs.writeFileSync(path.join(dir, "a.md"), "term two\n")
    fs.writeFileSync(path.join(dir, "b.md"), "term three\n")
    fs.writeFileSync(path.join(dir, "c.txt"), "term four\n")
    const one = searchMemory(dir, "term", { limit: 1 })
    assert.equal(one.ok, true)
    assert.equal(one.files, 1)
    const all = searchMemory(dir, "term")
    assert.equal(all.files, 3)
  })

  it("handles a missing memory directory without throwing", () => {
    const missing = path.join(os.tmpdir(), `dsh-memory-missing-${Date.now()}`)
    const result = searchMemory(missing, "anything")
    assert.equal(result.ok, true)
    assert.match(result.text, /No memory files/)
  })
})
