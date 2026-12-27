# @wayzer/dsh-bash-find-grep-timeout

Caps shell commands whose `command` contains the word `find` or `grep` at
10 seconds. When the deadline passes, the plugin aborts the tool call's signal
and returns a `TOOL_TIMEOUT` error that names this guard, says the command was
killed, and tells the agent how to retry:

```text
Error: shell command containing find/grep was killed after 10000ms by the dsh-bash-find-grep-timeout guard.
It was not moved to the background. Narrow the search path or pattern (prefer rg/fd), or rerun with run_in_background: true; background calls are not capped by this guard.
```

The `bash` tool honors `exec.signal`, so its job is stopped; a runaway
`find /` or repo-wide `grep` no longer hangs the turn.

## Behavior

- Matching is by tool name (default `bash`) and a word-boundary match in the
  command string: `find`, `git grep`, and `xargs grep` match while `finder`
  and `ripgrep` do not. The effective regex is `\b(?:find|grep)\b`.
- Implemented as a `tools/execute` waterfall wrapper (the documented place for
  timeout policy): it swaps a derived abort signal with a timer onto
  `exec.signal` and restores the upstream signal when the call settles. A
  shorter `timeoutMs` the model passes to `bash` still fires first (the bash
  tool's own timeout promotes that command to a background job); a longer one
  is capped by this plugin's deadline. This is a kill-style timeout: the
  process is stopped, not promoted.
- `run_in_background: true` calls are skipped: they return a job id
  immediately and DSH applies no timeout to them.
- The call falls back to its original result when the caller cancels before
  the deadline; the plugin never turns a user cancellation into a timeout.
- The plugin needs only `ctx.tools`; a profile without the tool registry keeps
  the row inactive.

## Configuration

All fields are optional (defaults shown):

```yaml
- insert:
    - id: bash-find-grep-timeout
      name: '@wayzer/dsh-bash-find-grep-timeout'
      config:
        timeoutMs: 10000
        tools: [bash]
        keywords: [find, grep]
```

Put overrides in `cordis.patch.yml`; the user patch layer survives upgrades.

## Limitations

- The timeout is cooperative: it notifies the tool through `exec.signal` and
  waits for it to settle before returning. A tool that ignores cancellation
  keeps the caller waiting.
- Matching is textual, not shell-parsed: a command that merely mentions `find`
  or `grep` (for example inside a quoted string) also gets the deadline.
- Applies only to the configured tools' `command` argument; `terminal_send`
  and other non-tool shells are not affected.
