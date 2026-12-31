/**
 * dsh-memory core — pure, harness-independent memory-directory logic.
 *
 * Current layout (an index + topic files, NOT a journal, NOT a TODO list):
 *
 *   <dir>/
 *     MEMORY.md        the INDEX: the agent maintains it with the plugin's
 *                      `memory_write` / `memory_edit` tools; one
 *                      `- [[topic-slug]] — summary #tag` line per topic,
 *                      grouped under headings
 *     <topic>.md       one file per topic; the details live here
 *
 * Memory stores **long-term experience** (decisions, lessons, preferences,
 * recipes). It is not a cross-session TODO list: each task keeps its own
 * session, and in-session tasks belong to the session's own todo surface.
 * `SCRATCHPAD.md` in a shared directory belongs to `pi-memory` (the sibling
 * agent), so this plugin ignores it entirely.
 *
 * The plugin owns the write path for `MEMORY.md` and topic files: the agent's
 * generic `write` / `edit` tools are fenced by the session file sandbox, which
 * refuses writes outside the workspace under `workspace-write`, while a tool
 * running inside this Host plugin writes with `node:fs` and is governed only by
 * this module's containment checks. `resolveMemoryFile` / `writeMemoryFile` /
 * `editMemoryFile` / `deleteMemoryFile` are that path; everything else here only
 * *reads* the directory (context injection, status, file listing).
 *
 * Only Node built-ins are used. The memory dir is always an explicit argument,
 * so one process can serve several memory roots.
 *
 * @module dsh-memory/core
 */

import { execFile } from "node:child_process"
import * as fs from "node:fs"
import * as path from "node:path"

/** Context-injection budgets (characters, per section and total). */
export const LIMITS = Object.freeze({
	indexMaxChars: 10000,
	indexMaxLines: 300,
	topicListMaxFiles: 40,
	contextMaxChars: 18000,
})

/** Tool-response preview budgets. */
export const PREVIEW = Object.freeze({
	responseMaxChars: 4000,
	responseMaxLines: 120,
	snippetMaxChars: 240,
	searchMaxChars: 8000,
})

/** Bounds for one `memory_read` line window. */
export const READ_LIMITS = Object.freeze({
	defaultLines: 2000,
	maxLines: 2000,
	maxLineChars: 2000,
	maxChars: 51200,
})

/** Reserved file name inside the memory directory. */
export const INDEX_FILE = "MEMORY.md"

/** Files owned by another agent in a shared directory; ignored here. */
const IGNORED_FILES = new Set(["scratchpad.md"])

/** Daily log directory (journal, shared with pi-memory): one `<YYYY-MM-DD>.md` per local day. */
const DAILY_DIR = "daily"
const DAILY_FILE_RE = /^\d{4}-\d{2}-\d{2}\.md$/

const TRUNCATION_MARKER = "... (truncated) ..."

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * Resolve the memory directory.
 *
 * Precedence: explicit config > `DSH_MEMORY_DIR` > `$DSH_HOME/memory`
 * (`~/.dsh/memory` when DSH_HOME is unset).
 *
 * @param {{ configDir?: string | undefined, env?: Record<string, string | undefined> }} [options]
 * @returns {string} absolute memory directory (not created here)
 */
export function resolveMemoryDir({ configDir, env = process.env } = {}) {
	if (typeof configDir === "string" && configDir.trim()) return path.resolve(expandHome(configDir.trim(), env))
	if (typeof env.DSH_MEMORY_DIR === "string" && env.DSH_MEMORY_DIR.trim()) return path.resolve(expandHome(env.DSH_MEMORY_DIR.trim(), env))
	const home = env.DSH_HOME?.trim() || path.join(env.HOME?.trim() || env.USERPROFILE?.trim() || "~", ".dsh")
	return path.resolve(expandHome(home, env), "memory")
}

/**
 * Expand a leading `~` using HOME (or USERPROFILE on Windows).
 * @param {string} value
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function expandHome(value, env = process.env) {
	if (!value.startsWith("~")) return value
	const home = env.HOME?.trim() || env.USERPROFILE?.trim()
	if (!home) return value
	return value === "~" ? home : path.join(home, value.slice(2))
}

/**
 * Derive the files this plugin uses.
 * @param {string} dir memory root
 * @returns {{ dir: string, indexFile: string }}
 */
export function memoryPaths(dir) {
	const root = path.resolve(expandHome(String(dir ?? "")))
	return {
		dir: root,
		indexFile: path.join(root, INDEX_FILE),
	}
}

/**
 * Create the memory directory (topic files are created by the writing tools
 * below).
 * @param {string} dir memory root
 * @returns {{ dir: string, indexFile: string }}
 */
export function ensureDirs(dir) {
	const paths = memoryPaths(dir)
	fs.mkdirSync(paths.dir, { recursive: true })
	return paths
}

// ---------------------------------------------------------------------------
// Memory file writes (the plugin-owned write path)
// ---------------------------------------------------------------------------

/**
 * Invalid or refused memory-file request. A plain Error subclass so a tool
 * failure stays readable to the model.
 */
export class MemoryFileError extends Error {
	/** @param {string} message */
	constructor(message) {
		super(message)
		this.name = "MemoryFileError"
	}
}

/** Path segments the writing tools refuse (legacy/other-agent data, never indexed). */
const REFUSED_DIRS = new Set(["recovery", "node_modules", ".git"])

/**
 * Why a name is reserved for another agent's file, if it is.
 * @param {string} baseName
 * @returns {string | undefined}
 */
function reservedReason(baseName) {
	if (baseName.toLowerCase() === "scratchpad.md") {
		return "SCRATCHPAD.md belongs to pi-memory's scratchpad in a shared memory directory; this plugin does not manage it (use the session's own todo surface instead)"
	}
	return undefined
}

/** @param {string} filePath @returns {boolean} */
function existsSafe(filePath) {
	try {
		fs.lstatSync(filePath)
		return true
	} catch {
		return false
	}
}

/**
 * Resolve a model-supplied relative memory file name to a path inside the
 * memory directory. Containment is re-checked on the real path, so a symlink
 * created inside the directory cannot redirect a write outside it.
 *
 * @param {string} dir memory root
 * @param {unknown} relPath file name relative to `dir`, e.g. `MEMORY.md`
 * @returns {{ root: string, file: string, rel: string }}
 * @throws {MemoryFileError} for a missing, absolute, escaping, non-Markdown or reserved name
 */
export function resolveMemoryFile(dir, relPath) {
	const root = ensureDirs(dir).dir
	const requested = typeof relPath === "string" ? relPath.trim() : ""
	if (!requested) throw new MemoryFileError("file is required: a memory file name such as `MEMORY.md` or `topic-slug.md`")
	if (requested.includes("\0")) throw new MemoryFileError("file must not contain NUL bytes")
	if (path.isAbsolute(requested) || /^[a-zA-Z]:[\\/]/.test(requested) || requested.startsWith("\\\\")) {
		throw new MemoryFileError(`file must be relative to the memory directory, not ${JSON.stringify(requested)}`)
	}
	const target = path.resolve(root, requested)
	const rel = path.relative(root, target)
	if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
		throw new MemoryFileError(`file must stay inside the memory directory ${JSON.stringify(root)}`)
	}
	if (path.extname(target).toLowerCase() !== ".md") {
		throw new MemoryFileError("memory files are Markdown: the file name must end with .md")
	}
	const segments = rel.split(path.sep)
	if (segments.length > 1) {
		if (segments[0] === DAILY_DIR) {
			if (segments.length !== 2 || !DAILY_FILE_RE.test(segments[1])) {
				throw new MemoryFileError(`daily logs are single files named YYYY-MM-DD.md directly under ${DAILY_DIR}/`)
			}
		} else if (REFUSED_DIRS.has(segments[0])) {
			throw new MemoryFileError(`${segments[0]}/ is not part of the memory surface`)
		}
	}
	const reserved = reservedReason(path.basename(target))
	if (reserved !== undefined) throw new MemoryFileError(reserved)

	let realRoot
	try {
		realRoot = fs.realpathSync(root)
	} catch {
		realRoot = root
	}
	// Walk up to the deepest existing ancestor and resolve it: a symlink inside
	// the memory directory must not redirect the write outside the real root.
	let probe = target
	while (!existsSafe(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe)
	let realProbe
	try {
		realProbe = fs.realpathSync(probe)
	} catch {
		realProbe = probe
	}
	const realRel = path.relative(realRoot, realProbe)
	if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
		throw new MemoryFileError(`file resolves outside the memory directory ${JSON.stringify(root)}`)
	}

	return { root, file: path.join(realRoot, rel), rel: rel.split(path.sep).join("/") }
}

/**
 * Read one memory file as a bounded, line-numbered window. The read is
 * Host-local (the memory surface lives on the Host) and uses the same
 * containment checks as the write path.
 *
 * @param {string} dir memory root
 * @param {unknown} relPath file name relative to `dir`
 * @param {{ offset?: number, limit?: number }} [options] 1-based offset and line count
 * @returns {{ rel: string, startLine: number, endLine: number, totalLines: number, truncated: boolean, text: string }}
 * @throws {MemoryFileError} for an invalid path/range or a missing/non-regular file
 */
export function readMemoryFile(dir, relPath, { offset = 1, limit = READ_LIMITS.defaultLines } = {}) {
	if (!Number.isInteger(offset) || offset < 1) throw new MemoryFileError("offset must be a positive integer")
	if (!Number.isInteger(limit) || limit < 1 || limit > READ_LIMITS.maxLines) {
		throw new MemoryFileError(`limit must be an integer from 1 to ${READ_LIMITS.maxLines}`)
	}
	const { file, rel } = resolveMemoryFile(dir, relPath)
	let stats
	try {
		stats = fs.statSync(file)
	} catch {
		throw new MemoryFileError(`memory file ${JSON.stringify(rel)} does not exist`)
	}
	if (!stats.isFile()) throw new MemoryFileError(`${rel} is not a regular file`)

	const raw = fs.readFileSync(file, "utf-8").replace(/\r\n/g, "\n")
	if (raw === "") {
		return { rel, startLine: 0, endLine: 0, totalLines: 0, truncated: false, text: `${rel}: empty file.` }
	}
	const lines = (raw.endsWith("\n") ? raw.slice(0, -1) : raw).split("\n")
	const totalLines = lines.length
	if (offset > totalLines) throw new MemoryFileError(`offset ${offset} is out of range for ${rel} (${totalLines} lines)`)

	const requestedEnd = Math.min(totalLines, offset - 1 + limit)
	const rendered = []
	let chars = 0
	let endLine = offset - 1
	let truncated = false
	for (let index = offset - 1; index < requestedEnd; index += 1) {
		let line = lines[index]
		if (line.length > READ_LIMITS.maxLineChars) {
			line = line.slice(0, READ_LIMITS.maxLineChars)
			truncated = true
		}
		const text = `${index + 1}: ${line}`
		if (rendered.length > 0 && chars + text.length + 1 > READ_LIMITS.maxChars) {
			truncated = true
			break
		}
		rendered.push(text)
		chars += text.length + 1
		endLine = index + 1
	}
	if (endLine < totalLines) truncated = true
	const footer = endLine < totalLines
		? `(Showing lines ${offset}-${endLine} of ${totalLines}. Use offset=${endLine + 1} to continue.)`
		: `(End of file - total ${totalLines} lines)`
	const text = `${rel} (lines ${offset}-${endLine} of ${totalLines})\n\n${rendered.join("\n")}\n\n${footer}`
	return { rel, startLine: offset, endLine, totalLines, truncated, text }
}

/**
 * A Markdown section starts at an ATX heading and ends right before the next
 * heading of ANY level (or the end of the file). Keeping every heading block
 * disjoint means editing one section can never consume its subsections or the
 * rest of the file.
 *
 * @param {string} text
 * @returns {Array<{ level: number, title: string, heading: string, line: number, start: number, end: number }>}
 */
function findSections(text) {
	const sections = []
	let offset = 0
	let lineNumber = 0
	/** @type {{ char: string, length: number } | null} */
	let fence = null
	while (offset < text.length) {
		const newline = text.indexOf("\n", offset)
		const end = newline === -1 ? text.length : newline + 1
		const line = text.slice(offset, newline === -1 ? text.length : newline).replace(/\r$/, "")
		lineNumber += 1
		const fenceRun = /^ {0,3}(`{3,}|~{3,})/.exec(line)
		if (fence !== null) {
			if (
				fenceRun !== null &&
				fenceRun[1][0] === fence.char &&
				fenceRun[1].length >= fence.length &&
				new RegExp(`^ {0,3}${fence.char === "`" ? "`" : "~"}{${fence.length},}[ \\t]*$`).test(line)
			) {
				fence = null
			}
			offset = end
			continue
		}
		if (fenceRun !== null) {
			fence = { char: fenceRun[1][0], length: fenceRun[1].length }
			offset = end
			continue
		}
		const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*$/.exec(line)
		if (heading !== null) {
			sections.push({
				level: heading[1].length,
				title: heading[2].trim(),
				heading: line.trimStart(),
				line: lineNumber,
				start: offset,
				end,
			})
		}
		offset = end
	}
	return sections
}

/**
 * Parse a `section` argument: either a heading line (`## Title`, which also
 * fixes the level) or a bare title (matched at any level).
 *
 * @param {unknown} value
 * @returns {{ title: string, level: number | null } | null}
 */
function parseSectionLocator(value) {
	if (typeof value !== "string") return null
	const raw = value.trim()
	if (!raw) return null
	const heading = /^(#{1,6})[ \t]+(.+?)[ \t]*$/.exec(raw)
	if (heading !== null) return { title: heading[2].trim(), level: heading[1].length }
	if (/^#+$/.test(raw)) return null
	return { title: raw, level: null }
}

/** @param {string} text @param {{title: string, level: number | null}} locator */
function matchSections(text, locator) {
	return findSections(text).filter(
		(section) => section.title === locator.title && (locator.level === null || section.level === locator.level),
	)
}

/** @param {Array<{line:number, heading:string}>} matches @param {string} rel @param {string} locator */
function ambiguousSectionMessage(matches, rel, locator) {
	const listed = matches.map((section) => `line ${section.line}: ${section.heading}`).join("; ")
	return `section ${JSON.stringify(locator)} is ambiguous in ${rel} (${listed}); include the heading level (e.g. "## Title") or make it unique`
}

/** @param {string} content @returns {string} content normalized to end with one newline (or empty) */
function normalizedSectionBody(content) {
	const text = content.replace(/\r\n/g, "\n")
	if (!text.trim()) return ""
	return `${text.replace(/\n+$/, "")}\n`
}

/**
 * Render a body for a section, adding the blank line before the next heading.
 * @param {string} body normalized body
 * @param {boolean} hasNext
 * @returns {string}
 */
function bodyForSlot(body, hasNext) {
	if (!body) return ""
	if (!hasNext) return body.endsWith("\n") ? body : `${body}\n`
	return `${body.replace(/\n+$/, "")}\n\n`
}

/**
 * Replace or append inside one existing section, keeping its heading line and
 * every other byte of the file unchanged.
 *
 * @param {string} text
 * @param {{ start: number, end: number }} section
 * @param {string} content
 * @param {"append" | "replace"} mode
 * @param {boolean} hasNext
 * @returns {string}
 */
function rewriteSectionBody(text, section, content, mode, hasNext) {
	const hasHeadingNewline = section.end > section.start && text[section.end - 1] === "\n"
	const bodyStart = section.end
	const bodyEnd = hasNext ? findNextSectionStart(text, section) : text.length
	const currentBody = text.slice(bodyStart, bodyEnd)
	const addition = normalizedSectionBody(content)
	let nextBody
	if (mode === "replace") {
		nextBody = bodyForSlot(addition, hasNext)
	} else if (!addition) {
		nextBody = currentBody
	} else if (!currentBody.trim()) {
		nextBody = bodyForSlot(addition, hasNext)
	} else {
		const merged = `${currentBody.replace(/\n+$/, "")}\n\n${addition}`
		nextBody = bodyForSlot(merged, hasNext)
	}
	const lead = !hasHeadingNewline && nextBody ? "\n" : ""
	return `${text.slice(0, bodyStart)}${lead}${nextBody}${text.slice(bodyEnd)}`
}

/**
 * Find the start of the heading that follows this section (flat blocks).
 * @param {string} text
 * @param {{ start: number }} section
 * @returns {number}
 */
function findNextSectionStart(text, section) {
	const all = findSections(text)
	for (const candidate of all) {
		if (candidate.start > section.start) return candidate.start
	}
	return text.length
}

/**
 * Add a new section at the end of the file (creating the file if needed).
 *
 * @param {string} text existing text (empty for a new file)
 * @param {string} headingLine
 * @param {string} content
 * @returns {string}
 */
function appendNewSection(text, headingLine, content) {
	const body = bodyForSlot(normalizedSectionBody(content), false)
	const block = `${headingLine}\n${body}`
	if (!text.trim()) return block
	return `${text.replace(/\n+$/, "")}\n\n${block}`
}

/**
 * Wait for the per-file write lock (a hidden `.lock` next to the file).
 * @param {string} file
 * @param {() => any} callback
 * @returns {any}
 */
function withFileLock(file, callback) {
	const directory = path.dirname(file)
	fs.mkdirSync(directory, { recursive: true })
	const lock = path.join(directory, `.${path.basename(file)}.memory.lock`)
	const deadline = Date.now() + 5000
	let fd
	while (fd === undefined) {
		try {
			fd = fs.openSync(lock, "wx")
		} catch (error) {
			if (error?.code !== "EEXIST") throw error
			try {
				if (Date.now() - fs.statSync(lock).mtimeMs > 30000) fs.rmSync(lock, { force: true })
			} catch {
				// Another process removed the stale lock first.
			}
			if (Date.now() > deadline) {
				throw new MemoryFileError(`timed out waiting for the write lock on ${path.basename(file)}; another session may be writing it`)
			}
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 + Math.floor(Math.random() * 15))
		}
	}
	try {
		fs.writeSync(fd, `${process.pid} ${Date.now()}\n`)
		return callback()
	} finally {
		try {
			fs.closeSync(fd)
		} catch {
			// The callback result is the one worth reporting.
		}
		fs.rmSync(lock, { force: true })
	}
}

/**
 * Write one Markdown section of a memory file. `section` is required: either a
 * heading line (`## Title`) or a bare title. With `mode: "append"` (default),
 * content is appended to that section's body; a missing section is created at
 * the end of the file (creating the file itself when needed). With
 * `mode: "replace"`, that section's body is replaced, keeping its heading line;
 * a missing section is an error. The file outside the targeted section is
 * preserved.
 *
 * @param {string} dir memory root
 * @param {unknown} relPath file name relative to `dir`
 * @param {unknown} sectionMarkdown heading line or title
 * @param {unknown} content Markdown content for the section body
 * @param {{ mode?: "append" | "replace" }} [options]
 * @returns {{ rel: string, abs: string, action: string, section: { heading: string, title: string, level: number, line: number | null }, bytes: number, created: boolean, previousBytes: number, size: number, lines: number, previousLines: number, firstLine: string, headings: number, lastHeading: string }}
 * @throws {MemoryFileError} for an invalid file name, section, mode or content
 */
export function writeMemoryFile(dir, relPath, sectionMarkdown, content, { mode = "append" } = {}) {
	if (mode !== "append" && mode !== "replace") {
		throw new MemoryFileError('mode must be "append" (default) or "replace"')
	}
	if (typeof sectionMarkdown !== "string" || !sectionMarkdown.trim()) {
		throw new MemoryFileError("section is required: a Markdown heading such as `## Title` (or its title)")
	}
	if (typeof content !== "string") throw new MemoryFileError("content is required and must be a string")
	const locator = parseSectionLocator(sectionMarkdown)
	if (locator === null) throw new MemoryFileError(`invalid section ${JSON.stringify(sectionMarkdown)}: pass a Markdown heading or title`)
	const { file, rel } = resolveMemoryFile(dir, relPath)

	return withFileLock(file, () => {
		let previous = null
		try {
			previous = fs.statSync(file)
		} catch {
			previous = null
		}
		if (previous !== null && !previous.isFile()) throw new MemoryFileError(`${rel} is not a regular file`)
		const current = previous === null ? null : fs.readFileSync(file, "utf8")
		const matches = current === null ? [] : matchSections(current, locator)
		if (matches.length > 1) throw new MemoryFileError(ambiguousSectionMessage(matches, rel, sectionMarkdown.trim()))
		const matched = matches[0] ?? null
		let next
		let action
		let resolvedHeading
		let resolvedLevel
		if (mode === "replace") {
			if (current === null) {
				throw new MemoryFileError(`cannot replace section ${JSON.stringify(sectionMarkdown.trim())} in ${rel}: the file does not exist; use mode "append" to create it`)
			}
			if (matched === null) {
				throw new MemoryFileError(`section ${JSON.stringify(sectionMarkdown.trim())} was not found in ${rel}; use mode "append" to add it`)
			}
			next = rewriteSectionBody(current, matched, content, "replace", hasSectionAfter(current, matched))
			action = "replaced-section"
			resolvedHeading = matched.heading
			resolvedLevel = matched.level
		} else if (matched !== null) {
			next = rewriteSectionBody(current, matched, content, "append", hasSectionAfter(current, matched))
			action = "appended-section"
			resolvedHeading = matched.heading
			resolvedLevel = matched.level
		} else {
			const level = locator.level ?? (current === null || findSections(current).length === 0 ? 1 : 2)
			resolvedHeading = `${"#".repeat(level)} ${locator.title}`
			resolvedLevel = level
			next = appendNewSection(current ?? "", resolvedHeading, content)
			action = current === null ? "created-file" : "created-section"
		}
		writeFileAtomic(file, next)
		return {
			rel,
			abs: file,
			action,
			section: {
				heading: resolvedHeading,
				title: locator.title,
				level: resolvedLevel,
				line: matched?.line ?? null,
			},
			bytes: Buffer.byteLength(normalizedSectionBody(content), "utf8"),
			created: current === null,
			previousBytes: previous?.size ?? 0,
			size: Buffer.byteLength(next, "utf8"),
			...fileStats(next),
			previousLines: current === null ? 0 : fileStats(current).lines,
		}
	})
}

/**
 * Whether another heading follows this section (flat-block model).
 * @param {string} text
 * @param {{ start: number }} section
 * @returns {boolean}
 */
function hasSectionAfter(text, section) {
	return findSections(text).some((candidate) => candidate.start > section.start)
}

/**
 * Shape of a Markdown text: line count, first line and heading summary. The
 * tool results use this instead of echoing the caller's own text back, so a
 * write reports the state of the file rather than repeating its input. A
 * trailing newline does not start another line.
 *
 * @param {string} text
 * @returns {{ lines: number, firstLine: string, headings: number, lastHeading: string }}
 */
function fileStats(text) {
	if (typeof text !== "string" || text.length === 0) return { lines: 0, firstLine: "", headings: 0, lastHeading: "" }
	const lines = text.split("\n")
	if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop()
	const clip = (line) => {
		const value = line.trim()
		return value.length > 80 ? `${value.slice(0, 79)}…` : value
	}
	const headings = lines.filter((line) => /^#{1,6} \S/.test(line))
	return {
		lines: lines.length,
		firstLine: clip(lines[0] ?? ""),
		headings: headings.length,
		lastHeading: clip(headings[headings.length - 1] ?? ""),
	}
}

/**
 * Write a complete file atomically: a temp file in the same directory, then a
 * rename over the target. On failure the temp file is removed and the original
 * error is rethrown.
 *
 * @param {string} file absolute target path
 * @param {string} content complete file content
 * @returns {void}
 */
function writeFileAtomic(file, content) {
	const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`)
	try {
		fs.writeFileSync(temp, content, "utf8")
		fs.renameSync(temp, file)
	} catch (error) {
		try {
			fs.rmSync(temp, { force: true })
		} catch {
			// The original failure is the one worth reporting.
		}
		throw error
	}
}

/**
 * Replace exact text in an existing memory file: exactly one occurrence unless
 * `replaceAll` is set.
 *
 * @param {string} dir memory root
 * @param {unknown} relPath file name relative to `dir`
 * @param {unknown} oldText exact text to replace
 * @param {unknown} newText replacement text
 * @param {{ replaceAll?: boolean }} [options]
 * @returns {{ rel: string, abs: string, replaced: number, bytes: number, previousBytes: number }}
 * @throws {MemoryFileError} when the file is missing, the text is absent, or it is ambiguous
 */
export function editMemoryFile(dir, relPath, oldText, newText, { replaceAll = false } = {}) {
	const { file, rel } = resolveMemoryFile(dir, relPath)
	if (typeof oldText !== "string" || oldText === "") throw new MemoryFileError("oldText is required and must be a non-empty string")
	if (typeof newText !== "string") throw new MemoryFileError("newText is required and must be a string")
	return withFileLock(file, () => {
		const current = readFileSafe(file)
		if (current === null) throw new MemoryFileError(`cannot edit ${rel}: the file does not exist; create it with memory_write first`)

		const positions = []
		let from = 0
		while (true) {
			const at = current.indexOf(oldText, from)
			if (at === -1) break
			positions.push(at)
			from = at + oldText.length
		}
		if (positions.length === 0) throw new MemoryFileError(`oldText was not found in ${rel}; read the file and match its exact text`)
		if (positions.length > 1 && !replaceAll) {
			throw new MemoryFileError(`oldText occurs ${positions.length} times in ${rel}; pass replaceAll=true or include more surrounding text`)
		}

		let next
		if (replaceAll) {
			const parts = []
			let cursor = 0
			for (const at of positions) {
				parts.push(current.slice(cursor, at), newText)
				cursor = at + oldText.length
			}
			parts.push(current.slice(cursor))
			next = parts.join("")
		} else {
			const at = positions[0]
			next = current.slice(0, at) + newText + current.slice(at + oldText.length)
		}

		writeFileAtomic(file, next)
		return {
			rel,
			abs: file,
			replaced: positions.length,
			bytes: Buffer.byteLength(next, "utf8"),
			previousBytes: Buffer.byteLength(current, "utf8"),
		}
	})
}

/**
 * Delete one memory file.
 *
 * @param {string} dir memory root
 * @param {unknown} relPath file name relative to `dir`
 * @returns {{ rel: string, abs: string, bytes: number }}
 * @throws {MemoryFileError} when the file is missing or not a regular file
 */
export function deleteMemoryFile(dir, relPath) {
	const { file, rel } = resolveMemoryFile(dir, relPath)
	return withFileLock(file, () => {
		let stat
		try {
			stat = fs.statSync(file)
		} catch {
			throw new MemoryFileError(`cannot delete ${rel}: the file does not exist`)
		}
		if (!stat.isFile()) throw new MemoryFileError(`${rel} is not a regular file`)
		fs.unlinkSync(file)
		return { rel, abs: file, bytes: stat.size }
	})
}

/**
 * Best-effort snapshot of the memory directory's Jujutsu working copy. The
 * memory directory may be a jj repo; when it is, every plugin write schedules
 * this so changes become recoverable. Missing `jj`, a non-jj directory, lock
 * contention or a timeout never fail the memory operation.
 *
 * @param {string} dir memory root
 * @param {{ jj?: string, timeoutMs?: number }} [options]
 * @returns {Promise<{ attempted: boolean, ok: boolean, reason?: string, error?: string }>}
 */
export async function snapshotMemory(dir, { jj = "jj", timeoutMs = 10000 } = {}) {
	let root
	try {
		if (!fs.existsSync(path.join(dir, ".jj"))) return { attempted: false, ok: true, reason: "no-jj" }
		root = fs.realpathSync(dir)
	} catch (error) {
		return { attempted: false, ok: true, reason: "no-jj", error: error instanceof Error ? error.message : String(error) }
	}
	try {
		await new Promise((resolve, reject) => {
			execFile(
				jj,
				["-R", root, "util", "snapshot"],
				{ cwd: root, timeout: timeoutMs, windowsHide: true },
				(error) => (error ? reject(error) : resolve(undefined)),
			)
		})
		return { attempted: true, ok: true }
	} catch (error) {
		return { attempted: true, ok: false, error: error instanceof Error ? error.message : String(error) }
	}
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

/** @param {Date} [date] */
function pad2(date) {
	return String(date.getMonth() + 1).padStart(2, "0")
}

/**
 * Local calendar date `YYYY-MM-DD` (never UTC: users reason in local days).
 * @param {Date} [date]
 * @returns {string}
 */
export function localDateStr(date = new Date()) {
	return `${date.getFullYear()}-${pad2(date)}-${String(date.getDate()).padStart(2, "0")}`
}

/**
 * Local timestamp `YYYY-MM-DD HH:MM:SS` (inventory stamps).
 * @param {Date} [date]
 * @returns {string}
 */
export function nowTimestamp(date = new Date()) {
	const hh = String(date.getHours()).padStart(2, "0")
	const mm = String(date.getMinutes()).padStart(2, "0")
	const ss = String(date.getSeconds()).padStart(2, "0")
	return `${localDateStr(date)} ${hh}:${mm}:${ss}`
}

/**
 * Read one UTF-8 file, returning null when it does not exist or is unreadable.
 * @param {string} filePath
 * @returns {string | null}
 */
export function readFileSafe(filePath) {
	try {
		return fs.readFileSync(filePath, "utf-8")
	} catch {
		return null
	}
}

/**
 * @param {string} filePath
 * @returns {fs.Stats | null}
 */
function statSafe(filePath) {
	try {
		return fs.statSync(filePath)
	} catch {
		return null
	}
}

/**
 * @param {string} atimeMs just read
 * @returns {string} `YYYY-MM-DD HH:MM` in local time
 */
function formatStamp(timeMs) {
	return nowTimestamp(new Date(timeMs)).slice(0, 16)
}

// ---------------------------------------------------------------------------
// Directory inventory
// ---------------------------------------------------------------------------

/**
 * @typedef {object} MemoryFile
 * @property {string} rel  path relative to the memory dir, POSIX separators
 * @property {string} abs  absolute path
 * @property {"index" | "topic"} kind
 * @property {number} bytes
 * @property {number} updatedAt epoch ms
 * @property {string} updated `YYYY-MM-DD HH:MM`
 */

// Legacy v0.1 journal data (`daily/`, `recovery/`) is left untouched on disk
// but excluded from the index surface. Hidden directories (`.archive`, `.git`)
// are skipped too, and `SCRATCHPAD.md` belongs to pi-memory in a shared dir.
const IGNORED_DIR_NAMES = new Set(["daily", "recovery", "node_modules", ".git"])

/**
 * Walk the memory directory for Markdown files (root and one-level subdirs are
 * supported; hidden entries and legacy/pi-owned files are skipped).
 *
 * @param {string} dir memory root
 * @returns {MemoryFile[]} index first, then topics by name
 */
export function listMemoryFiles(dir) {
	const paths = memoryPaths(dir)
	/** @type {MemoryFile[]} */
	const files = []

	const walk = (absolute, prefix) => {
		let entries
		try {
			entries = fs.readdirSync(absolute, { withFileTypes: true })
		} catch {
			return
		}
		entries.sort((left, right) => left.name.localeCompare(right.name))
		for (const entry of entries) {
			if (entry.name.startsWith(".")) continue
			const childAbsolute = path.join(absolute, entry.name)
			const childRel = prefix ? `${prefix}/${entry.name}` : entry.name
			if (entry.isDirectory()) {
				if (prefix || IGNORED_DIR_NAMES.has(entry.name)) continue
				walk(childAbsolute, childRel)
				continue
			}
			if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue
			if (IGNORED_FILES.has(entry.name.toLowerCase())) continue
			const stats = statSafe(childAbsolute)
			if (stats === null) continue
			files.push({
				rel: childRel,
				abs: childAbsolute,
				kind: childRel === INDEX_FILE ? "index" : "topic",
				bytes: stats.size,
				updatedAt: stats.mtimeMs,
				updated: formatStamp(stats.mtimeMs),
			})
		}
	}
	walk(paths.dir, "")

	const order = { index: 0, topic: 1 }
	return files.sort((left, right) => {
		const byKind = order[left.kind] - order[right.kind]
		return byKind !== 0 ? byKind : left.rel.localeCompare(right.rel)
	})
}

/**
 * List the daily journal files (`daily/YYYY-MM-DD.md`), newest first. Daily logs
 * are a running journal shared with pi-memory: they are never injected and never
 * listed as topics, but they are searchable and readable on demand.
 *
 * @param {string} dir memory root
 * @returns {{ rel: string, abs: string, bytes: number, updatedAt: number, updated: string }[]}
 */
export function listDailyFiles(dir) {
	const dailyDir = path.join(memoryPaths(dir).dir, DAILY_DIR)
	let entries
	try {
		entries = fs.readdirSync(dailyDir, { withFileTypes: true })
	} catch {
		return []
	}
	const files = []
	for (const entry of entries) {
		if (!entry.isFile() || !DAILY_FILE_RE.test(entry.name)) continue
		const abs = path.join(dailyDir, entry.name)
		const stats = statSafe(abs)
		if (stats === null) continue
		files.push({
			rel: `${DAILY_DIR}/${entry.name}`,
			abs,
			bytes: stats.size,
			updatedAt: stats.mtimeMs,
			updated: formatStamp(stats.mtimeMs),
		})
	}
	return files.sort((left, right) => right.rel.localeCompare(left.rel))
}

/**
 * Stable fingerprint of the memory directory contents (names + sizes + mtimes).
 * Used to detect external edits without watching the filesystem.
 * @param {string} dir memory root
 * @returns {string}
 */
export function memorySignature(dir) {
	return listMemoryFiles(dir)
		.map((file) => `${file.rel}:${file.bytes}:${Math.round(file.updatedAt)}`)
		.join("|")
}

/**
 * Health/inventory snapshot for `memory_status`.
 * @param {string} dir memory root
 */
export function memoryInventory(dir) {
	const paths = memoryPaths(dir)
	const files = listMemoryFiles(dir)
	const index = files.find((file) => file.kind === "index")
	const indexContent = readFileSafe(paths.indexFile)
	const topics = files.filter((file) => file.kind === "topic")
	const daily = listDailyFiles(paths.dir)
	return {
		dir: paths.dir,
		indexFile: paths.indexFile,
		index: {
			exists: index !== undefined,
			chars: indexContent?.length ?? 0,
			lines: indexContent ? indexContent.split("\n").length : 0,
			updated: index?.updated ?? null,
		},
		topics: topics.map((file) => ({ name: file.rel, bytes: file.bytes, updated: file.updated })),
		daily: {
			files: daily.length,
			latest: daily[0]?.rel ?? null,
			latestBytes: daily[0]?.bytes ?? null,
			latestUpdated: daily[0]?.updated ?? null,
		},
	}
}

// ---------------------------------------------------------------------------
// Preview / truncation
// ---------------------------------------------------------------------------

/** @typedef {"start" | "end" | "middle"} TruncateMode */

/**
 * @typedef {object} PreviewResult
 * @property {string} preview
 * @property {number} totalChars
 * @property {number} totalLines
 * @property {boolean} truncated
 * @property {number} previewChars
 * @property {number} previewLines
 */

/**
 * @param {string[]} lines
 * @param {number} maxLines
 * @param {TruncateMode} mode
 * @returns {{ lines: string[], truncated: boolean }}
 */
function truncateLines(lines, maxLines, mode) {
	if (maxLines <= 0 || lines.length <= maxLines) return { lines, truncated: false }
	if (mode === "end") return { lines: lines.slice(-maxLines), truncated: true }
	if (mode === "middle" && maxLines > 1) {
		const keep = maxLines - 1
		const headCount = Math.ceil(keep / 2)
		const tailCount = Math.floor(keep / 2)
		const head = lines.slice(0, headCount)
		const tail = tailCount > 0 ? lines.slice(-tailCount) : []
		return { lines: [...head, TRUNCATION_MARKER, ...tail], truncated: true }
	}
	return { lines: lines.slice(0, maxLines), truncated: true }
}

/**
 * @param {string} text
 * @param {number} maxChars
 * @param {TruncateMode} mode
 * @returns {{ text: string, truncated: boolean }}
 */
function truncateText(text, maxChars, mode) {
	if (maxChars <= 0 || text.length <= maxChars) return { text, truncated: false }
	if (mode === "end") return { text: text.slice(-maxChars), truncated: true }
	if (mode === "middle" && maxChars > 10) {
		const keep = maxChars - TRUNCATION_MARKER.length
		if (keep > 0) {
			const headCount = Math.ceil(keep / 2)
			const tailCount = Math.floor(keep / 2)
			return {
				text: text.slice(0, headCount) + TRUNCATION_MARKER + text.slice(text.length - tailCount),
				truncated: true,
			}
		}
	}
	return { text: text.slice(0, maxChars), truncated: true }
}

/**
 * Build a size-capped preview. Text is trimmed; line truncation runs first, then
 * char truncation on the joined result.
 * @param {string} text
 * @param {{ maxChars?: number, maxLines?: number, mode?: TruncateMode }} [options]
 * @returns {PreviewResult}
 */
export function buildPreview(text, { maxChars = PREVIEW.responseMaxChars, maxLines = PREVIEW.responseMaxLines, mode = "start" } = {}) {
	const normalized = typeof text === "string" ? text.trim() : ""
	if (!normalized) return { preview: "", totalChars: 0, totalLines: 0, truncated: false, previewChars: 0, previewLines: 0 }
	const lines = normalized.split("\n")
	const totalLines = lines.length
	const totalChars = normalized.length
	const lineResult = truncateLines(lines, maxLines, mode)
	const charResult = truncateText(lineResult.lines.join("\n"), maxChars, mode)
	const preview = charResult.text
	return {
		preview,
		totalChars,
		totalLines,
		truncated: lineResult.truncated || charResult.truncated,
		previewChars: preview.length,
		previewLines: preview ? preview.split("\n").length : 0,
	}
}

/**
 * Render a labelled preview block for tool responses.
 * @param {string} label
 * @param {string} text
 * @param {TruncateMode} [mode]
 * @returns {string}
 */
export function formatPreviewBlock(label, text, mode = "start") {
	const result = buildPreview(text, {
		maxLines: PREVIEW.responseMaxLines,
		maxChars: PREVIEW.responseMaxChars,
		mode,
	})
	if (!result.preview) return `${label}: empty.`
	const meta = `${label} (${result.totalLines} lines, ${result.totalChars} chars)`
	const note = result.truncated
		? `\n[preview truncated: showing ${result.previewLines}/${result.totalLines} lines, ${result.previewChars}/${result.totalChars} chars]`
		: ""
	return `${meta}\n\n${result.preview}${note}`
}

/**
 * One injected context section, size-capped. Empty string when there is nothing.
 * @param {string} label
 * @param {string} content
 * @param {TruncateMode} mode
 * @param {number} maxLines
 * @param {number} maxChars
 * @returns {string}
 */
function formatContextSection(label, content, mode, maxLines, maxChars) {
	const result = buildPreview(content, { maxLines, maxChars, mode })
	if (!result.preview) return ""
	const note = result.truncated
		? `\n\n[truncated: showing ${result.previewLines}/${result.totalLines} lines, ${result.previewChars}/${result.totalChars} chars]`
		: ""
	return `${label}\n\n${result.preview}${note}`
}

// ---------------------------------------------------------------------------
// Context injection
// ---------------------------------------------------------------------------

/**
 * Build the injected memory context.
 *
 * Always starts with the memory directory + file roles (the model needs the
 * absolute path to work on the files), then the hand-maintained index and the
 * topic-file listing (so the model knows what exists without a tool call).
 * Returns "" only when the directory has no memory content at all, so a fresh
 * install injects nothing until there is something to remember.
 *
 * The rendered text is content-addressed: it contains no timestamp or refresh
 * reason, so rebuilding an unchanged directory yields byte-identical text and
 * DSH's runtime-context dedupe emits no extra message (prefix-cache friendly).
 *
 * @param {string} dir memory root
 * @param {{ limits?: typeof LIMITS }} [options]
 * @returns {string}
 */
export function buildMemoryContext(dir, { limits = LIMITS } = {}) {
	const paths = ensureDirs(dir)
	const index = readFileSafe(paths.indexFile)
	const files = listMemoryFiles(paths.dir)
	const topics = files.filter((file) => file.kind === "topic")

	const hasContent = Boolean(index?.trim()) || topics.length > 0
	if (!hasContent) return ""

	const sections = [
		[
			"## Memory",
			"",
			`Memory dir: \`${paths.dir}\``,
			"`MEMORY.md` is the index; topic files hold the details; `daily/<YYYY-MM-DD>.md` is the running",
			"journal (read on demand, never injected).",
			"(Long-term experience only — decisions, lessons, preferences, recipes. Not a TODO list,",
			"not progress logging, not turn-by-turn narration. Write these files with `memory_write` /",
			"`memory_edit` / `memory_delete`, read them with `memory_read` / `memory_search`; treat this",
			"snapshot as a starting map and read `MEMORY.md` with `memory_read` for the current state.)",
		].join("\n"),
	]

	const indexSection = formatContextSection(
		"### MEMORY.md (index)",
		index?.trim() ? index : "(missing — create the index when you first record a memory)",
		"middle",
		limits.indexMaxLines,
		limits.indexMaxChars,
	)
	if (indexSection) sections.push(indexSection)

	if (topics.length > 0) {
		const shown = topics.slice(0, limits.topicListMaxFiles)
		const lines = shown.map((file) => `- ${file.rel} (${formatBytes(file.bytes)}, updated ${file.updated})`)
		if (topics.length > shown.length) lines.push(`- ... and ${topics.length - shown.length} more topic file(s)`)
		sections.push(`### Topic files (details live here; read on demand)\n\n${lines.join("\n")}`)
	}

	const context = sections.join("\n\n")
	if (context.length <= limits.contextMaxChars) return context
	return truncateText(context, limits.contextMaxChars, "middle").text
}

/**
 * Human-readable byte size.
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
	if (!Number.isFinite(bytes) || bytes < 0) return "0 B"
	if (bytes < 1024) return `${bytes} B`
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
