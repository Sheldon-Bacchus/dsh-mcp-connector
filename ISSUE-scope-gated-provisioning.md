## Summary / 摘要

`always`-mode stdio connections are provisioned at Host startup regardless of whether any live session can reach them. On this machine 11 such connections cost **1040.6 MB** of working set while every one of them is bound to a specific project (`global: false`), so in an unrelated workspace they are pure cost: their tools cannot be called (the execution guard rejects them) yet their schemas are still registered.

This proposes moving the scope check **before** process provisioning: gate startup on "is there a live session whose workspace falls inside this connection's binding", and reconcile on `agent/created` / `agent/disposed`.

Measured on the same host after the change: **6 spawned / 5 dormant, 511.8 MB** — 528.8 MB recovered, with both the negative and positive controls passing.

> 中文摘要：`always` 连接在 Host 启动时无条件拉起，11 台合计 1040.6 MB，但全部 `global: false`、绑定在具体项目上。在无关工作区里它们既调不动（执行守卫拒绝）又照样注册 schema。本提案把作用域判定前移到进程申请之前，实测回收 528.8 MB，正负对照均通过。

## Problem

Observed on DSH `0.2.2-rc.5`, Windows, 11 `always`-mode stdio connections:

| connection | MB | bound project |
|---|---|---|
| film-studio | 241.0 | dramaclaw |
| rcsb | 165.6 | research-top (5 sub-workspaces) |
| gitnexus | 94.3 | dsh-projects (6 sub-workspaces) |
| qmd | 92.8 | dramaclaw, manhua |
| story-miner | 92.8 | manhua |
| repomix | 82.0 | dsh-projects (6) |
| wiki-local | 80.5 | research-top (5) |
| pageindex-local | 78.2 | research-top (5) |
| re-toolkit | 78.2 | ROBOLOX |
| tmdb | 24.0 | dramaclaw |
| biomcp | 11.2 | research-top (5) |
| **total** | **1040.6** | |

Every one of them is `global: false`. In a workspace outside those bindings:

- `mcp__<server>__<tool>` calls are rejected by the execution guard (`MCP 工具 X 不属于当前工作区`), so the processes are unreachable;
- the tool schemas are still registered — 112 tools / ~141 KB / ~42.5k tokens in this configuration.

So the cost is paid twice: memory for processes that cannot be called, and context for schemas that cannot be used.

Note the reverse is not symmetric — `session`-mode connections already behave correctly (13 of them, zero processes when not activated). Only `always` is unconditional.

## Proposal

Three changes, in order:

1. **Gate startup.** Before provisioning an `always` connection, resolve the set of workspaces that currently have a live Agent, and intersect it with `binding.projects`. No intersection → do not spawn; remember the connection as *deferred* (managed by the gate, distinct from `session` dormant).
2. **Reconcile on session arrival.** When an Agent is created (or its working directory lands in a bound workspace), provision deferred connections whose binding now matches.
3. **Release on session departure.** When the last Agent for a bound workspace goes away, release via the existing idle path. This is what makes the gate self-correcting rather than a startup-only optimisation.

Deliberately **not** changed:

- the per-call execution guard — it stays, and remains the authority for whether a tool may run;
- `session` semantics — already dormant-until-activated;
- connections with `global: true`, no `projects` binding, or legacy configuration — all pass the gate unconditionally (never silently drop a configured connection).

### Fail-open vs fail-closed, per level

This is the one design point worth arguing about, and the answer differs by level:

- **Per session**: resolution reuses `liveWorkspace.resolveWorkspaceId` (i.e. the tracker from #324). If a session's workspace cannot be resolved, that session simply contributes no eligibility — fail **closed** per session, same semantics as #326.
- **Global**: if the agent service itself is unavailable, the gate returns "eligible" for everything — fail **open**. The rationale is that this gate governs *process provisioning*, not *permission visibility*: fail-open here only wastes memory, it never grants access, because the call guard is untouched. Fail-closed at this level would silently remove configured connections from the user's projects.

#326 makes the right call for visibility. This makes a different call for resource provisioning, on purpose.

## Interaction with existing work

- **#324 / #326** — the per-session resolution here *is* the #324 tracker, including the #326 `7981c9f` path-identity fix (no trim, lowercase drive letter only) and `d12a62e` fail-closed branches. Nothing new is invented at that layer.
- **#329** — complementary, not overlapping. #329 answers "how does a session learn which connections exist" (catalog injected into systemPrompt). This answers "given that it knows, should the process be running". Both are needed.
- **#330 follow-up** — the PR text says `stdio lazy spawn + Windows Desktop cold-start A/B benchmarks will follow in a separate PR`. This is a report from that same area, including measured numbers, so it can serve as an input or a comparison baseline.

## Verification

Both controls, same host, after restart:

- **negative**: dramaclaw / ROBOLOX / manhua have no live session → `film-studio`, `tmdb`, `qmd`, `story-miner`, `re-toolkit` stay dormant, none spawned;
- **positive**: research-top and dsh-projects have live sessions → `rcsb`, `wiki-local`, `pageindex-local`, `biomcp`, `gitnexus`, `repomix` spawn on their own;
- **global untouched**: `pubmed` and `blender` are `global: true` with `session` mode — dormant, which is their normal state;
- **tool table**: in the unbound workspace no `mcp__*` tool is registered; `mcp_connector_*` still is.

Automated: 53 tests pass, 8 of them new (gate rejects, gate allows by default, session semantics take precedence, throws conservatively, deferred flag survives recovery, managed connections are reclaimable, unmanaged ones are not released, explicit switch to `always` lifts the gate). `scripts/check-syntax.mjs` passes over 90 files.

## Relationship to the #330 follow-up

#330 states: `stdio lazy spawn + Windows Desktop cold-start A/B benchmarks will follow in a separate PR`. This report comes from exactly that area, with one caveat worth stating up front.

The change is built on `lib/lazy-spawn.js`, a module that **does not exist on `main`** — checked all 13 public branches on 2026-12-04, none contains it. A PR against `main` would therefore have to carry that module too: roughly 338 lines of provisioning infrastructure, plus the 269-line scope gate on top.

Two ways to land it, in order of preference:

1. The follow-up PR introduces `lib/lazy-spawn.js` (dormant/deferred lifecycle, idle release, mode transitions) as its own commit; this scope gate rides on it as a second commit. Clean history, each piece reviewable alone.
2. If that infrastructure already exists in a private branch, this report is only the gate layer and can be rebased onto it — the three files touched here are `lazy-spawn.js`, `index.js`, and one new test file.

Either way, the measured numbers and the fail-open/fail-closed split above are the part worth arguing about before code; the rest is mechanical.

## Rollback

Single config switch `deferAlwaysUntilWorkspace: false` restores the old unconditional behaviour, independent of the code change.

## Patch

3 files, +269 −6. Happy to open a PR against current `main` if the direction is wanted — the local branch was built on an imported baseline (no shared history with `main`), so it would need rebasing first.
