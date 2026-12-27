# @wayzer/dsh-afk

Makes the user's recent AFK state visible to the model and changes
behavior accordingly.

A Session is **active** only after a user input (a prompt, an answer to a
pending question, or a retry) and for two minutes after it. Merely viewing the
page does not reactivate an away user: someone who glances at intermediate
results while away stays inactive.

## States

| State | Meaning |
|---|---|
| `active` | A user input arrived within the last two minutes. Switching Sessions, hiding the tab, or closing the page does not cancel that window. |
| `inactive` | A client has reported this Session and no user input arrived within the last two minutes. `afk_status` reports the diagnostic reason: `idle` (visible, no input), `hidden`, or `not-in-view`. |
| `unknown` | No client has ever reported this Session and no recent user input exists (CLI, IM, subagents). Behavior is unchanged. |

Only durable user input starts the active window: `user`, `user-question-reply`,
and `retry` message sources. Injected context, approvals, focus changes, and
page visibility never do.

## Behavior

- On a state change, the plugin appends one short `afk-status` context message
  before the next model step. The message is content-addressed: the latest
  `afk-status` message in the Session surface is compared with the current text,
  so an unchanged state does not add repeated messages; a compaction that
  shadows it or a plugin restart re-announces once.
- `active`: stay interactive. Avoid long uninterrupted operations; announce a
  long-running operation with a brief message before starting it, state the
  outcome after it, and prefer background mode (`run_in_background: true`) so
  completion notifies the agent and the user can interject.
- `inactive`: do not ask questions; `ask_user_question` is denied by a tool
  guard. Brief progress messages are fine, but assume the user may not read
  them: the final message must be self-contained, with the key results, what
  changed, what remains uncertain, and what the user should check.
- `afk_status` is a read-only tool the model can call to inspect the current
  state.

The plugin deliberately does not use `systemPrompt.context` /
runtime-context: that mechanism re-emits the whole context snapshot whenever any
section changes, and the state is expected to change repeatedly during a
Session.

## Install

From this repository:

```text
plugin_manager(action="install_bundle", target="git+https://github.com/way-zer/dsh-plugins.git#path:/dsh-afk")
```

Or point `install_bundle` at a local package directory.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `activeWindowMs` | `120000` | How long after a user input the Session stays active. |
| `tabTtlMs` | `90000` | How long a Client heartbeat keeps a tab alive. |
| `denyAskWhenInactive` | `true` | Deny `ask_user_question` while inactive. |

## Development

```bash
node --test test/state.test.js
```

## Limits

- Requires the Web Client half; CLI, IM, and subagent sessions stay `unknown`.
- `approval` and plan review are not `ask_user_question`, so the tool guard does
  not cover them; the context only asks the model to avoid actions that need
  confirmation.
- A killed tab or lost network has no offline event; only the diagnostic reason
  may lag by one `tabTtlMs`. The state itself changes only on user input.

## License

MIT. See [LICENSE](LICENSE).
