# dsh-plugins

A collection of DSH plugins. Each top-level package directory is an independent
DSH bundle with its own version, tests, README, and configuration.

## Packages

| Package | Description |
|---|---|
| [`@wayzer/dsh-afk`](dsh-afk) | Injects the user's two-minute AFK state: active turns keep status updates and prefer background work; inactive turns block questions and require a self-contained final report. |
| [`@wayzer/dsh-bash-find-grep-timeout`](dsh-bash-find-grep-timeout) | Caps shell commands containing `find` or `grep` at 10 seconds and returns a clear timeout error. |
| [`@wayzer/dsh-memory`](dsh-memory) | Index-based Markdown memory of long-term experience: `MEMORY.md` index + topic files + optional daily journal, plugin-owned write tools, and one snapshot per context epoch; ships a reference `templates/` starter. |
| [`@wayzer/dsh-tool-session-title`](dsh-tool-session-title) | Gives the agent a `set_session_title` tool and injects the session title (start and every change) without touching the system prompt. |

## Install

Install a package from this repository with its package path:

```text
plugin_manager(action="install_bundle", target="git+https://github.com/way-zer/dsh-plugins.git#path:/dsh-afk")
plugin_manager(action="install_bundle", target="git+https://github.com/way-zer/dsh-plugins.git#path:/dsh-memory")
plugin_manager(action="install_bundle", target="git+https://github.com/way-zer/dsh-plugins.git#path:/dsh-tool-session-title")
```

Each package README documents its own configuration and tools.

## Development

```bash
node --test dsh-afk/test/*.test.js
node --test dsh-memory/test/*.test.js
node --test dsh-tool-session-title/test/*.test.js
node dsh-memory/scripts/check-contracts.mjs
node dsh-tool-session-title/scripts/check-contracts.mjs
```

Packages are independent: no shared build step and no third-party dependencies.

## License

MIT. See [LICENSE](LICENSE); each package also ships its own copy.
