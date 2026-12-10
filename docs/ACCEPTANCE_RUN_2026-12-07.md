# 十道业务题复测记录（2026-12-07 凌晨）

给接手的 Agent 用。记录本次复测的环境、结果、失败类型、已确认的事实和未确认的假设。本文只陈述观察到的数据，不替代业务判断。

## 环境

- 页面：`http://127.0.0.1:5173/`，Vite 代理到 `127.0.0.1:3001`（当前进程 PID 57296，启动于 2026-12-07 00:29）。
- `3101` 已停止。之前挂在 `3101` 的团队快照（`linked-team.*` 编号）现在不可用。
- `3001` 当前提供 62 份资料，团队资料编号带 `team-` 前缀（例如 `team-consultation-review`、`team-edu-enrollment-p04`），没有 `linked-team.` 编号。
- 团队快照的源文件位置未知。运行手册中的 `../Leaderagent-frontend-pr/...` 在本机不存在，桌面搜索未找到 `preview.sqlite`。
- 后端测试：`npm test` 115 项通过（2026-12-07 00:50）。

## 复测结果（已保存的两次完整运行）

脚本：`node scripts/evaluate-business.mjs --base http://127.0.0.1:5173 --model <模型> --verbose`

| 模式 | 通过题数 | 通过轮数 | 原始输出 |
| --- | --- | --- | --- |
| deepseek-flash | 1/10（仅 B10） | 2/11 | `.data/acceptance-2026-12-07-flash.txt` |
| local-rules | 0/10 | 1/11 | `.data/acceptance-2026-12-07-local-rules.txt` |

### 第一类：引用编号不匹配

题库 `docs/business-acceptance-cases.json` 的 `sources` 写的是 `linked-team.*`，当前资料编号是 `team-*`。脚本报「未引用预期资料」，但答复引用的资料内容与题目要求一致，只是前缀不同。

两份日志中都出现这一类失败的题：B01、B02、B03、B04、B05（第 2 轮）、B06、B07、B08、B09。B10 在 local-rules 中也因为编号 `training` 与 `linked-team.training` 不符而失败。

只统一编号前缀（改题库或改后端）即可分离这一类，重跑判断。本次没有做这项修改。

### 第二类：要点缺失（local-rules 模式）

local-rules 模式下，部分题目缺少题库要求的要点，例如：

- B03：缺「课时」「上课时间」「费用」，以及「确认.{0,16}(?:发报名方式|再发方式)」
- B05（第 2 轮）：缺「周日上午」
- B06：缺「合格截图、已审核样例、补齐」
- B10：缺「模拟演练」

这些失败与编号问题可能同时存在，需要在统一编号后重新判断。

### 第三类：`INVALID_AGENT_RESULT`（代码问题，间歇性）

在一次未保存的运行中（flash 模式，`5173`），B02 与 B08 都返回 `failed / INVALID_AGENT_RESULT`。

之后对 flash 模式重复提交做了验证（每个问法三次，结果由 `GET /api/runs/{runId}` 读取）：

| 问法 | 次数 | 结果 |
| --- | --- | --- |
| 咨询审核和公开课审核分别关注什么？（B02） | 3 | `answered` × 2，`failed` / `INVALID_AGENT_RESULT` × 1 |
| 凭证、报名与排课分别核对什么？（自拟问法） | 3 | `conversation` × 2，`failed` / `INVALID_AGENT_RESULT` × 1 |
| 家长发来付款截图，教务确认报名和排课前要核实哪几项？（B08 题库原题） | 3 | `answered` × 3 |

结论：B02 有间歇性失败；B08 原题本次三次都成功。自拟的「凭证…」问法会被路由成一般问答（`conversation`），它不查资料，所以不满足业务题的引用要求。这属于分流问题，与 `INVALID_AGENT_RESULT` 是两件事。

### 服务端日志中的其他记录

`.grok` 终端日志中出现过一条 `SyntaxError: The requested module './compose.js' does not provide an export named 'invalidResult'`。这是改动文件时热重载的瞬间错误，当前 `compose.ts` 已导出 `invalidResult`，与提交版本一致，不是当前运行的问题。

## 失败原因：已确认与未确认

已确认：

- 失败码 `INVALID_AGENT_RESULT` 由后端某个输出校验抛出。`run-service.ts` 只记录错误码，不记录是哪一处校验。
- `index.ts` 第 49 行附近调用知识循环（`loop.ts`）。**更正**：循环返回的答复就是最终答复，不会再经过 `composeBusinessAnswer`（`index.ts` 第 109 行的条件含 `!usedKnowledgeLoop`，循环回退时 `fallbackModel` 也为空）。因此 `compose.ts` 的校验不是循环路径上 `INVALID_AGENT_RESULT` 的来源，下面的假设 1 对循环路径不成立，只可能出现在没有启用循环的路径。见 `docs/ANSWER_STYLE_HANDOFF.md`。

未确认（假设，需要验证）：

1. （已被更正，见上）`compose.ts` 的 `verifyComposition` 或 `sourceNotice` 检查拒绝了模型输出。循环路径不经过 compose，这条只适用于未启用循环的路径。
2. 循环内 `terminalResult` 的某项校验（段落数、`referenceIds` 不在已观察集合中、`verifyVisibleText`）拒绝了模型的终止动作。

两个假设都还没有用日志确认。

## 复现方法

```powershell
node scripts/evaluate-business.mjs --base http://127.0.0.1:5173 --model deepseek-flash --verbose
```

或直接提交问题，轮询 `GET /api/runs/{runId}`，读取 `error.code`。

## 建议的下一步（按顺序）

1. 统一编号前缀：题库 `linked-team.` 与当前 `team-` 二选一，重跑，先把编号类失败分离出来。
2. 给 `compose.ts` 与 `loop.ts` 的每个 `invalidResult()` 调用点加位置信息（文件名加行号）的诊断日志，只记录位置，不记录用户内容或模型输出全文。
3. 用同一问法重复提交 B02 十次左右，用诊断日志确认拒绝位置。
4. 根据位置修复：如果是 `compose` 的脱敏提示检查误伤，应放宽检查或在输入中明确告知模型不要复述提示语；如果是循环终止动作的校验，应检查模型常见的违规形式。
5. 「凭证、报名与排课分别核对什么？」这类问法被路由成一般问答，需要在分流里归为业务题。
6. 团队快照恢复后，用原来的 `linked-team.*` 编号复测一次，把编号问题与答复质量分开。

## 文件

- `.data/acceptance-2026-12-07-flash.txt`：deepseek-flash 模式完整输出
- `.data/acceptance-2026-12-07-local-rules.txt`：local-rules 模式完整输出
- 服务端日志：`C:\Users\yiwu\.grok\agent-host-daemon\projects\C-Users-yiwu-Desktop-leader\terminals\13303.txt`
