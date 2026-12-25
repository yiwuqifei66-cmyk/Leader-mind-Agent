# 项目概览（OVERVIEW）

本机和线上已于 2026-12-18 分别切换至 PostgreSQL 17，数据独立。[本机工作台](http://127.0.0.1:3001/)见[本机验收记录](POSTGRESQL_ACCEPTANCE.md)，[生产环境](RUNBOOK.md#生产-postgresql-17)使用独立生产卷。新工作区仍可使用 SQLite。

教务 Wiki 的[已发布范围](w3-review/content-review.md)和[精简确认单](w3-review/questions-for-confirmation.md)按条款区分已核事实与未决问题。

本机教务 Wiki 采用[自动审核方案 B](w3-review/auto-review.md)。已审核、已脱敏且有适用范围的共享制度可自动整理、复核和发布，异常交审核员。老师的正式答复引用现行原文。

## 按任务查找文档

| 任务 | 入口 |
| --- | --- |
| 了解项目与分工 | [需求](REQUIREMENTS.md) · [当前范围](SCOPE.md) · [分工](TEAM.md) · [已定事项](DECISIONS.md) |
| 接手开发 | [进度](PROGRESS.md) · [开发规则](../AGENTS.md) · [工作流](WORKFLOW.md) · [架构地图](ARCHITECTURE.md) |
| 联调与验收 | [后端接口](BACKEND_API.md) · [个人工作台](PERSONAL_WORKBENCH_API.md) · [业务验收](BUSINESS_ACCEPTANCE.md) |
| 核对教务资料 | [教务需求](ACADEMIC_AFFAIRS_REQUIREMENTS.md) · [知识缺口](KNOWLEDGE_GAPS.md) · [审核清单](w3-review/README.md) |
| 启动与运维 | [运行手册](RUNBOOK.md) · [服务器运维](ops/CLOUD_SERVER_MANUAL.md) · [数据导出与备份](ops/CLOUD_DATA_ACCESS.md) · [老师试用](ops/TRIAL_ACCESS.md) |
| 回查历史 | [历史交接与演练](archive/) · [数据库迁移设计](POSTGRESQL_MIGRATION.md) |

## 1. 一句话定位
- **解决谁的什么核心问题**：面向公司教务/业务分区负责人的 AI 决策与带教工作台，将团队制度资料、个人知识、Leader 实战话术与长期记忆统一带入对话，输出**带可回查版本化原文引用**的结论、办理清单、家长沟通草稿与带教建议。

## 2. 核心功能模块
- [x] **[制度依据检查](w3-review/answer-safety.md)** 在发送答复前检查退费、督导、投诉和调班等高风险说法。依据不足时给出核实步骤。
- [x] **[教务知识页](LLM_WIKI.md)**（默认关闭）将现行共享资料整理成场景、策略、流程和制度页，首期用于家长价格异议沟通。审核员可[对照原文、处理修订与回退](LLM_WIKI.md#W2-场景页维护)。启用组织功能后，还可[按目录查看编目建议和知识缺口](LLM_WIKI.md#W3-本地操作)。
- [x] **账号与角色权限**：独立账号登录与自助注册，区分 `leader`（负责人）与 `member`（普通成员）；聊天、个人资料、长期记忆与附件均按账号严格隔离；支持 `WORKBENCH_LEADER_USERNAMES` 与 `npm run account:set-role` 管理角色。
- [x] **教务对话工作台**：多轮对话、SSE 实时进度与流式输出、断线重连恢复、任意历史失败消息原位重试、纠错反馈、临时对话模式、侧栏「···」菜单删除对话（含活跃任务中止与级联清理）。
- [x] **版本化知识库与原文引用**：PostgreSQL 与 SQLite 共用中文分词，分别建立全文索引、适用范围（校区/试听形式）过滤、版本化原文预览与撤回；同时支持个人 `.md`/`.txt` 上传与可选只读挂载的团队知识快照。
- [x] **Leader 话术沉淀闭环**：支持从知识库页粘贴原话或从对话「候选经验」一键带入，经 AI/本地模板提炼为私有草稿，确认后可存入个人知识库，或由 `leader` 发布/撤回到团队知识库（检索与引用统一标示「Leader 经验话术」，正式制度条款优先）。
- [x] **个人长期记忆**：支持从对话或粘贴文本自动/手动提炼个人偏好与背景事实，确认后注入问答与 Knowledge Loop；来源消息失效时自动转「待复核」。
- [x] **附件与多模型接入**：支持 PNG/JPEG/WebP 截图与文本附件（含单用户容量与单对话数量配额保护）；支持 `local-rules` 离线规则与可选 DeepSeek（Flash / V4 Pro）及自定义 OpenAI 兼容模型，按步骤分级控制推理深度。
- [x] **试用反馈 / 问题收集**：侧栏固定「试用反馈」入口，与答复下「反馈有误」共用统一 `feedback` 表且独立于对话生命周期（删对话不删反馈）；网页端严格按账号隔离（全员仅见与导出本人意见，支持 Markdown/CSV），全量汇总通过本机 `npm run feedback:export` 导出。
- [x] **知识文件调取与导出**：支持为知识文档关联 PDF/DOCX/XLSX/MD/TXT 原件（存工作库 `knowledge_files` 表，上限 20 MiB，含魔数/编码校验），所有生效资料亦支持导出 Markdown；提供本机 `npm run knowledge:attach-file` 预置命令、知识库页按角色上传/下载（团队原件限 `leader`、个人原件仅本人可见），以及对话内确定性「要文件」路由返回可下载文件卡片（查无此件明确告知，绝不编造）。
- [x] **知识库人机双层解耦与权威引用**：将面向人阅读管理的「权威人读文档库」（`canonical_documents`，按 7 大教务业务板块分类）与后台 AI 检索切片（`knowledge_documents` / FTS5）通过强溯源表（`knowledge_canonical_links`）解耦；对话气泡引用与右侧原文抽屉自动映射为给人看的权威手册章节与原件下载（隐藏 `K01` 等内部碎片名）；知识库页普通成员仅见「我的资料」，`leader` 额外拥有分板块的「团队资料管理」Tab。
- [x] **受控联网搜索、库外分层放行与逐段隔离交付**：基于统一 `WebSearchProvider` 抽象（支持独立 `WORKBENCH_WEB_SEARCH_API_KEY` 解耦、15 分钟内存缓存、12 秒超时优雅降级与前置门禁 `canSearchWeb`），通过大模型语义意图（`general_knowledge` / `general_parent_message`）将「本机构专属红线」与「公开通用专业知识/通用沟通参考」分轨处理：强匹配内部已审核手册时优先走内部且零外搜；混合提问仅脱敏外搜独立公开子问题并按 `AnswerSegment` 逐段绑定来源与外链（过滤无关网页），历史重开及经验提炼实时复核引用有效性；前端按段展示来源标签与统一区分受众的复制按钮/提示，支持按账号会话保留草稿与附件切换确认；配套校准版离线评分器 `scripts/eval-kb-attribution-scorer.mjs` 与 4 组归因脚本 `scripts/eval-kb-attribution.mjs`。
- [x] **生产同源部署**。应用同源托管前端与 API，使用独立 PostgreSQL 17。参见[生产部署与恢复](RUNBOOK.md#生产-postgresql-17)和[老师试用说明](ops/TRIAL_ACCESS.md)。
- [ ] **正式业务验收与制度口径定稿（进行中）**：待业务方确认 62 份待核样例的现行正式制度口径（缺口见 [KNOWLEDGE_GAPS.md](KNOWLEDGE_GAPS.md)）。
- [ ] **空壳片段过滤与预览同节上下文（待排期）**：提升引用片段正文完整度。
- [ ] **组织经验审核流与决定跟进（FE-02 / FE-03，规划中）**：共享接口对齐后推进。

## 3. 明确不做什么（边界）
- **不假装查询实时业务系统**：未接入真实业务库前，问具体学员报名、预约、到账、退款进度时只给核实方向与记录字段，不编造当前状态。
- **不把待核样例升级为正式制度**：所有待核样例保留待核标记，Leader 经验话术不覆盖正式条款。
- **不自动对外发送或写回业务系统**：不自动发微信/邮件、不修改正式资料发布状态、不自动 `git push`。
- **不跨仓库开发**：正式代码与提交仅限 `Leader-mind-Agent/`，不修改旁路 monorepo 或旁路只读快照源码。
