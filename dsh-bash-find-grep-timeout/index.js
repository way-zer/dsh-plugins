/**
 * dsh-bash-find-grep-timeout — cap shell search commands at a short deadline.
 *
 * DSH does not rewrite `exec.arguments` in `tools/pre-execute` (logged and
 * rendered arguments must describe the call that ran), and the `bash` tool's
 * own `timeoutMs` promotes an expired command to a background job instead of
 * killing it. This plugin adds a kill-style deadline the documented way: as a
 * `tools/execute` waterfall wrapper, the same mechanism as DSH's built-in
 * timeout policy. For a matching call it swaps a derived abort signal onto
 * `exec.signal`; when that signal's own timer fires, it restores the upstream
 * signal and returns the structured `TOOL_TIMEOUT` error result. The `bash`
 * tool honors `exec.signal`, so its job is stopped and a runaway `find` or
 * `grep` no longer hangs the turn.
 *
 * Matching is by tool name and a word match in `arguments.command` (default
 * `\b(?:find|grep)\b`): `find /`, `git grep`, and `xargs grep` match while
 * `finder` and `ripgrep` do not. Background calls (`run_in_background: true`)
 * are left alone because they return a job id immediately and DSH applies no
 * timeout to them.
 *
 * @module dsh-bash-find-grep-timeout
 */

/** Stable plugin name (also the logger label and bundle row id). */
export const name = "bash-find-grep-timeout"

/** Required Host service: the tool registry whose `tools/execute` waterfall we wrap. */
export const inject = ["tools"]

/** Error code shared with the built-in timeout policy's structured result. */
const TOOL_TIMEOUT = "TOOL_TIMEOUT"

const DEFAULT_TIMEOUT_MS = 10000
const DEFAULT_TOOLS = ["bash"]
const DEFAULT_KEYWORDS = ["find", "grep"]

/**
 * The structured result substituted when this plugin's deadline wins.
 * The error code/name stay compatible with
 * `@deepseek-ai/dsh-tool-call-timeout-policy`; the text names this guard,
 * says the command was killed (not moved to the background), and tells the
 * agent how to retry without hitting the guard.
 *
 * @param {number} timeoutMs
 * @param {string} label
 */
function timeoutResult(timeoutMs, label) {
  const reason =
    `shell command containing ${label} was killed after ${timeoutMs}ms ` +
    "by the dsh-bash-find-grep-timeout guard"
  const text = [
    `Error: ${reason}.`,
    "It was not moved to the background. Narrow the search path or pattern " +
      "(prefer rg/fd), or rerun with run_in_background: true; background " +
      "calls are not capped by this guard.",
  ].join("\n")
  return {
    content: [{ type: "text", text }],
    isError: true,
    error: { message: reason, info: { name: "ToolTimeoutError", code: TOOL_TIMEOUT } },
  }
}

/**
 * Read a non-empty array of non-empty strings; otherwise use the default and
 * record one warning.
 *
 * @param {unknown} value
 * @param {string[]} fallback
 * @param {string} label
 * @param {string[]} warnings
 * @returns {string[]}
 */
function listOfStrings(value, fallback, label, warnings) {
  if (value === undefined) return fallback
  if (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === "string" && item.length > 0)
  ) {
    return value
  }
  warnings.push(`${label} must be a non-empty array of non-empty strings; using ${JSON.stringify(fallback)}`)
  return fallback
}

/**
 * Normalize the bundle row config. Invalid values fall back to defaults rather
 * than failing activation, so a typo never disables the plugin silently.
 *
 * @param {unknown} rawConfig
 * @param {(message: string) => void} warn
 */
function normalizeConfig(rawConfig, warn) {
  const source =
    rawConfig !== null && typeof rawConfig === "object" ? rawConfig : {}
  const warnings = []
  let timeoutMs = DEFAULT_TIMEOUT_MS
  if (source.timeoutMs !== undefined) {
    if (
      typeof source.timeoutMs === "number" &&
      Number.isFinite(source.timeoutMs) &&
      source.timeoutMs > 0
    ) {
      timeoutMs = source.timeoutMs
    } else {
      warnings.push(
        `timeoutMs must be a positive finite number; using ${DEFAULT_TIMEOUT_MS}`,
      )
    }
  }
  const tools = listOfStrings(source.tools, DEFAULT_TOOLS, "tools", warnings)
  const keywords = listOfStrings(
    source.keywords,
    DEFAULT_KEYWORDS,
    "keywords",
    warnings,
  )
  for (const warning of warnings) warn(warning)
  const escaped = keywords.map((keyword) =>
    keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  )
  return {
    timeoutMs,
    tools: new Set(tools),
    keywords,
    label: keywords.join("/"),
    pattern: new RegExp(`\\b(?:${escaped.join("|")})\\b`),
  }
}

/**
 * Plugin entry point.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {unknown} rawConfig bundle row `config`
 */
export function apply(ctx, rawConfig) {
  const logger = ctx.logger ? ctx.logger(name) : console
  const config = normalizeConfig(rawConfig, (message) => logger.warn(message))

  /**
   * Whether one tool call is one of the configured tools with a matching
   * command. Background calls are skipped: they resolve at once with a job id
   * and DSH never applies a timeout to them.
   *
   * @param {Readonly<{ name: string, arguments: unknown }>} exec
   */
  function matches(exec) {
    if (!config.tools.has(exec.name)) return false
    const args = exec.arguments
    if (args === null || typeof args !== "object") return false
    if (args.run_in_background === true) return false
    return (
      typeof args.command === "string" && config.pattern.test(args.command)
    )
  }

  ctx.effect(() =>
    ctx.on("tools/execute", async (exec, next) => {
      if (!matches(exec)) return next()

      const upstream = exec.signal
      const controller = new AbortController()
      let expired = false
      const onUpstreamAbort = () => controller.abort(upstream.reason)
      if (upstream.aborted) controller.abort(upstream.reason)
      else upstream.addEventListener("abort", onUpstreamAbort, { once: true })

      const timer = setTimeout(() => {
        // A caller cancellation that arrived first stays the first cause.
        if (controller.signal.aborted) return
        expired = true
        controller.abort(
          new Error(`${config.label} timed out after ${config.timeoutMs}ms`),
        )
      }, config.timeoutMs)

      exec.signal = controller.signal
      try {
        const result = await next()
        return expired ? timeoutResult(config.timeoutMs, config.label) : result
      } finally {
        clearTimeout(timer)
        upstream.removeEventListener("abort", onUpstreamAbort)
        exec.signal = upstream
      }
    }),
  )

  logger.info(
    "bash find/grep timeout active (timeoutMs=%sms, tools=%s, keywords=%s)",
    config.timeoutMs,
    [...config.tools].join(","),
    config.keywords.join(","),
  )
}
