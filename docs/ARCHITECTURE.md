# 架构与契约地图（ARCHITECTURE）

规划/成文 → 15 秒单次限制，连接失败或超时在总预算内最多重试一次 → 按出现顺序绑定共享摘录 → 独立核验 → 来源复查。流诊断区分 HTTP 状态、首包、首次内容与末次进展，不记录内容。核验共享原问，家长及多行摘录任务按列编码，长家长句按整行回指去掉统一问候后的可见草稿，非整行保留原句。核验按原问识别已经明示的风险条件，分开判断共情与实际保证。已标记越权承诺的任务即使检索失败也保留核实指引，取消优先。普通运行仍为 45 秒。

多行方法摘录在核验输入中以原文前缀、所选正文 text 和后缀无损重组。所选正文显式保留，避免将前言误认为全部依据。只有实际展示的步骤参与声明泄漏检查，完整来源仍用于条件及冲突检查。有摘录的长引用 ID 用事实下标回指。家长整段选引以 internalEvidenceIndex 标明内部来源，按语义审核 parentText 及实际家长草稿，诊断仅记录受控字段。多任务家长答复共用的追问和核实安排只写一次。

按沟通对象和独立问题分配任务，逐项限制 parentText。字段错误在预算允许时重新成文一次，沿用原任务与事实，重新走全部校验。家长草稿合并为一次“您好，”问候，内部提示分列。方法步骤保留业务条件，排除资料声明。成文使用 low，家长对外句可用 @source 选取唯一引用的整段原文，由服务端在逐字校验前还原。独立核验仍单独调用模型，使用 none 直接返回结构化判定，逐项区分材料核实与结果断言，按交付类型和原问逐项查漏。家长草稿把答复状态 resultKind 与交付类型 deliverable.kind 分开。相同事实范围及发布状态可提到 allFacts，共享条件不一致则逐条保留。核验用事实下标和 UTF-16 半开区间表示连续摘录，重试进一步压缩引用和重复字段，保留全部事实、冲突与引用映射。模型阶段记录输入字符数、首包和结构完成耗时、剩余预算。默认核验单次 15 秒，普通运行 45 秒，仅超时可在预算内重试一次，发布前复查来源。Wiki 指南排序考虑标题命中，最终引用仍绑定原始分段。

## 工作库选择与运行路径

生产已独立运行 PostgreSQL 17，使用 postgres-production 和固定 leader_live 架构。[生产部署与恢复](RUNBOOK.md#生产-postgresql-17)与下述本机流程相互独立。

本机 3001 已切换到 PostgreSQL 17。未做本机切换的新工作区仍可使用 SQLite。[数据库入口](../backend/src/database.ts)读取[本机配置](../backend/src/postgres/profile.ts)，应用和日常维护命令使用同一目标。测试库与工作库使用不同端口、账号、数据库和架构。启动校验失败时停止，禁止双写和连接失败后自动改写原文件。

[启动入口](../backend/src/server.ts)在加载模型和团队资料之前确定存储。工作台监听 127.0.0.1 的 3001 端口，通过[连接池](../backend/src/postgres/connection.ts)访问 56549。预检服务限用 56550 和预检架构，离线演练限用 56548 及 56547 测试库。单个工作库只允许一个服务持有会话锁。服务重启后，将中断的回答标成可重试，恢复可继续的记忆任务。

[问答执行](../backend/src/postgres/local-run.ts)复用教务 Agent、模型目录和只读团队适配器，最多取最近 12 条消息。引用在写入和展示时按归属、版本、原文和适用范围复核。报价追问重新查证原文。正式答复和引用在同一事务提交。[事件订阅](../backend/src/postgres/run-events.ts)支持断线重连和独立进度快照。旧版待核样例只允许在历史中标记回看，撤回或不可用的依据不能进入新回答。

[资料导入](../backend/src/postgres/import.ts)提交后通知同一架构的监听器。启用自动审核后会在启动和重连时复核遗漏变化。[审核服务](../backend/src/postgres/wiki-review.ts)在内存中复用原规则，落库前比较共享原文与审核快照。私聊和个人资料不进入审核快照。[维护命令](../backend/src/postgres/knowledge-maintenance.ts)覆盖规范库整理、导入、关联原件和 Wiki 扫描。持久化数据只写 PostgreSQL。备份与恢复详见[本机切换验收](POSTGRESQL_ACCEPTANCE.md)。

## Wiki 自动审核

样例内容核查记录写入 wiki_source_assessments，按文档、版本和内容摘要匹配。参考稿仅退出重复提醒，未解决事项展示具体问题。正式摘录独立版本化，逐条检查的来源号与结论序号分开。见[复核记录](w3-review/content-review.md)。

启用后，[任务处理](../backend/src/wiki-auto-review.ts)响应启动和共享制度变更。[原文匹配](../backend/src/wiki-auto-sources.ts)筛选范围与版本，[模型检查](../backend/src/wiki-auto-model.ts)起草并独立复核。[存储层](../backend/src/wiki-store.ts)原子发布，异常由审核员通过 GET /api/wiki 的 autoReview 查看，POST /api/wiki/auto-review/retry 可重试。配置、边界和引用验证见[方案 B](w3-review/auto-review.md)。

> 面向快速定位与防黑盒排查的全栈地图；完整接口字段见 [BACKEND_API.md](BACKEND_API.md) 与 [PERSONAL_WORKBENCH_API.md](PERSONAL_WORKBENCH_API.md)，本机详细 Agent 流程图见本机忽略的 `docs/AGENT_ARCHITECTURE.local.md`。

## 答复发送前的制度核对

规则检索与模型工具循环按本轮引用编号传递实际片段。生成与润色结束后，[答复检查](../backend/src/agent/policy-guard.ts)先核对高风险说法的来源，再由 [Agent 入口](../backend/src/agent/index.ts)完成校验并输出。范围、降级和验收见[设计单](w3-review/answer-safety.md)。

## 可选的 LLM Wiki

W3 启用后，`app.ts` 通过知识变更通知触发 `wiki-catalog-service.ts` 增量编目。变更轮询负责补查遗漏。目录摘要整理可由授权人员通过 `wiki-routes.ts` 手动发起，沿用 `weekly_summary` 模式名以兼容已有任务，无每周定时器。开发者按[上传后检查表](w3-review/README.md)核查本批资料。

W1 把审核员主动选段与批量扫描分开。多份共享原文经分项整理和人工审核形成场景页。普通问答先检查整页适用性，按分项取回原文并登记本轮引用。未命中时使用原检索，价格沟通保留专用处理。见[接口](BACKEND_API.md#Wiki-场景草稿)。

详见[试用指南](LLM_WIKI.md)。`wiki-ingest.ts` 扫描共享资料并按需请求模型建议。`wiki-store.ts` 保存页面、修订、链接、来源、变更单、问题、操作日志和全文索引。发布事务使用草稿修订号和页面基准版本防止并发覆盖。`wiki-routes.ts` 通过账号 ID 清单限制审核操作，入口为 `WikiReview.tsx`。

`wiki-query.ts` 读取已发布页面，按原文有效性、审核状态和适用范围过滤。RunService 为原文登记运行内引用。Agent 保留已有的固定业务分支和引用复核，`wiki-draft.ts` 处理价格沟通的补充条件和缺证据时的成稿。

## 1. 技术栈与运行命令
- **前端**：React 19 + TypeScript 5.9 + Vite 8 + Tailwind CSS v4 + `lucide-react`（默认端口 `5173`，`/api` 代理到后端 `3001`）
- **后端**使用 Node.js 24、Fastify 和 TypeScript。本机 `3001` 已使用 `pg` 连接 PostgreSQL 17，独立 SQLite 工作区使用 WAL 和 FTS5。
- **Agent 与模型**：与后端同进程运行；支持 `local-rules` 确定性规则、DeepSeek Responses API（`deepseek-flash` / `deepseek-v4-pro`）及 OpenAI 兼容接口（配置位于 `.data/model.env`）
- **常用开发与验收命令**：
  - 启动：`npm run dev`（或先 `npm run knowledge:seed` 导入示例资料）
  - 四项必跑检查：`npm run check`、`npm run build`、`npm test`、`node --import tsx --test frontend/test/decision-workbench.test.ts`
  - 四组归因真机回归（库内话术/库内规则/库外放行/红线拦截）：`node scripts/eval-kb-attribution.mjs --url http://127.0.0.1:3001 --model deepseek-flash`
  - 业务十题实机回归：`node scripts/evaluate-business.mjs --base http://127.0.0.1:5173 --model local-rules`（可加 `--alternate` 或 `--model deepseek-flash`）
  - 设置账号角色：`npm run account:set-role -- <username> <leader|member>`
  - 导出全量试用反馈（运维本机）：`npm run feedback:export -- [markdown|csv]`
  - 关联知识库原件（运维本机）：`npm run knowledge:attach-file -- <documentId> <本地文件路径>`
  - 归拢历史切片为权威人读手册（运维本机）：`npm run knowledge:build-canonical`
  - 同步导入权威手册与后台索引（运维本机）：`npm run knowledge:import-canonical -- <Markdown路径> [--topic <板块>] [--summary <摘要>]`
  - 生产启动与更新见[生产手册](RUNBOOK.md#生产-postgresql-17)。

## 2. 目录与核心文件分工
| 文件 | 职责 |
| --- | --- |
| `backend/src/server.ts` / `app.ts` / `static-hosting.ts` | 服务启动、环境变量读取（含 `WORKBENCH_HOST` / `WORKBENCH_STATIC_DIR`）、Fastify 路由、生产同源静态资源与 SPA 托管、`/api/health`、Cookie/CSRF 同源校验、SSE 流管理 |
| `backend/src/account-auth.ts` | 账号注册/登录/登出、scrypt 密码哈希、`leader`/`member` 角色解析（含 `WORKBENCH_DEFAULT_ROLE` 试用开关）、双维度防 DoS 限流 |
| `backend/src/contracts.ts` | 前后端共享的数据结构、错误码（`RequestError`）与 Agent 输入/输出契约 |
| `backend/src/postgres/` | 工作库连接与隔离、会话和任务、检索与证据、Wiki 审核、迁移、全量备份与增量恢复 |
| `backend/src/database.ts` / `workbench-store.ts` | 存储选择、SQLite 初始化、安全写事务（`writeTransaction`）、会话/消息/运行/附件配额/统一 `feedback` 表与平滑迁移、对话级联删除（保留反馈） |
| `backend/src/feedback-export.ts` / `export-feedback.ts` | 试用反馈 Markdown / CSV 格式化（含 CSV 公式注入防护）与本机运维全量导出 CLI |
| `backend/src/web-search.ts` | 统一 `WebSearchProvider` 抽象、URL 公网安全过滤、15 分钟 TTL+single-flight 内存缓存与 12s 超时包装、DeepSeek V4 Pro 原生 `web_search` 适配器（含 `tool_search>=1` 校验）及 `WORKBENCH_WEB_SEARCH_API_KEY` 独立解耦配置 |
| `backend/src/run-service.ts` | 任务调度、动态超时（纯内库 45s / 启用联网 60s）与中止、流式写库节流缓冲、SSE 事件推送、断线快照恢复与外部 `webSources` 复核 |
| `backend/src/knowledge.ts` / `team-knowledge.ts` | SQLite FTS5 全文检索、范围过滤、版本化引用与撤回；外挂只读团队快照内存缓存；生效文档 Markdown 导出读取 |
| `backend/src/knowledge-files.ts` / `attach-knowledge-file.ts` | 知识原件存储（`knowledge_files` BLOB 表、白名单/魔数/20 MiB 校验与隔离）及本机原件绑定 CLI（兼容权威文档 ID） |
| `backend/src/canonical-knowledge.ts` / `build-canonical-knowledge.ts` | 权威人读文档库（`canonical_documents`）与切片溯源指针（`knowledge_canonical_links`）、7 大业务板块归类、引用映射解析、归拢与防漂移同步导入 CLI |
| `backend/src/personal-knowledge.ts` / `leader-scripts.ts` | 个人 `.md`/`.txt` 导入与隔离检索；Leader 话术草稿提炼、编辑、个人/团队发布与撤回 |
| `backend/src/personal-memory.ts` | 个人记忆后台队列、原文引证校验、自动/手动提炼与来源失效挂起 |
| `backend/src/agent/` | 教务 Agent 核心：`index.ts`（总入口）、`file-request.ts`（确定性要文件匹配与下载卡片）、`context.ts`（意图/条件抽取）、`loop.ts`（最多 3 轮目录优先循环）、`retrieval.ts`/`evidence.ts`/`answer.ts`/`compose.ts`（固定业务确定性链路与润色）、`personal-memory.ts`、`memory-extraction.ts` |
| `frontend/src/AccountGate.tsx` / `App.tsx` | 登录门控与工作台主壳（三栏布局、对话/知识库/记忆页面切换、各类弹窗） |
| `frontend/src/useWorkbench.ts` / `workbenchApi.ts` | 会话状态机、SSE 订阅与断线恢复、删除对话清理、同源 API 请求封装 |
| `frontend/src/ExchangeView.tsx` / `useStreamingText.ts` | 办理卡片三段式展示（结论 / 可交付正文 / 底部资料说明）与局部 `requestAnimationFrame` 流式渲染 |
| `frontend/src/KnowledgeWorkspace.tsx` / `LeaderScriptDialog.tsx` / `MemoryWorkspace.tsx` / `TrialFeedbackWorkspace.tsx` | 知识库搜索上传、Leader 话术沉淀与团队撤回、个人长期记忆管理、试用反馈提交/列表/导出界面 |

## 3. 核心请求主链路
- **问答主链路**：
  `前端 App / useWorkbench（含默认开启的「联网」开关）` → `POST /api/conversations/:id/messages`（鉴权 + CSRF + `webSearch` 校验入库创建 Run） → `RunService.execute()`（纯内库 45s / 启用联网 60s 超时，拉取最近 12 条历史与主题相关个人记忆） → `createAcademicAgent()`（附件读取 → 六级优先级上下文抽取与自然追问主题/任务分离 → 固定业务确定性链路 **或** 最多 3 轮 `runKnowledgeLoop`，规划轮统一 `reasoningEffort: 'low'`、终结轮 `'medium'`，启用联网时解锁单轮最多 1 次 `search_web` 并代码级硬控教务话题「先查内部库再联网」及 12s 超时优雅降级，移除自由对话 `clarify` 卡片，支持 8 轮 / 8,000 字两阶段历史预算与 40 段 / 16,000 字长输出；DeepSeek Responses API 开启 `stream: true` 实时推送思考增量） → 内部引用与外部 `webSources` 分别二次核验 + 记忆归因校验 → 250ms 节流刷盘（含 `runs.thinking`，上限 8,000 字符）并推送 SSE (`trace` / `thinking` / `delta` / `final` / `failed`) → `ExchangeView` 展示中文加载进度与平滑打字机正文，不渲染思考文本、`ReferenceDrawer` 内部权威原文预览与独立「网络参考来源」外链分区
- **话术沉淀主链路**：
  `知识库粘贴 / 对话候选经验` → `POST /api/knowledge/scripts/extract`（模型/本地模板提炼私有草稿） → `PATCH /api/knowledge/scripts/drafts/:id` → `POST /api/knowledge/scripts/drafts/:id/publish`（`personal` 全员 / `team` 仅 `leader`） → 渲染标准 Markdown 写入 `knowledge_documents (category='leader_script')` + FTS5 索引
- **删除对话主链路**：
  `ConversationHistory 「···」→ 确认弹窗` → `DELETE /api/conversations/:id` → 校验账号归属 → `RunService.cancelConversation()` 中止活跃运行并关闭 SSE → 单事务按外键逆序清理 `run_references / runs / messages / attachments / conversations` + 清理未完成记忆任务（`feedback` 表记录独立保留）
- **试用反馈主链路**：
  `侧栏「试用反馈」/ 答复「反馈有误」` → `POST /api/feedback` 或 `POST /api/messages/:id/feedback` → 校验账号归属与可选关联 ID → 写入统一 `feedback` 表 → `GET /api/feedback` / `GET /api/feedback/export`（仅本人）或本机 `npm run feedback:export`（全量）
- **知识文件调取与下载主链路**：
  `对话索要文件` → `agent/file-request.ts`（确定性匹配可见权威文档与原件名，未命中返回 `insufficient` 不编造）→ `RunService` 复核可见性并填充 `Answer.files` / `Citation.canonical*` → `ExchangeView` / `ReferenceDrawer` / `KnowledgeWorkspace` → `GET /api/knowledge/:documentId/download`（优先返回 `knowledge_files` 原件，无原件或 `?format=markdown` 返回当前生效版 `.md`）
- **知识库人机解耦与权威引用主链路**：
  `后台 AI 检索命中切片` → `RunService.citationDownload()` 查 `knowledge_canonical_links` + `canonical_documents` 补齐 `Citation.canonical*` → `ExchangeView` 气泡展示权威手册标题/业务板块/章节 → 点击打开 `ReferenceDrawer` 调 `GET /api/knowledge/:id/preview`（附 `canonical` 全文章节与原件信息）→ 完整章节阅读、高亮定位与一键下载；知识库页 `member` 仅调 `GET /api/knowledge/documents?view=personal` 与 `scope=personal`，`leader` 另开放 `GET/PATCH /api/knowledge/canonical*` 分板块管理

## 4. 核心数据模型 / 字段契约
- **账号与会话**（`backend/src/account-auth.ts`）：`workbench_accounts(id, username, owner_id, role ['leader'|'member'])`、`workbench_account_sessions(digest, account_id, expires_at)`；所有私有数据以 `owner_id`（`sessions.id`）隔离。
- **结构化答复三段式与逐段契约**（`backend/src/contracts.ts`）：`Answer` 包含独立的 `conclusion`（首行结论）、`deliverable`（可复制正文，支持 `checklist` / `parent_message` 等）、可选 `segments?: AnswerSegment[]`（逐段记录 `audience`、`sourceKind`、持久化 `citations`、`webSourceIds` 与 `verified` 状态）和 `notices`（底部资料说明，**严禁混入正文或剪贴板**）。历史重开与经验提炼接口（`/api/knowledge/scripts/extract`，支持 `segmentId` 权威读段）均实时复核引用有效性，来源撤回后自动标 `verified: false` 并阻断一键外发复制与提炼。
- **知识文档与话术草稿**（`backend/src/knowledge.ts`、`leader-scripts.ts`）：`knowledge_documents` 含 `owner_session`（`NULL` 为团队共享）、`category`（`policy` | `leader_script`）、`version`、`active`、`withdrawn`；`leader_script_drafts` 保存未发布草稿，确认前不入索引。
- **核心输出护栏**（`backend/test/output-mode-guardrails.test.ts`）：`checklist`、`parent_message`、`trial_rule`、`needs_more_info`、`insufficient`、`needs_verification` 走确定性交付，仅普通有据 `method` 问答允许模型润色；**任何改动不得删减护栏断言**。

## 5. 排错入口速查
- **401/403/429 登录、角色或反代跨源报错**：查 [account-auth.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/account-auth.ts)、[app.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/app.ts)（确认 `WORKBENCH_TRUST_PROXY`、`WORKBENCH_LEADER_USERNAMES` 与 `WORKBENCH_DEFAULT_ROLE`）。
- **生产页面 404 / 静态资源加载异常 / SSE 卡顿**：查 [static-hosting.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/static-hosting.ts)、[server.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/server.ts)、[compose.production-pg.yml](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/compose.production-pg.yml) 及 Nginx `proxy_buffering off` 配置。
- **搜不到资料、引用空壳或团队快照异常**：查 [knowledge.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/knowledge.ts) 与 [team-knowledge.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/team-knowledge.ts)。
- **答复跑偏、模型 502/超时或工具循环异常**：查 [loop.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/agent/loop.ts)、[index.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/agent/index.ts)、[deepseek-model.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/deepseek-model.ts)。
- **流式断线、重试错位或删除后残留**：查 [run-service.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/run-service.ts)、[workbench-store.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/workbench-store.ts) 与 [useWorkbench.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/frontend/src/useWorkbench.ts)。
- **记忆未生效或提炼失败**：查 [personal-memory.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/personal-memory.ts)、[memory-extraction.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/agent/memory-extraction.ts) 与 [agent/personal-memory.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/agent/personal-memory.ts)。
- **试用反馈提交、隔离或导出异常**：查 [app.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/app.ts)、[workbench-store.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/workbench-store.ts)、[feedback-export.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/feedback-export.ts) 与 [TrialFeedbackWorkspace.tsx](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/frontend/src/TrialFeedbackWorkspace.tsx)。
- **协议/表格下载 401/403/404、原件校验或对话要文件未命中**：查 [knowledge-files.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/knowledge-files.ts)、[file-request.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/agent/file-request.ts)、[app.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/app.ts) 与 [ExchangeView.tsx](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/frontend/src/ExchangeView.tsx) / [KnowledgeWorkspace.tsx](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/frontend/src/KnowledgeWorkspace.tsx)。
- **气泡仍露出内部切片名、权威手册未归类或角色 Tab 异常**：查 [canonical-knowledge.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/canonical-knowledge.ts)、[run-service.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/run-service.ts)、[ReferenceDrawer.tsx](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/frontend/src/ReferenceDrawer.tsx) 与 [KnowledgeWorkspace.tsx](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/frontend/src/KnowledgeWorkspace.tsx)（确认目标库已运行 `npm run knowledge:build-canonical`）。
- **多轮追问失忆/误串题、长试卷 502 校验失败或历史被挤空**：查 [context.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/agent/context.ts)（六级回溯优先级与 `continuation`）、[dialogue.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/agent/dialogue.ts)（两阶段 8 轮 / 8,000 字历史预算与 40 段上限）、[loop.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/agent/loop.ts)（`reasoningEffort: 'low'`、`businessLookupRequired` 与 `loop:paragraphs_limit`）及 [workbench-store.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/workbench-store.ts)（`LIMIT 12`）。
- **联网开关置灰、外部参考未返回/降级、库外误拦或红线放漏**：查 [web-search.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/web-search.ts)（`loadWorkbenchWebSearch`、`WORKBENCH_WEB_SEARCH_API_KEY`、12s 超时与 15 分钟缓存）、[loop.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/agent/loop.ts)（`general_knowledge` / `general_parent_message` 分层、`generalDraftSchema` / `generalWebDraftSchema`、`generalReviewInstructions` 负向红线核验）、[index.ts](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/backend/src/agent/index.ts)（先内后外硬控、联网降级与声明隔离）及 [ExchangeView.tsx](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/frontend/src/ExchangeView.tsx) / [AnswerPresentation.tsx](file:///c:/Users/yiwu/Desktop/leader智能体/Leader-mind-Agent/frontend/src/AnswerPresentation.tsx)（`仅网络参考 / 通用参考 / 沟通参考` 标签与独立外链/免责区）。

## W2 场景维护

资料事件与巡检进入 SQLite 单并发队列，直接依赖和同范围语义候选分别判定，保留人工修改，差异由原审核员核对。沿用 W1 问答回退。

- 同一 KnowledgeStore 实例通过 onChange 异步通知，其他导入进程写入 knowledge_change_events。维护关闭时仍记录共享制度导入与撤回事件，不执行后台模型任务。启动恢复中断任务，默认每 2 秒读取新增事件，每 60 秒巡检，自动消费每批最多 10 条事件。
- wiki-maintenance.ts 按 wiki_sources 和当前发布版本反查，wiki_maintenance_doc_state 与 wiki_maintenance_meta 保留快照、进度，wiki_maintenance_tasks 记录去重任务。每份新增资料自动分析至多 20 个同范围候选页，超出部分提示人工核实。已有问答运行时暂缓新批次。单进程串行，模型等待上限 30 秒，临时错误最多尝试两次。
- wiki-maintenance-validation.ts 校验模型输出，wiki-maintenance-body.ts 保留可沿用的人工条目与待核实备注。写入和批准时沿用 W1 原文校验。WikiMaintenancePanel.tsx 和 WikiReview.tsx 展示任务及变更。
- 手动巡检只处理首批事件和有限的补漏工作，余下工作异步继续。补漏仍需比对文档状态，尚未完成大规模负载验证。

W2 关联判断只报告冲突且未选中新增条目时，单独验证新旧来源编号与返回时的有效性。在人工提醒中允许将可映射的页面编号 S 转回已有来源 U。提醒保留未核验标识与原文定位，不生成草稿。草稿校验仍只接受约定的候选和来源编号。

## W3 知识组织与被动缺口

- app.ts 组合 WikiCatalogService 和 WikiGapStore，wiki-routes.ts 校验审核员身份。WikiReview 按服务端返回的 organizationEnabled 展示 WikiCatalogPanel 和 WikiGapPanel。
- wiki-catalog-service.ts 消费独立的资料变更进度，与 W2 通过 wiki-bg-slot.ts 串行使用后台模型。已有聊天优先。增量任务每批最多 10 份变更，每组最多 6 段，单轮最多 10 次调用，含重试。每次默认超时 30 秒，临时错误最多重试一次。
- wiki-catalog-store.ts 管理节点、成员、建议和独立关系表。审核按版本提交，建稿调用 WikiStore 的事务内方法。目录关系不写入问答使用的 wiki_links。
- workbench-store.ts 在问答完成和删除时联动 wiki-gaps.ts。按受控类别统计，删除关联贡献后重算。此路径无需调用模型。
