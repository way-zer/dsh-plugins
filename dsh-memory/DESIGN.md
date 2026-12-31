# dsh-memory 设计说明

> 本文描述本仓库**当前代码**的设计，与实现一一对应（维护方式见 §12）。
> 不记录版本差异或变更历史；改动代码时同步更新本文。

---

## 1. 定位与设计原则

dsh-memory 是 DSH 的 Host-only 插件，为同一 profile 下的所有会话提供一份
**跨会话、人类可读、可编辑**的持久记忆。记忆是普通 Markdown 文件：

- `MEMORY.md`：**索引**，一行一个主题（`- [[topic-slug]] — 一句话摘要 #tag`）；
- `<topic-slug>.md`：每个主题一个文件，细节在这里；
- `daily/<YYYY-MM-DD>.md`：可选的**流水日志**（append-only；可与 pi-memory 共用；不注入、按需读/搜）。

记忆只存**长期经验**（决策、教训、偏好、可复用配方）。它**不是**跨会话 TODO：每个活有自己的
session，会话内待办属于该 session 自己的 todo 面；因此本插件不提供 scratchpad，也不做进度记录。
流水日志允许存在，但入选标准同样是**长期价值**（决策、结论、证据路径、教训），不是逐轮回放。
使用节奏：**干活中先把当天经验/证据 append 到 `daily/<date>.md`；任务收尾、用户确认没问题后，
再花时间沉淀**——把其中有长期价值的内容 promote 到主题文件 + 索引行，并删掉不再需要的；
不要在干活中途重构记忆结构。若记忆目录与 `pi-memory` 共用（软链或同一路径），
`SCRATCHPAD.md` 是 pi 的文件、本插件忽略且拒绝写入；`daily/` 是两边共用的日志。

四条设计原则（后续所有决策都由此推导）：

1. **记忆是用户资产**：纯 Markdown、结构可读、可 git/ jj、可 grep、可手工编辑；不放进会话日志、
   不用专有存储。插件只读它，不把用户数据变成插件内部格式。
2. **写入路径由插件持有**：`MEMORY.md` / 主题文件由插件自己的 `memory_write` /
   `memory_edit` / `memory_delete` 工具写（Host 进程里的 `node:fs`）。原因：会话文件沙箱在
   `workspace-write` 下拒绝工作区之外的一切写入，而记忆目录是跨会话共享的
   `~/.dsh/memory`。插件负责路径 containment（只允许目录内的相对 `.md`），读用插件自己的
   `memory_read` / `memory_search`（Host 侧，remote 会话也可用）；记忆依旧是普通 Markdown，
   diff 可见、可手工编辑、可 git。
3. **索引优先**：上下文里注入索引而不是全文；细节由模型按需 `memory_read`。注入体积可控，
   模型先看到"有哪些主题"，再决定读哪个文件。
4. **少基础设施**：零第三方依赖、无构建、无网络、无后台索引器；检索是本地 find/grep。
   唯一的外部进程是记忆目录含 `.jj` 时在每次写入后 best-effort 触发的 `jj util snapshot`
   （失败忽略，不影响写入）。安装即用，行为只取决于磁盘上的文件。

背景：思路源自 pi 的 `pi-memory` 扩展，但当前实现是独立设计，不保留其外部搜索引擎、
恢复记录和退出总结；流水日志只保留「按日 append 的 Markdown」这一点。

---

## 2. 组件与代码结构

```text
dsh-memory/
  package.json          # dsh.bundle.patch → ./cordis.patch.yml；零 dependencies
  cordis.patch.yml      # insert 一个 row：id = dsh-memory，name = @wayzer/dsh-memory
  locale/{en,zh}.json   # Plugin Manager 显示名/描述
  icon.svg
  LICENSE               # MIT
  CHANGELOG.md
  index.js              # Host 插件：apply()、6 个工具、prompt section/context、生命周期
  lib/core.js           # 纯逻辑：路径 + 写入 containment、目录清单、截断预览、上下文构建、盘点
  lib/search.js         # 本地 find/grep：searchMemory()
  test/                 # core.test.js / search.test.js / integration.test.js
  scripts/check-contracts.mjs
```

- `index.js` 依赖 DSH 服务：`tools`、`systemPrompt`、`fs`、`agents`（`inject` 声明）。不 import
  任何宿主侧包，工具定义直接写 raw JSON Schema。
- `lib/core.js` 与 `lib/search.js` 不依赖 DSH，只 import Node 内置模块（`fs` / `path` /
  `child_process`），可独立测试。
- 开发时 profile 可用 pnpm `link:` 安装本目录；row id `dsh-memory`，entry id 为 `include:dsh-memory`。

---

## 3. 数据模型

### 3.1 目录布局与语义

```text
<memoryDir>/                 # 默认 $DSH_HOME/memory（通常 ~/.dsh/memory）
  MEMORY.md                  # 索引（kind: index）
  <topic-slug>.md            # 主题文件（kind: topic）；[[topic-slug]] 指向它
  [sub/…]                    # 允许一层子目录（如 sub/foo.md，kind: topic）
  [SCRATCHPAD.md]            # pi-memory 所有：忽略且拒绝写入
  daily/<YYYY-MM-DD>.md      # 流水日志（共享 pi）：可写、可搜索，不注入/不盘点为 topic
  [recovery/]                # 旧格式遗留目录：忽略、拒绝写入
```

- 索引是**约定**，不是被插件解析的结构：插件只把 `MEMORY.md` 原文注入上下文，不校验、
  不重写、不强制格式。索引与主题文件的一致性由模型/用户维护。
- 空记忆目录是合法状态：注入一个最小上下文（只含目录路径与"还没有记忆"提示），
  保证模型知道该往哪写。
- `daily/` 只接受「一层、文件名为 `YYYY-MM-DD.md`」的形状；它不进入主题面（不注入、不列 topic），
  但 `memory_search` 会搜、`memory_status` 会报最新一篇。`recovery/` 仍完全忽略。

### 3.2 文件发现与指纹

- `core.listMemoryFiles(dir)`：递归根目录与一层子目录，只取 `.md`，跳过隐藏项、`daily/`、
  `recovery/`、`node_modules/`、`.git/`，以及 pi 所有的 `SCRATCHPAD.md`；每项返回
  `{rel, abs, kind, bytes, updatedAt, updated}`，排序为 index → topics（按名字）。
- `core.listDailyFiles(dir)`：单独列出 `daily/YYYY-MM-DD.md`（新→旧），供搜索与状态盘点；
  不参与签名注入。
- `core.memorySignature(dir)`：所有普通记忆文件 `rel:size:mtime` 的拼接，用于检测**外部修改**
  （编辑器、其它会话）而无需 watcher。
- `core.memoryInventory(dir)`：供 `memory_status` 的盘点结果（索引大小/主题列表/日志篇数与最新一篇）。

> `kind` 由文件名判定（`MEMORY.md` / 其它），决定注入顺序与搜索权重。

### 3.3 路径解析

`core.resolveMemoryDir({configDir, env})` 优先级：

1. row 配置 `memoryDir`（支持 `~` 展开）；
2. 环境变量 `DSH_MEMORY_DIR`；
3. `$DSH_HOME/memory`（`DSH_HOME` 未设时为 `~/.dsh/memory`）。

`core.memoryPaths(dir)` 派生 `indexFile`；`core.ensureDirs(dir)` 只创建目录
（主题文件与索引由 `memory_write` 创建）。

### 3.4 与 pi-memory 共用目录

若把 `~/.dsh/memory` 软链到 `pi-memory` 的目录（两边共用同一份记忆）：
`MEMORY.md`、主题文件与 `daily/` 两边共享（两边都往同一天的文件 append）；`SCRATCHPAD.md`
属于 pi-memory，本插件 `listMemoryFiles` 跳过、`resolveMemoryFile` 拒绝写入
（`SCRATCHPAD.md belongs to pi-memory`）。

### 3.5 写入路径与 containment

三个写工具实现在 `lib/core.js`：

- `writeMemoryFile(dir, relPath, section, content, { mode })` 按 **Markdown section** 写，
  不再有整文件写入。`section` 必填：标题行（`## Title`，限定级别）或裸标题（任意级别匹配，
  重名则拒绝并列出候选行号）。section 从标题行起，到**下一个任意级别标题**之前结束，所以
  各 section 互不重叠、`##` 不会吞掉其下的 `###`，文件其余部分字节不变。`mode` 只有
  `append`（默认）与 `replace`：`append` 把正文追加到该 section 正文末尾（下一个标题之前），
  未找到则按标题新建 section 追加到文件末尾（文件不存在则创建文件，无标题文件默认 `#`、
  已有标题的文件默认 `##`；带 `#` 前缀则用指定级别）；`replace` 替换已有 section 的正文、
  保留标题行，section 不存在直接报错。围栏代码块（```` ``` ````/`~~~`）里的 `#` 行不算标题。
  文件写入走同目录隐藏锁文件 `.<name>.memory.lock`（`wx` 创建，5s 超时，30s 视为陈旧锁），
  在锁内做读-改-写，再用同目录临时文件 + `rename` 原子替换，避免多会话并发追加丢块。
- `editMemoryFile`（精确文本替换，默认要求唯一匹配，`replaceAll` 才全替换）、
  `deleteMemoryFile`（锁内删除）。两者同样使用文件锁。
- 三个工具成功后都会触发 `core.snapshotMemory(dir)`：若记忆目录含 `.jj`，执行
  `jj -R <realpath> util snapshot`（5s 超时），串行排队、完全 best-effort——找不到 `jj`、
  非 jj 仓库、锁冲突或超时都静默忽略，不影响工具结果。面板插件直接写文件，不在这一触发路径内。
- 工具返回**不回显调用方提交的正文**（调用方本来就知道自己写了什么），只报写入后的文件形态：
  动作（创建文件/section、新增 section、追加 section、替换 section，含 section 标题）、
  字节/行数 before→after、首行、标题数与最后一个标题（`first line: … · N headings, last: …`）
  ——既能一眼看出有没有被覆盖/写错位置，也不把追加块的行数误读成「文件只剩这么多」。

`resolveMemoryFile(dir, relPath)` 是唯一校验入口：

- 名字必须非空、无 NUL，必须是相对路径（拒绝绝对路径 / Windows 盘符 / UNC）；
- 必须以 `.md` 结尾（记忆文件是 Markdown）；`SCRATCHPAD.md`（pi 所有）与 `recovery/` 等遗留目录
  拒绝；`daily/` 只允许一层 `YYYY-MM-DD.md`（其它形状拒绝）；
- `path.resolve` 后用 `path.relative` 确认仍在记忆目录内（拒绝 `..`）；
- 取「最深的已存在祖先」做一次 `realpath` 并再次 containment，确保目录内的符号链接不能把
  写入重定向到目录外；实际写入路径用 realpath 后的根拼接，因此 `memoryDir` 本身是符号链接
  （如 `~/.dsh/memory -> /data/memory`）时也能正常工作。

写失败（越界、非 `.md`、缺少 section/content、非法 mode、section 不存在或有歧义、`oldText`
不存在或有歧义、锁超时）抛 `MemoryFileError`，DSH 把工具异常归一化为错误结果，模型能看懂原因。

---

## 4. 上下文注入

### 4.1 两个贡献点

| 贡献 | 注册 | 名称 / 顺序 | 说明 |
|---|---|---|---|
| 使用指引（静态） | `ctx.systemPrompt.section` | `dsh-memory:guidance`，order `sectionOrder`（默认 3200） | 说明索引约定、`memory_write` / `memory_edit` / `memory_delete` 写入流程，并说明不要在记忆目录用通用 `write` / `edit` |
| 记忆快照（一次性） | `agent.inject(...)` @ `agent/created` / `compaction/end` | 消息 `source.kind = "memory-snapshot"`、`form = "snapshot"`、`sections[0].name = "dsh-memory:snapshot"` | 每个 context epoch 注入一次（默认 `snapshot: "once"`）：目录路径 + 索引 + 主题清单 |
| 记忆快照（legacy 动态） | `ctx.systemPrompt.context` | `dsh-memory:snapshot`，order `contextOrder`（默认 150），`required: true` | 仅 `snapshot: "stable" \| "per-turn"` 时注册；每次文本变化重新注入 |

两者都设 `interpolate: false`：记忆是用户自由文本，不能把 `{{...}}` 当 prompt 变量插值
（strict 插值会直接抛错）。

### 4.2 快照内容（`core.buildMemoryContext`）

按顺序拼接：

1. `## Memory` + `Memory dir: <绝对路径>` + 文件角色说明（长期经验、非 TODO）+ 一句写入路径与
   "起始地图"说明（写用 `memory_write` / `memory_edit` / `memory_delete`；需要当前状态时读
   `MEMORY.md`，不要把快照当实时视图）；
2. `### MEMORY.md (index)`：索引原文，上限 `LIMITS.indexMaxChars = 10000` 字符 /
   `indexMaxLines = 300` 行，中间截断（与 pi 共用目录时索引可能较长，故放宽）；
3. `### Topic files`：`- <rel> (<大小>, updated <YYYY-MM-DD HH:MM>)`，最多
   `topicListMaxFiles = 40` 个，超出提示剩余数量；
4. 总上限 `LIMITS.contextMaxChars = 18000` 字符，超出则中间截断。

`daily/` 日志**永不注入**（它是流水、会很长；模型需要时 `memory_read` / `memory_search`）。
空目录（无索引、无主题）时返回空字符串；`index.js` 的 `renderSnapshot` 会改为
注入最小上下文（目录路径 + 空状态提示），保证模型知道写入位置。

### 4.3 每 epoch 一次：快照只在"模型手里没有它"时注入

`snapshot: "once"` 是默认。快照不是 runtime-context 贡献，而是在 `agent/created`（以及压缩后的
`compaction/end`）时**一次性 `agent.inject()`** 成一条 user 消息（`source.kind = "memory-snapshot"`，
`form = "snapshot"`）。是否需要注入由**会话自身**判定——`session.surface.nodes` 里最近
一条 `user/message` 的 source kind，加上 `agent.inbox` 里待投递的消息——不靠插件内存
缓存：

- resume / 重新激活 / fork（消息仍在 surface 上）→ 不再注入；
- 记忆文件变化（插件工具、其它会话、外部编辑器）→ **不再注入**；
- **压缩把该消息 shadow 掉 → 压缩结束（`compaction/end`）后立刻再注入一次**（取当时磁盘状态）：
  与 harness 压缩后重建 system prompt 同理，不能让模型压缩后失去地图。注意 `/compact` 走
  `compaction.compactNow()`，是同一 agent 的 maintenance 任务，**不会触发 `agent/created`**，
  所以必须监听该事件而不是只靠会话启动；
- 消息还在 inbox 待投递（resume 后 idle）→ 不再排第二条（inbox 也算"已有"）；
- 新会话 → 注入它自己的那一条（取当时的磁盘状态）。

所以"一次"的粒度是**每个 context epoch**，不是整个会话生命周期。

代价与收益：模型看到的是"epoch 开始时的地图"，不是实时视图；换来的是请求前缀在两次
压缩之间稳定、会话日志不再堆积 10 KB 快照（实测某长会话曾有 72 条 runtime-context，
全部由快照变化引起）。
投递走 `queueMicrotask`，避开 `session append cannot reenter ...` 的发布栈重入保护。

`memory_status` 仍展示真实时间戳；注入文本**不含**加载时间/刷新原因等易变信息。

### 4.4 何时重建快照（legacy checkpoint 模式）

以下只适用于 `snapshot: "stable" | "per-turn"`。`once` 模式下，快照文本只在每次
投递前（`agent/created`、`compaction/end`）按当时磁盘状态重建，其余时间不重建。
legacy 模式的快照由 `index.js` 的 `createSnapshotStore(config, log)` 管理：

| 触发 | 行为 | 原因 |
|---|---|---|
| 插件启动 | rebuild（`plugin_start`） | 首次加载 |
| `agent/created` | rebuild（`session_start:<source>`） | 新/恢复/清空/压缩后的会话采纳磁盘状态——每会话的缓存边界 |
| `fs/observed` 命中记忆目录内的文件 | 标脏 | 模型（full-access 会话）刚用文件工具改过记忆，下一步应看到 |
| `memory_write` / `memory_edit` / `memory_delete` | 标脏（`memory_write` 等） | 插件自己写的记忆文件立即可见 |
| `memorySignature` 与上次不同 | rebuild（`files_changed`） | 外部编辑器/其它会话修改，没有 watcher 也能发现 |
| `compaction/end` | 标脏（`compaction_end`） | 压缩丢弃工具历史后的兜底 |
| 配置 `snapshot: per-turn` | 每次 assembly 重建（`per_turn`） | 兼容频繁手改文件的场景 |

实现要点：

- `fs/observed`（仅 legacy 模式）对读取也会触发；由于 §4.3 的内容寻址，读到文件后的重建会产生相同文本，
  DSH 去重后不会产生新消息，因此读操作不会造成上下文膨胀（只有一次目录扫描成本）。
- 指纹检测是每个 assembly 一次 `readdir + stat`（文件数量级为十几），成本可忽略；
  相比 `fs.watch` 更简单，也不会漏掉 NFS 等场景的事件。
- 快照的 `reason` 仅作为内部诊断字段，不进入注入文本。

---

## 5. 工具

六个工具都在 `index.js` 的 `registerTools(ctx, config, store)` 中注册，是 raw `ToolDefinition`：
`{name, description, parameters(JSON Schema), output:{schema:{text}, render}, execute}`。
返回值统一为 `{ text: string }`；参数在工具内部校验，非法输入 `throw`（DSH 归一化为错误结果），
"没有结果/没有文件"属于正常返回文本。每个工具声明 `presentCall`（卡片标题 + kind）供 UI 渲染。
六个工具还都声明 `host: "independent"`：它们始终在 Host 插件进程内读写 Host 的 `memoryDir`，
效果不随 Session 选择的执行主机变化；这样 remote 执行主机（SSH/Archon VM）会话仍可调用，
而 DSH 默认的 local-only 规则会以 `HOST_UNSUPPORTED` 拒绝此类调用。

| 工具 | 参数 | 行为 |
|---|---|---|
| `memory_read` | `file`、`offset`（1-based，默认 1）、`limit`（1–2000，默认 2000） | `core.readMemoryFile`：Host 侧读取带行号窗口；与写路径共用 containment；越界/缺失拒绝 |
| `memory_write` | `file`、`section`、`content`（三者必填）、`mode: "append" \| "replace"`（默认 `append`） | `core.writeMemoryFile`：section 级别 append/replace；append 可新建 section/文件；replace 要求 section 存在；文件锁 + 原子写；越界 / 非 `.md` / `SCRATCHPAD.md` / 非法 daily 形状拒绝 |
| `memory_edit` | `file`、`oldText`、`newText`、`replaceAll` | `core.editMemoryFile` 精确替换；默认要求唯一匹配 |
| `memory_delete` | `file` | `core.deleteMemoryFile` 删除一个记忆文件 |
| `memory_search` | `query`（必填）、`mode: "keyword" \| "regex"`、`limit`(1–25，默认 8) | 调用 `lib/search.js` 的 `searchMemory`；返回命中文件、`file:line` 与命中行 |
| `memory_status` | 无 | `core.memoryInventory` + 配置 + 搜索方式说明 |

三个写工具都直接调用 `lib/core.js`（`node:fs`），故意**不**经过 `ctx.fs`：见 §5.3。写入后
`store.markDirty(...)`，下一步注入即反映新内容；随后 await best-effort 的 jj snapshot（§3.5）。

### 5.1 `memory_search`（`lib/search.js`）

- 遍历 `core.listMemoryFiles` 的结果，逐文件、逐行匹配；跳过 >512 KiB 的文件；
- `keyword`（默认）：按空白分词，**每个词都出现在文件里**才命中（文件级 AND，大小写不敏感）；
  `#tag`、`[[link]]` 是普通子串，天然可搜；每个命中行 +1，标题行额外 +2，再按命中词数加分，最后乘文件权重；
- `regex`：`new RegExp(query, "gi")` 逐行匹配；非法正则返回 `{ok:false,error}`，工具抛错；
- 每个文件最多保留 3 行命中；排序权重 `index: 3 > topic: 2 > daily: 1`，标题行额外 +2；
- 搜索范围包含 `daily/` 日志（`listDailyFiles`），所以历史结论即使没进主题也能被找到；
- 输出 `Found N of M matching file(s) …` + `### <file>` + `> <line>: <text>`；总量上限
  `PREVIEW.searchMaxChars = 8000`；无命中时给出简化查询/改用 regex/看 `memory_status` 的提示。
- 无副作用、无缓存、无后台任务：结果永远反映当前磁盘。

### 5.2 `memory_status`

输出：记忆目录、索引字符数与更新时间、主题文件列表（最多 20 个，含大小/更新时间）、
搜索方式、`memoryDir`/`snapshot`/顺序配置，以及"用 `memory_write` / `memory_edit`
维护、MEMORY.md 保持索引"的提示。

### 5.3 为什么写工具在插件里（而不是 `ctx.fs`）

会话的文件策略是粗粒度的：`workspace-write` 只允许写「会话工作区 + 临时目录」，没有按路径
放行的白名单。记忆目录在 `~/.dsh/memory`（跨工作区共享），所以模型用通用 `write` / `edit`
维护记忆时，在 `workspace-write` 会话里必然被 `FS_SANDBOX_DENIED`；唯一的替代是整会话切
`danger-full-access` 或每次审批，两者都不合适。

Host 插件不受会话文件沙箱约束（插件进程以用户身份直接写盘），因此把「维护记忆」这件事收敛
到插件自己的工具里：`memory_write` / `memory_edit` / `memory_delete` 是模型唯一需要的写路径，
所有会话都能用，且校验全在 `core.resolveMemoryFile`（§3.5）——只能动记忆目录内的 `.md` 文件。
代价是插件自己要负责路径 containment 与原子写（已实现并有测试）；收益是「放行一个目录」变成
了插件的局部能力，而不是整个会话的全局放宽。

仍保留的通用写入路径：full-access 会话可以直接用 `write` / `edit` 改记忆文件；legacy 模式下
`fs/observed` 会让 runtime-context 快照跟上，`once` 模式不会再注入，需要当前状态时读文件。
guidance 仍引导模型优先用 `memory_*` 工具，保证任何会话行为一致。

---

## 6. 生命周期与注册

`apply(ctx, rawConfig)` 的执行顺序：

1. `normalizeConfig`（§7），warn 非法值；`core.ensureDirs`；
2. 创建快照存储并做首次 `rebuild("plugin_start")`；
3. `ctx.effect(() => ctx.systemPrompt.section(...))` 注册静态指引；
4. 仅 legacy 模式（`snapshot: "stable" | "per-turn"`）注册：`ctx.effect(() => ctx.systemPrompt.context(...))` 动态快照；
5. `ctx.effect(() => registerTools(...))` 注册 6 个工具（返回 disposer 数组）；
6. `ctx.on("agent/created", …)`（两种模式）；`ctx.on("fs/observed", …)` 仅 legacy；
   `ctx.on("session/event", …)`（`once` 监听 `compaction/end`，legacy 标脏）。

- 所有注册都挂在插件 fiber 的 effect / listener 上，插件卸载时自动解除；没有 timer、子进程、
  后台任务需要额外清理。
- 插件是 profile 级全局注册：同一进程内所有会话（含 subagent/teammate）共享同一记忆目录与
  同一份快照文本；每个新会话各自注入一次，内容相同不放大成本。
- 如需限制子 agent 写入，可在 `agent/created` 中用 `agent.ctx` + `ctx.tools.restrict()` 收紧；
  当前版本不做。

---

## 7. 配置

配置来自 bundle row（`cordis.patch.yml`），全部可选：

| 键 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `memoryDir` | string | `$DSH_HOME/memory` | 记忆目录；支持 `~` |
| `snapshot` | `"once"` \| `"stable"` \| `"per-turn"` | `once` | 快照投递策略：`once`=每个 context epoch 一条（§4.3），另两个是 legacy 动态刷新（§4.4） |
| `contextOrder` | number | `150` | legacy runtime-context 中快照的位置 |
| `sectionOrder` | number | `3200` | 指引在 system prompt 中的位置 |

优先级：row 配置 > 环境变量 `DSH_MEMORY_DIR` / `DSH_MEMORY_SNAPSHOT`。已知键值非法时
`warn` 并使用默认值；未知键忽略。`DSH_MEMORY_DEBUG=1` 打开 debug 日志。

插件**不导出 `Config`**：Cordis 在插件没有 `Config` 时把 row config 原样传给 `apply`，因此
插件自行归一化，避免为 schemastery 引入依赖。代价：Plugin Manager 没有设置表单，配置写
profile 的 `cordis.patch.yml`。

### 写入权限与沙箱

记忆的写路径是插件工具（`node:fs`），不经过会话文件沙箱，因此：

- 任何 `sandbox` 档次的会话都能维护默认的 `~/.dsh/memory`，不再需要把 `memoryDir` 指到
  工作区内；
- 真正的约束是 **Harness 进程** 对目录有 OS 级写权限（目录属于运行 DSH 的用户即可）；
- 读永远不受沙箱限制；`.md` 名字、目录 containment、`SCRATCHPAD.md`（pi 所有）与遗留目录的
  拒绝都在插件内校验，不需要审批机制；
- 若希望记忆随工作区走（多工作区各有一份），仍可把 `memoryDir` 指向工作区内路径，工具行为不变。

full-access 会话仍可直接用 `write` / `edit` 改记忆文件；legacy 模式下 `fs/observed` 会刷新
快照，`once` 模式下不会重新注入。guidance 要求优先使用 `memory_*`，让所有会话走同一条路径。

---

## 8. 关键设计权衡

| 决策 | 选择 | 备选/理由 |
|---|---|---|
| 检索 | 本地 find/grep（`lib/search.js`） | 外部搜索引擎/向量检索：对"索引+十几个主题文件"的规模过重，需装 CLI/建索引/模型下载；find/grep 永远与磁盘一致、零配置。语义检索的缺口由"先看索引、按主题读文件"补足 |
| 记忆形态 | 索引 + 主题文件 | 追加式日记：随时间膨胀、结构退化、难以人工维护；索引强制摘要+指针，控制注入体积 |
| 流水日志 | 可选的 `daily/YYYY-MM-DD.md`（每篇一个 `##` section，append），只收长期价值，不注入 | 完全禁止日志：很多结论先以「当天发现/证据」出现，直接进主题文件偏重；日志作为暂存区，靠搜索与 promote 收口 |
| 写入粒度 | 必填 `section`，只写一个标题块（到下一个任意级别标题为止），整文件 replace 已移除 | 整文件 replace：历史上多次误覆盖 daily（见插件记忆）；section 块互不重叠，最大影响面是一个标题块，`append` 默认也因作用域受限而安全 |
| 写入路径 | 插件内 `memory_*` 工具（`node:fs` + containment） | agent 的文件工具：`workspace-write` 下工作区外被沙箱拒绝，`~/.dsh/memory` 无法维护（详见 §5.3）；代价是插件自己负责路径校验与原子写 |
| 动态内容位置（默认） | `agent.inject` 一次性消息（每 context epoch 一条） | 塞进 system prompt 或每轮 runtime-context：破坏前缀稳定、会话日志堆积；inject 只在 epoch 边界投递 |
| 动态内容位置（legacy） | `systemPrompt.context`（runtime context） | 仅显式 `snapshot: "stable" \| "per-turn"` 时保留；runtime context 由 DSH 负责持久化、去重、按变化追加 |
| 快照策略 | once（每 epoch 一条）+ 内容寻址 | 每轮重建/每轮带时间戳：前缀 cache 失效、日志噪声；压缩后按 `compaction/end` 补发，地图不丢 |
| 依赖 | 零依赖、无 Config 导出 | 依赖 dsh 包/工具库：升级与离线安装面变大；raw ToolDefinition 已足够，schema 由 harness 校验（`scripts/check-contracts.mjs`） |
| 注册范围 | 全局（profile 级） | per-agent：记忆是跨会话资产，全局更符合"一份用户记忆"；收紧权限是后续可选项 |
| 作用域 | 只存长期经验 | 跨会话 TODO/进度：每个活有自己的 session，会话内待办用该 session 的 todo 面；记忆里存 TODO 会变成没人清理的噪声 |

---

## 9. 验证

- **单元**：`node --test test/core.test.js`（路径/清单/指纹/截断/上下文注入，
  以及写工具：section append/replace/新建、标题匹配与重名拒绝、围栏代码、默认级别、并发锁、
  精确替换与唯一性、删除、containment/符号链接拒绝、pi 文件拒绝、daily 形状校验与
  `listDailyFiles`/inventory.daily、`snapshotMemory` 的跳过/成功/失败 best-effort）、
  `test/search.test.js`（keyword AND、大小写、file:line、索引权重、regex、空结果、limit）。
- **集成**：`test/integration.test.js` 用 fake Cordis context 跑真实 `apply()`：注册 6 个
  工具且无 scratchpad 面、`memory_write` 默认 append / replace 写入 section 后快照跟进、
  新 section 写日志且不注入、越界/非 `.md`/`SCRATCHPAD.md`/非法 daily 名被拒、缺少 section 或
  mode 非法被拒、写入/编辑/删除各触发一次 jj snapshot（fake `jj` 验证）、`memory_delete` 生效、空目录也给出路径、
  legacy 模式外部创建/修改文件后注入出现、`fs/observed` 只对目录内文件生效、本地搜索（含 daily）、状态盘点
  （含日志最新一篇）、卸载时注销全部注册。
- **契约**：`scripts/check-contracts.mjs` 用已安装 harness 的 `assertSupportedJsonSchema`
  校验 6 个工具的 `parameters`/`output.schema` 与 prompt 贡献形状。
- **手动验证**：安装后 `memory_read` / `memory_write` / `memory_edit` / `memory_delete` /
  `memory_search` / `memory_status` 在任何 sandbox 档次以及 remote 执行主机会话里都应可用
  （插件读写不经过会话沙箱与执行主机）。
- 未覆盖：真实 `workspace-write` 会话里的端到端验证（机制上不经会话沙箱，工具测试已覆盖
  写逻辑）；真实 jj 记忆仓库的端到端 snapshot 验证（单元测试用 fake `jj` 验证调用与 best-effort，
  `jj util snapshot` 本身的执行未在测试里跑真实仓库）；跨主机/面板直写的并发冲突（写工具间有
  文件锁，面板有自己的 mtime 冲突检查）；大规模目录的性能（设计规模为索引 + 少量主题文件）。

---

## 10. 已知限制与后续

- 索引一致性靠模型/用户自觉：可在 `memory_status` 中增加"未被索引引用的主题文件"提示
  （提示而非强制）。
- 无语义检索：需要时先读索引再读主题文件；搜索只做词/正则匹配。
- 写工具的权限等于 Host 进程：containment 只保证不写到记忆目录之外，不防模型在目录内
  做出质量差的编辑（记忆本来就是允许编辑的用户资产）。
- 多会话经 `memory_write`/`memory_edit`/`memory_delete` 写同一文件有每文件锁；面板插件直写
  不经这把锁（靠 mtime 冲突保护），与写工具并发时仍可能最后写入者生效。
- jj snapshot 是 best-effort：记忆目录不是 jj 仓库、`jj` 不在 PATH、锁冲突或超时时不会留下
  snapshot，工具结果也不报错。
- 与 `pi-memory` 共用目录时，两边共享 `MEMORY.md`/主题文件/`daily/` 日志；pi 的 `SCRATCHPAD.md`
  不参与本插件（也不注入），pi 侧的 scratchpad 行为与 DSH 无关。
- daily 日志不注入、不自动 promote：模型要自己把有长期价值的内容从日志提炼进主题文件；
  `memory_status` 只报最新一篇，不替模型判断价值。
- 无记忆浏览 UI：如需页面，应新增 client 插件用 slot 渲染，不在 Host 塞 HTML。
- 全局共享：子 agent 默认也能读写记忆；如需隔离，用 `agent.ctx` + `tools.restrict()`。

---

## 11. 代码 ↔ 本文对应关系（改动时同步）

| 改动代码 | 同步更新本文 |
|---|---|
| `lib/core.js` 的 `LIMITS` / `buildMemoryContext` | §4.2 / §4.3 |
| `index.js` 的 `createSnapshotStore` 与 `ctx.on(...)` 列表 | §4.4 / §6 |
| `index.js` 的 `registerTools` / `defineMemoryTool` | §5 |
| `lib/core.js` 的 `resolveMemoryFile` / `writeMemoryFile` / `editMemoryFile` / `deleteMemoryFile` | §3.5 / §5.3 |
| `lib/search.js` 的 `searchMemory` 匹配/排序/输出 | §5.1 |
| `lib/core.js` 的 `listMemoryFiles` / `listDailyFiles` / `memorySignature` | §3.2 |
| `index.js` 的 `normalizeConfig` | §7 |
| `cordis.patch.yml` 的 row 结构 | §2 / §7 |
