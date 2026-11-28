/**
 * dsh-memory search — local `find` + `grep` over the memory directory.
 *
 * This replaces pi-memory's qmd integration entirely: there is no external
 * binary, no index, no embeddings, and no background re-indexing. The memory
 * directory is small by design (an index plus a handful of topic files), so a
 * direct recursive file scan is fast, has zero setup cost, and always reflects
 * what is on disk right now.
 *
 * Modes:
 *   - `keyword` (default): every whitespace-separated term must appear in the
 *     file (case-insensitive). `#tags` and `[[links]]` are ordinary substrings,
 *     so they match literally. Matching lines are returned with `file:line`.
 *   - `regex`: a JavaScript regular expression is applied line by line.
 *
 * Only `node:fs`, `node:path` are used; nothing is spawned.
 *
 * @module dsh-memory/search
 */

import * as fs from "node:fs"

import {
	PREVIEW,
	buildPreview,
	listDailyFiles,
	listMemoryFiles,
	memoryPaths,
} from "./core.js"

/** Files larger than this are skipped rather than scanned. */
const MAX_FILE_BYTES = 512 * 1024
/** Matching lines shown per file. */
const MAX_LINES_PER_FILE = 3
/** Result files accepted by one call. */
const DEFAULT_LIMIT = 8
const MAX_LIMIT = 25

/**
 * @typedef {object} SearchFileResult
 * @property {string} file relative path
 * @property {string} kind "index" | "topic"
 * @property {number} score higher is better
 * @property {{ line: number, text: string }[]} matches
 */

/**
 * Search the memory directory.
 *
 * @param {string} dir memory root
 * @param {string} query user query (keywords or a regular expression)
 * @param {{ mode?: "keyword" | "regex", limit?: number }} [options]
 * @returns {{ ok: true, text: string, files: number, matches: number } | { ok: false, error: string }}
 */
export function searchMemory(dir, query, { mode = "keyword", limit = DEFAULT_LIMIT } = {}) {
	const searchQuery = typeof query === "string" ? query.trim() : ""
	if (!searchQuery) return { ok: false, error: "query must be a non-empty string" }
	if (mode !== "keyword" && mode !== "regex") return { ok: false, error: `unknown search mode "${String(mode)}"; use "keyword" or "regex"` }

	const resultLimit = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), MAX_LIMIT) : DEFAULT_LIMIT
	const paths = memoryPaths(dir)
	let files
	try {
		files = listMemoryFiles(paths.dir)
		const daily = listDailyFiles(paths.dir).map((file) => ({ ...file, kind: "daily" }))
		files = [...files, ...daily]
	} catch {
		files = []
	}
	if (files.length === 0) {
		return { ok: true, text: `No memory files in ${paths.dir}. Use memory_status to check the memory directory.`, files: 0, matches: 0 }
	}

	let matcher
	let terms = []
	if (mode === "regex") {
		try {
			matcher = new RegExp(searchQuery, "gi")
		} catch (error) {
			return { ok: false, error: `invalid regular expression: ${error instanceof Error ? error.message : String(error)}` }
		}
	} else {
		terms = searchQuery.split(/\s+/).filter(Boolean).map((term) => term.toLowerCase())
	}

	/** @type {SearchFileResult[]} */
	const results = []
	for (const file of files) {
		if (!pathIsSearchable(file)) continue
		const content = readTextCapped(file.abs)
		if (content === null) continue
		const lines = content.split(/\r?\n/)
		const lowerLines = lines.map((line) => line.toLowerCase())

		let score = 0
		/** @type {{ line: number, text: string }[]} */
		const matches = []

		if (mode === "regex") {
			for (let index = 0; index < lines.length; index++) {
				matcher.lastIndex = 0
				if (!matcher.test(lines[index])) continue
				score += 1
				if (matches.length < MAX_LINES_PER_FILE) matches.push({ line: index + 1, text: lines[index] })
			}
			if (score === 0) continue
		} else {
			// File-level AND: every term must occur somewhere in the file.
			const fileText = lowerLines.join("\n")
			const present = terms.filter((term) => fileText.includes(term))
			if (present.length !== terms.length) continue
			for (let index = 0; index < lines.length; index++) {
				const hit = terms.some((term) => lowerLines[index].includes(term))
				if (!hit) continue
				score += 1
				if (lines[index].trimStart().startsWith("#")) score += 2
				if (matches.length < MAX_LINES_PER_FILE) matches.push({ line: index + 1, text: lines[index] })
			}
			score += present.length
		}

		score *= fileWeight(file.kind)
		results.push({ file: file.rel, kind: file.kind, score, matches })
	}

	if (results.length === 0) {
		return {
			ok: true,
			text:
				`No matches for "${searchQuery}" (mode: ${mode}) in ${files.length} memory file(s).\n` +
				"Try fewer or more general terms, switch to regex mode, or call memory_status to list the available files.",
			files: 0,
			matches: 0,
		}
	}

	results.sort((left, right) => right.score - left.score || left.file.localeCompare(right.file))
	const shown = results.slice(0, resultLimit)
	const matchCount = shown.reduce((total, entry) => total + entry.matches.length, 0)

	const body = shown
		.map((entry) => {
			const header = `### ${entry.file} (${entry.matches.length} matching line${entry.matches.length === 1 ? "" : "s"})`
			const snippets = entry.matches.map((match) => `> ${match.line}: ${truncateLine(match.text)}`)
			return [header, ...snippets].join("\n")
		})
		.join("\n\n")

	const heading = `Found ${shown.length} of ${results.length} matching file(s), ${matchCount} matching line(s) — mode: ${mode}, query: "${searchQuery}".`
	const text = `${heading}\n\n${body}`
	const capped = buildPreview(text, { maxChars: PREVIEW.searchMaxChars, maxLines: 400, mode: "start" })
	return {
		ok: true,
		text: capped.truncated ? `${capped.preview}\n[truncated: showing ${capped.previewChars}/${capped.totalChars} chars]` : text,
		files: shown.length,
		matches: matchCount,
	}
}

/** File kind weight: the index is the map, topics are the territory, daily logs are history. */
function fileWeight(kind) {
	if (kind === "index") return 3
	if (kind === "topic") return 2
	return 1
}

/** Skip unreadable/huge files. */
function pathIsSearchable(file) {
	return file.bytes <= MAX_FILE_BYTES
}

/** @param {string} abs */
function readTextCapped(abs) {
	try {
		const stats = fs.statSync(abs)
		if (!stats.isFile() || stats.size > MAX_FILE_BYTES) return null
		return fs.readFileSync(abs, "utf-8")
	} catch {
		return null
	}
}

/** @param {string} line */
function truncateLine(line) {
	const trimmed = line.trim()
	if (trimmed.length <= PREVIEW.snippetMaxChars) return trimmed
	return `${trimmed.slice(0, PREVIEW.snippetMaxChars - 1)}…`
}
