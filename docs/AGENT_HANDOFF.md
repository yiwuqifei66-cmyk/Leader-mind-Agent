# Leader 智能体协作开发交接

更新于 2026-12-06。新对话可以从这里了解产品、代码入口和复测方法。当前状态和可认领任务以文首切片看板为准。 [项目进度](PROGRESS.md)

## 先确认你打开的是哪个目录

- 正式仓库目录是 `Leader-mind-Agent/`。从同级目录打开对话时，先进入这个仓库再执行 Git、构建和测试命令。本机活跃开发分支是 `docs/initial-project-planning`。接手时运行 `git status --short --branch` 和 `git log -5 --oneline`，核对当前分支和工作区。
- 旁路项目提供参考实现或只读团队知识快照。正式开发在本仓库进行。 [当前范围](SCOPE.md) · [运行手册](RUNBOOK.md#接入本地团队知识库)

## 项目做什么

Leader 智能体是给公司分区负责人使用的 AI 工作台。它把制度、业务资料和办事经验带进同一个对话，让负责人能查规则、判断当前情况适用哪条、给团队处理清单和带教建议，之后再跟进已确认的决定。首条试用场景是教务咨询审核与预约试听。

例如，用户问「武汉校区线上试听能直接排吗？」工作台按校区和上课方式检索适用规则，并提供可打开的原文。如果用户接着说「改线下」，系统按新条件重新检索，更新结论和引用。若用户问「这个学生今天已经约上了吗？」，需要查实际预约记录，当前只能指出核实渠道。演示资料用来验证系统行为，实际办理须以业务方确认的现行制度和正式记录为准。

## 当前能用什么，下一步还缺什么

| 模块 | 当前进度 |
| --- | --- |
| 对话工作台 | 本地支持匿名会话、历史、流式回复、失败重试、补问和切换话题。教务问答可打开版本化原文，清单或行动草稿可预览和复制。 |
| 回复卡片和加载状态 | B 版办理卡片用浅靛色结论区、编号步骤和琥珀色提示展示业务答复，原文、处理过程和复制在底部。短答保持紧凑。等待正文时展示实际运行阶段，正文到达后接续流式显示，断线可从卡片重连。实现提交 `ce4cf61`，74 项自动测试和 12 组浏览器检查通过。真实模型的等待时长待实测。 |
| 教务规则与引用 | SQLite 已支持按适用范围检索、版本引用和撤回。已用模拟资料验证校区缺失、改线上或线下、依据冲突和资料撤回。规则适用范围与正式案例仍需业务方验收。 |
| 教务业务题 | `74be604` 和 `d8b7d76` 固定了验收题并修正业务检索、答复和改约追问。2026-12-06 通过本地工作台接口复测，原题与换问各 10/10，包含跨两轮的改约题。题库使用团队待核样例，现行制度和正式办理口径等业务方确认。 [验收题与复测命令](BUSINESS_ACCEPTANCE.md) |
| 附件与模型 | 支持图片、Markdown 和 TXT。默认使用本地规则答复。已做 DeepSeek Flash、V4 Pro 的技术联调，Flash 验证过演示截图读取。截图可以提供线索，预约与付款等事实仍需查正式业务记录。 |
| 个人资料和记忆 | 已完成个人资料上传、检索和删除，以及记忆候选、确认、编辑和应用。现有隔离基于匿名会话。正式账号与分区授权、真实模型提炼的业务验收仍待完成。 |
| 组织经验与决定跟进 | 组织经验的审核、发布和按权限检索（FE-02 / AG-02），以及决定确认、行动留存和跨会话回查（FE-03 / AG-03），已有页面和 Agent 契约需求，仍待确认共享接口。现有个人记忆与行动草稿可作为各自的起点。 |

详细状态、已有测试和具体缺口见 [项目进度](PROGRESS.md)。真实业务数据接入、正式账号权限及上线验收应由产品和业务方共同确认。

## 从哪里读代码

前端使用 React、TypeScript 和 Vite。后端使用 Node.js 24、Fastify、TypeScript 和 SQLite。Agent 在后端进程内运行。

| 想看什么 | 入口 |
| --- | --- |
| 用户点击发送后，消息如何进入后端 | [前端对话状态](../frontend/src/useWorkbench.ts) → [前端 API 客户端](../frontend/src/workbenchApi.ts) → [Fastify 路由](../backend/src/app.ts) → [运行服务](../backend/src/run-service.ts)。运行服务推进任务并通过 SSE 把状态和回复推回工作台。 |
| 回复卡片、加载态与处理过程 | [回复布局](../frontend/src/ExchangeView.tsx)、[处理过程](../frontend/src/RunTracePanel.tsx)、[流式文字](../frontend/src/useStreamingText.ts)、[原文侧栏](../frontend/src/ReferenceDrawer.tsx)。 |
| Agent 如何决定补问、答复或给出引用 | [Agent 入口](../backend/src/agent/index.ts) → [对话分流](../backend/src/agent/dialogue.ts)、[规则检索](../backend/src/agent/retrieval.ts)、[证据判定](../backend/src/agent/evidence.ts)和[答复生成](../backend/src/agent/answer.ts)。 |
| 会话和教务原文存在哪，权限在哪里执行 | [工作台存储](../backend/src/workbench-store.ts)、[知识索引](../backend/src/knowledge.ts)和[后端 API 契约](BACKEND_API.md)。Event、请求与返回的数据结构见[代码契约](../backend/src/contracts.ts)。 |
| 个人知识库与长期记忆 | [个人工作台界面](../frontend/src/PersonalWorkspace.tsx)、[个人知识库](../backend/src/personal-knowledge.ts)、[个人记忆](../backend/src/personal-memory.ts)及[个人工作台 API](PERSONAL_WORKBENCH_API.md)。 |
| 要找教务回归用例 | [Agent 验收测试](../backend/test/agent-acceptance.test.ts)和[决策工作台前端测试](../frontend/test/decision-workbench.test.ts)。 |

前后端联调时，以 [后端 API 契约](BACKEND_API.md)及实际请求、响应为准。消息重试、流式恢复和引用预览等行为要一起考虑，避免页面通过但历史或引用失效。

## 本地启动与复测

工作台已运行时，打开前端 `5173`，选择「本地规则」，发送「预约试听前要核对什么？」，再从回复底部打开处理过程和原文。 [本地工作台](http://127.0.0.1:5173/)

独立演示默认使用后端 `3001`。团队题库复测依赖团队快照，按运行手册使用后端 `3101`。 [运行手册](RUNBOOK.md)

需要从头启动时，在正式仓库根目录使用 PowerShell 和 Node.js 24。独立工作树使用自己的 SQLite 文件，导入样例与启动服务使用同一个 `WORKBENCH_DB_PATH`。

```powershell
git status --short --branch
npm ci
npm run knowledge:seed
npm run dev
```

```powershell
npm run check
npm run build
npm test
node --import tsx --test frontend/test/decision-workbench.test.ts
```

`npm test` 执行后端测试，前端决策工作台的测试用最后一条命令单独运行。改动跨越页面、接口和 Agent 输出时，一并核对交互、响应字段及回归用例。

## 下一轮怎么接

- 继续验收界面时，从本地端口复现具体问题，带上问法、所选模型和截图。真实模型接入时复测等待、首段正文、失败和重连。
- 继续教务业务验收时，先拿到对应校区和试听形式的现行口径，再用已有题库复测。
- 继续改引用质量时，按切片看板确认空壳片段过滤和原文预览范围。 [项目进度](PROGRESS.md)

## 接到任务后怎么协作

1. 先读 [当前范围](SCOPE.md)、[项目进度](PROGRESS.md) 文首、[共识日志](DECISIONS.md)、[仓库开发规则](../AGENTS.md)、[项目需求](REQUIREMENTS.md)和[现有职责](TEAM.md)，结合具体任务确认范围。现有文档按工作台和 Agent 职责分工。多窗口时一窗只认领一条切片。三人协作时，前端、后端与知识、Agent 可以作为对齐任务的边界，具体认领由团队确认。
2. 每项开发先明确改哪个模块、会影响谁、用什么样例验收。工作台负责页面、会话、任务状态与资料服务，Agent 负责模型、补问、证据选择和输出。涉及共享接口、权限或持久化时，由相关负责人先对齐字段、错误与状态，再用同一组模拟或脱敏样例联调。
3. 使用独立分支或工作树，提交范围聚焦本次任务，保留其他成员的本地改动。演示和测试使用模拟或脱敏资料，真实业务资料、模型密钥和本地数据库留在各自环境。提交前按改动范围验证并更新进度，区分实现完成、联调通过和业务验收。
