# 与上游的关系（2026-12-04 实测）

上游：https://github.com/duhu2000/dsh-mcp-connector
远端 `upstream` 已加入，`upstream/main` = `862b792`，package.json 版本 **0.2.125**。

## 结论：不从上游整体合并

本地这份不是 0.2.125 的快照，而是「0.2.125 附近的代码 + 若干未合并 PR 的分支代码 + 本仓库自研」。
两边互有增减，且**本地多出来的那部分正是要用的能力**。

拉平到上游 = 删掉下面 7 个文件，等于回退功能。所以合并方向只能是向上游输出，不是从上游吸收。

## 本地独有（上游 main 没有，7 个）

| 文件 | 说明 |
|---|---|
| `lib/lazy-spawn.js` | stdio 按需启停。上游 #330 的 PR 描述里写明「stdio lazy spawn 会在后续 PR 单独提交」，尚未落地。本仓库的 scope 资格门建在它上面。 |
| `lib/slash-mcp.js` | `/mcp` 斜杠命令，对应上游 #330（open）。 |
| `lib/session-tool-grants.js` | 会话工具授权账本，1275 行。 |
| `lib/tool-injection-overrides.js` | 逐工具的注入覆盖。 |
| `lib/domain-groups.js` | `@爬虫` `@编程` 这类分组，状态输出里在用。 |
| `lib/agent-identity.js` | Agent 身份解析。 |
| `lib/persisted-json.js` | 持久化 JSON 写入。 |

## 上游独有（本地没有，3 个）

| 文件 | 用途 | 为什么没搬 |
|---|---|---|
| `lib/stdio-import-probe.js` | 导入 stdio 连接前试跑一次，关 stdin 拆除，不建 Loader 条目 | 68 行，本地已有等价的 stdio 探测逻辑，搬来是等价替换 |
| `lib/connectors/json-import-preview.js` | JSON 导入预校验（路径、保留字防原型污染、字段长度） | 依赖 `lib/util.js`（本地没有），要连带搬一整套 |
| `lib/i18n/locales/en/json-import.js` | 上一条的英文文案 | 随上一条 |

## 已核对：上游 #326 的两个修复本地都有

#326 是 #324 合并时漏掉的两个 commit：

- `7981c9f` 路径身份 —— `defaultNormalizePath` 不 trim，Windows 只 lowercase 盘符。本地 `lib/live-workspace.js:75-79` 就是这个行为。
- `d12a62e` fail closed —— 工作目录服务缺失/空/抛错时返回 `undefined`，不用创建期 sessionIds 重新授权。本地 `lib/live-workspace.js` 三处 fail-closed 返回都在。

所以 #326 合并后不需要再搬一次；但**合并后要比对一次**，确认没有新的 fail-open 分支被引入。

## 待跟的上游

- **#326**（open）—— 上面两个 commit 进 main。落地后比对 tracker 版本。
- **#329**（open）—— 把 session 连接的 compact catalog 注入 systemPrompt（`mcp-connector:session-catalog`，schema-free，`interpolate: false`）。这条与我们做的「只为用得上的连接起进程」互补：它解决会话开局怎么知道有哪些连接，我们解决知道之后要不要起进程。**值得搬，但等它合并**——今天还在更新，且本地 `session-injection.js` 与 main 已有 116 行差异，现在搬要重复适配。
- **#330 后续**（未排期）—— stdio lazy spawn + Windows 冷启动 A/B。落地时与本仓库 `lib/lazy-spawn.js` 对照。

## 本地自研：scope 资格门

`feat/scope-first-provisioning` 分支，commit `01cf0de`。

- 唯一目的：`always` 连接不再在 Host 启动时无条件 spawn。
- 判据：现在有没有活着的会话，其工作区落在这条连接的绑定里。
- 单会话解析复用 `liveWorkspace.resolveWorkspaceId`（即上游 #324 的 tracker），因此**单会话级已 fail closed**。
- 只有「整个 agents 服务不可用」时才 fail open 放行全部 —— 这里管的是进程供给不是权限，fail open 只损失内存，不丢功能。
- 开关：`deferAlwaysUntilWorkspace: false` 恢复旧行为。
