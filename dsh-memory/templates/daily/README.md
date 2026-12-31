# daily

按日追加的流水日志，文件名必须是 `YYYY-MM-DD.md`（记忆工具只识别这个形状）。

- 只记有长期价值的决策、发现、证据路径、教训；不写逐轮回放。
- 写入用 `memory_write(file="daily/<YYYY-MM-DD>.md", section="## <条目>", content="...")`（`mode` 默认 `append`，section 不存在会在文件末尾新建）。
- 只有用户显式要求整理 daily 时，才把 `MEMORY.md` 顶部的整理水位更新到最后一天已沉淀的日期；平时追加不动水位，daily 原文保留、不删。
