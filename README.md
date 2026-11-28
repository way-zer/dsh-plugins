# dsh-plugins

A collection of DSH plugins. Each top-level package directory (`dsh-memory/`
today, more later) is an independent DSH bundle with its own version, tests,
README, and configuration.

## Packages

| Package | Description |
|---|---|
| [`dsh-memory`](dsh-memory) | Index-based Markdown memory of long-term experience: `MEMORY.md` index + topic files + optional daily journal, plugin-owned write tools, and one snapshot per context epoch. |

## Install

Install a package from this repository with its package path:

```text
plugin_manager(action="install_bundle", target="git+https://github.com/way-zer/dsh-plugins.git#path:/dsh-memory")
```

Each package README documents its own configuration and tools.

## Development

```bash
node --test dsh-memory/test/*.test.js
node dsh-memory/scripts/check-contracts.mjs
```

Packages are independent: no shared build step and no third-party dependencies.

## License

MIT. See [LICENSE](LICENSE); each package also ships its own copy.
