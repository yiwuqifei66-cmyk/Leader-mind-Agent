# 工作台后端 API 与 Agent 联调契约

统一工作台的只读工具入口见 [知识服务接入说明](KNOWLEDGE_HTTP.md)。与浏览器账号会话隔离，未配置时不注册。

本文约定浏览器、工作台后端与 Agent 的交接方式。默认从本地工作台验证。安装、启动与配置见[本地运行手册](RUNBOOK.md)，模块维护边界见[两人开发分工](TEAM.md)。

个人资料上传与搜索、长期记忆提炼、记忆设置和临时对话见[个人知识库与记忆联调](PERSONAL_WORKBENCH_API.md)。

## Wiki 场景草稿

仅开启 Wiki 后注册以下两个接口。沿用工作台登录与指定审核员校验，普通 Leader 无权操作。

- `GET /api/wiki/scenario-sources?q=关键词&page=1&pageSize=20` 分页查找可选的本地共享制度片段。每页最多 50 段，关键词最多 200 字。返回 `{ items, total, page, pageSize, hasMore }`。每项含标题、章节、原文、范围、状态与版本定位。
- `POST /api/wiki/scenarios` 接收 `{ topic, sampleQuestions, sources }`。主题最多 120 字，典型问法最多 12 条、每条最多 100 字。选择 1 至 6 个片段，每项用 documentId、version、passageId 定位。服务端重读现行原文，模型通过本次临时编号关联摘句。返回 `{ id, revision, baseVersion, page }`，人工审核前不会生效。

同一规范化主题和同一组来源的重试返回当前待审稿，保留人工修改。已处理的组合返回 409。修改典型问法不会新建同一组合的草稿。关闭开关时两个端点均未注册。无审核资格返回 403，来源过期返回 409，模型输入过长返回 413，模型不可用返回 503，生成失败返回 502。发布仍要求草稿当前修订号。

沿用原有草稿编辑、审核、驳回和页面撤回接口。新场景的分项出处与来源顺序必须一致。普通问答继续使用原有消息和引用格式。

## 服务边界

- 浏览器访问工作台后端，提交问题或读取业务记录。开发时使用同源 `/api` 请求，经 Vite 代理转发到 `http://127.0.0.1:3001/`。
- 工作台后端保存对话、用户反馈和人工导入的教务资料，提供浏览器 API 和供 Agent 使用的内部接口。
- 首版 Agent 在后端进程中组织上下文、检索资料并生成输出。默认使用确定性答复，可在启动时显式配置模型服务。

## 浏览器接口

普通请求与响应使用 JSON。附件传输使用原始字节，流式回复使用 `text/event-stream`。浏览器使用独立账号登录，服务端设置 HttpOnly `leader_account_session` Cookie。工作台请求携带 `X-Workbench-Account` 时，服务端也验证当前登录账号与该值一致。未登录或账号已切换时返回 `401 AUTH_REQUIRED`，已登录但记录无权访问时返回 `404`。

| 方法与路径 | 请求及响应 |
| --- | --- |
| `GET /api/auth/me` | 返回 `{authenticationRequired,user,legacyAvailable,registration?}`，受限注册返回 `invite` 或 `closed`，其中 `user` 为 `{id,username,role}` 或 `null`。 |
| `POST /api/auth/register` | 传 `{username,password,claimLegacy?,invitation?}`，生产邀请模式校验绑定账号的单次邀请码，成功返回 `201` 和当前账号状态。仅在明确选择且浏览器仍持有效匿名 Cookie 时关联旧资料。 |
| `POST /api/auth/login` | 传 `{username,password}`，成功后返回当前账号状态并签发新会话。 |
| `POST /api/auth/password` | 登录状态传 `{currentPassword,newPassword}`，重新认证，改密并撤销全部会话。 |
| `POST /api/auth/logout-all` | 撤销本账号所有会话并清除 Cookie。改密和全端退出两个接口成功均返回 `{ok:true}`。 |
| `POST /api/auth/logout` | 撤销当前登录会话并清除 Cookie，返回退出后的账号状态。 |
| `POST /api/workbench/session` | 验证当前登录会话，返回 `{"ok":true}`。 |
| `GET /api/workbench/models` | 返回 `{models:[{id,label,supportsImage?}],defaultModelId,webSearchAvailable?}`。只列可用模型与联网能力标记，不含地址或密钥。 |
| `GET /api/conversations` | 返回 `conversations` 数组，每项包含 `id`、`title` 和 `updatedAt`。仅列出已有消息的对话。 |
| `POST /api/conversations` | 传 `{"id":"<客户端生成的 UUID>"}`，返回对话详情，初始 `exchanges` 为空数组。 |
| `GET /api/conversations/:id` | 返回对话详情。每个 `exchanges` 元素包含用户消息 `id`、`question`、可选的 `attachment` 和该消息最近一次的 `run`。 |
| `DELETE /api/conversations/:id` | 删除当前账号的对话，返回 `200 {"deleted":true,"id":"<对话 UUID>"}`。对话不存在或属于其他账号时返回 `404 NOT_FOUND`。沿用工作台鉴权及同源校验。 |
| `POST /api/conversations/:id/messages` | 传 `requestId`（UUID）、`question` 和可选的 `modelId`、`attachmentId`、`webSearch`（布尔，省略按 `false`，非布尔报 `400`）。有附件时可省略 `question`。成功返回 `202` 与 `messageId`、`runId`。重发时复用原发送编号、模型、附件与联网标记（不一致报 `409`）。 |
| `GET /api/runs/:id` | 返回当前 `Run` 快照。 |
| `GET /api/runs/:id/events` | 打开该次运行的 SSE，事件见下文。 |
| `POST /api/runs/:id/retry` | 重试对话中任意一条提问的最新失败运行。同一对话空闲时可受理。成功返回 `202`、原 `messageId` 与新 `runId`。同一运行上的重复重试返回已有结果。 |
| `GET /api/knowledge/:id/preview?version=…&passageId=…` | 返回该片段的 `documentId`、`version`、`passageId`、`title`、`section`、`status`、`category`、`source`、`text`。路径中的 `id` 是资料 ID。 |
| `POST /api/messages/:id/feedback` | 路径中的 `id` 使用 `run.answer.id`。传 `{"reason":"…"}`，返回 `{"feedbackId":"…"}`。再次提交同一回答的反馈会更新内容。 |
| `GET /api/feedback` | 返回本人反馈 `{ items }`，按创建时间倒序。 |
| `POST /api/feedback` | 提交试用反馈，成功返回 `201` 和 `{ item }`。 |
| `GET /api/feedback/export` | 下载本人反馈，`format=markdown`（默认）或 `format=csv`。 |

生产账号接口仅接受经确认的 HTTPS，请求失败时不返回凭据。新设密码按 15–128 个 Unicode 码点校验。已有短密码仍能登录。改密和全端退出使用 X-Workbench-Account 防止多标签页串号。停用后登录、审核和资料写入均不可用。具体受理与审核见[整改台账](REMEDIATION_20261219.md)。

注册与登录成功时返回同样的账号状态。角色为 `member` 或 `leader`。自助注册固定创建 `member`，角色以服务端账号记录为准。生产 PostgreSQL 连接工厂固定默认成员并使用数据库角色。仅在显式启用试用名单的入口，`WORKBENCH_LEADER_USERNAMES` 中逗号分隔的小写用户名会绑定到已注册的账号，绑定账号登录和鉴权时的有效角色为 `leader`。请先注册并确认账号归属，再配置名单并重启。名单包含未注册账号时启动会报错，防止名单预先为可自助注册的用户名授予权限。名单不写入账号记录，移除名单项并重启后恢复数据库中设置的角色。

也可以对服务使用的同一 `WORKBENCH_DB_PATH` 执行 `npm run account:set-role -- <username> <leader|member>` 修改已注册账号的持久角色。仍在名单中的账号继续使用名单角色。

登录每分钟按来源 IP（12 次）和规范化用户名（8 次）计数，命中上限返回 `429 AUTH_RATE_LIMITED`。成功登录后清除该用户名计数。只有后端经可信反向代理访问、代理会覆盖客户端转发头时，才设置 `WORKBENCH_TRUST_PROXY=true` 启用 Fastify 的转发地址与协议识别。

知识库和对话引用的 `category` 为 `policy` 或 `leader_script`。检索优先返回正式资料，经确认的 Leader 话术用于沟通参考。草稿、已撤回话术和其他账号的个人话术不会出现在可见检索结果中。团队话术的权限、草稿状态和接口见 [个人知识库与记忆联调](PERSONAL_WORKBENCH_API.md#leader-话术)。

以下为提交消息示例。

```json
{
  "requestId": "ee814774-eef9-4664-bd37-e8d88598d730",
  "question": "预约试听前需要核对什么？"
}
```

```json
{
  "messageId": "422e521b-1825-4c24-9692-431405bd5155",
  "runId": "4953583d-4d57-4b2b-8ed6-97585a325c7f"
}
```

HTTP 错误返回 `{"error":{"code":"…","message":"…"}}`，分别提供可供程序识别的错误代码和可展示的说明。

- `NOT_FOUND`（404）用于不存在或当前会话无权访问的记录。
- `INVALID_INPUT`（400）用于无效的参数。提问上限为 6000 个 UTF-16 编码单元，反馈上限为 2000 个。
- `REQUEST_CONFLICT`（409）表示同一个 `requestId` 提交了不同问题或附件，或显式要求不同模型。
- `MODEL_UNAVAILABLE`（409）表示选择的模型或原消息所用的模型当前不可用。
- `RUN_ACTIVE`（409）表示该对话已有生成中的回复。
- `NOT_RETRYABLE`（409）表示该运行当前不能重试。

## 试用反馈

三个 `/api/feedback` 接口都使用当前登录账号的会话归属。在匿名测试模式下使用当前本机会话。缺少有效登录或会话时返回 `401`。所有账号角色都只能查看和导出本人反馈。

提交正文示例 `{"content":"请补充适用校区。","category":"missing_knowledge"}`。`content` 去掉首尾空白后须为 1–2000 字符。`category` 可选，默认为 `other`。可选分类有 `wrong_answer`（答错了）、`missing_knowledge`（缺资料）、`bad_copy`（文案不好用）、`want_file`（想要文件）和 `other`（其他）。

可附带 UUID 格式的 `conversationId`、`messageId`、`answerId`。所有关联都须属于当前会话，且同时传入时须相互匹配。非法参数返回 `400`，不存在、无权访问或相互不匹配的关联返回 `404`。同一会话对同一答复已有反馈时，新建接口返回 `409`。答复卡片纠错接口可更新已有记录。

反馈条目包含 `id`、`content`、`category`、`authorUsername`、`createdAt`、`updatedAt`，以及可选的 `authorAccountId` 和关联 ID。答复卡片纠错和试用反馈共用 SQLite 的 `feedback` 表，按 `session_id` 查找本人记录，同一会话的每个答复最多对应一条反馈。旧纠错记录升级时通过运行与对话补齐归属，使用原更新时间作为创建时间。对话、消息和答复 ID 作为关联信息保存在反馈中，删除来源对话后仍可查看和导出该反馈。

导出格式为 `markdown` 或 `csv`，非法格式返回 `400`。响应分别使用 `text/markdown; charset=utf-8` 或 `text/csv; charset=utf-8`，以附件 `trial-feedback.md` 或 `trial-feedback.csv` 下载。CSV 包含 UTF-8 BOM 和公式注入防护。

运维可在使用同一 `WORKBENCH_DB_PATH` 的本机执行 `npm run feedback:export -- [markdown|csv]`，默认导出 Markdown。重定向到文件时可用 `npm run --silent feedback:export -- csv`，使 stdout 只包含导出正文。全量汇总仅通过本机 CLI 提供。

## 运行结果与 SSE

`Run` 包含 `id`、`conversationId`、`messageId`、`status`、`sequence` 和 `text`。`status` 取 `running`、`completed` 或 `failed`。完成时提供 `answer`，其 `kind` 可以是 `answered`、`needs_more_info`、`insufficient`、`needs_verification`、`attachment_read` 或 `conversation`，分别对应有依据的业务答复、需要补问、现有资料不足、需要核实业务实际状态、附件阅读和普通对话。失败时提供 `error`，结构为 `{code,message}`。

连接开始先发送 `snapshot`，携带完整的 `Run`，包括重连前累积的文本和序号。运行中发送 `delta`，其 `text` 是该段新文本。终态通过 `final` 或 `failed` 发送完整 `Run` 后关闭连接。首条 `snapshot` 已是终态时，可直接按其结果完成界面显示。断线后可重连或通过 `GET /api/runs/:id` 读取最新快照。

运行中还可发送 `thinking` 事件，载荷为 `{ sequence, text }`，使用独立序号。非空思考随 `Run.thinking` 返回，运行中的快照同时带上 `thinkingSequence`。累计最多 8,000 字符，与正文共用 250 ms 的写入缓冲。正文、引用、可复制交付与记忆提炼继续使用正式答复。

```text
event: snapshot
data: {"id":"4953583d-4d57-4b2b-8ed6-97585a325c7f","conversationId":"473c2726-d5fa-410a-b459-92a8fb271eb5","messageId":"422e521b-1825-4c24-9692-431405bd5155","status":"running","sequence":0,"text":""}

event: delta
data: {"sequence":1,"text":"先确认学员的学习目标。"}

event: final
data: {"id":"4953583d-4d57-4b2b-8ed6-97585a325c7f","conversationId":"473c2726-d5fa-410a-b459-92a8fb271eb5","messageId":"422e521b-1825-4c24-9692-431405bd5155","status":"completed","sequence":2,"text":"先确认学员的学习目标。","answer":{"id":"027a5244-4a13-48d6-a378-1f38e04e028a","kind":"answered","title":"试听预约准备","steps":["核对学习目标和拟预约时段。"],"citations":[{"documentId":"consultation-review","version":"1","passageId":"p1","title":"教务板块业务全景与产品需求报告","section":"2.2 分环节扫描 · 咨询审核","status":"sample"}]}}
```

`answer` 的 `followUp` 可省略，`citations` 无引用时为空数组。预览资料时使用引用返回的版本和片段编号，会话须已收到该引用。手工测试本地演示失败和重试时，发送 `模拟故障`。

业务答复继续保留 `title` 和 `steps`，可附带以下字段。历史记录可省略这些字段。工作台继续读取旧字段，复制时沿用旧版文本格式。历史答复中可识别的资料说明仍在卡片底部展示。

| 字段 | 含义 |
| --- | --- |
| `conclusion` | 显示在卡片首行的结论。省略时使用 `title`。 |
| `deliverable` | `{kind,text}`。`kind` 为 `checklist`（可填写核对表）、`parent_message`（可发给家长的正文）或 `steps`（办理步骤）。`text` 为完整可复制正文，保留原有换行，无需添加标题、编号或资料说明。 |
| `notices` | 资料说明的字符串数组，例如待核演示样例、个人资料说明或外部网络参考边界声明。置于卡片底部，与原文入口相邻，绝不进入可复制正文。 |
| `webSources` | 可选，外部网络参考来源数组（最多 5 条），每项含 `{id,title,url,siteName?,snippet?}`（仅允许合法公网 `http/https` URL）。与内部 `citations` 严格分离，随 `Answer` 持久化，刷新后保留。 |

例如，预约前核对的 `deliverable` 可以是 `{"kind":"checklist","text":"校区：\n形式：线上 / 线下\n可用时段："}`，字段随本轮原文依据变化。可发送的家长正文使用「复制给家长」。资料说明独立展示，行动草稿和正文复制均跳过这些说明。

重试沿用原消息的问题、模型和附件。历史只读取原提问之前的消息，引用按重试运行重新检索和核验。对话中的消息顺序保持原提问顺序，SSE 在同一 `messageId` 上报告本次运行。

普通对话新增 `kind: "conversation"`。`steps` 承载按顺序显示的自然段，`citations` 为空。可选的 `conversationMode` 取 `social`、`general` 或 `draft`。只有 `social` 可跨过该轮继续同话题的业务补问。此类答复沿用原 SSE 事件、运行状态和历史格式，正文增量直接传段落。

```json
{"id":"027a5244-4a13-48d6-a378-1f38e04e028a","kind":"conversation","conversationMode":"social","title":"对话答复","steps":["你好！有什么想一起处理的？"],"citations":[]}
```

业务补问仍返回 `needs_more_info`。例如问「家长想约线上试听，能直接排吗？我怎么回？」时，`steps` 依次提供可发送草稿和已核验准备项，`followUp` 只问校区，`clarifications` 可带 `{"id":"campus","label":"填写校区","fill":"校区："}`，现有引用字段定位准备项原文。用户条件已齐全但缺适用制度时返回 `insufficient`。查询某位学员或某笔款项的实际状态用 `needs_verification`。旧记录无 `conversationMode` 时按原类型显示。

如果后端重启时仍有运行未完成，查询该 run 会得到 `failed` 和 `INTERRUPTED` 错误。这个结果也可以出现在终态 `snapshot` 中。

## Agent 适配器与资料搜索

适配器签名为 `generate(input, onDelta, signal, onPhase?, onThinking?): Promise<AgentResult>`。`input` 包含 `runId`、`question` 与当前对话中最多十二条之前的 `history`，每条包含 `question` 及可选 `answer`，按提问顺序排列。同进程调用还能提供当前附件和相关历史附件。`onDelta` 接收要显示的文本片段，`signal` 用于响应取消，`onPhase` 接收可公开的运行步骤，`onThinking` 接收模型思考增量与知识工具提示。

教务方法类问题先按问题和相关上下文检索。首轮未找到合适的资料时，Agent 改写检索词补查一次，并合并找到的片段。遇到具体学员或业务申请的实际状态，Agent 给出核实指引。资料或条件不足时，Agent 标明缺口或发起补问。

适配器可返回与浏览器契约相同的 `conclusion`、`deliverable` 和 `notices`。适配器完成后返回 `kind`、`title`、`steps`、可选 `followUp` 和 `referenceIds`。引用编号由工作台在检索时签发，归属于当前运行。工作台核对引用是否可用，再生成浏览器预览所需的版本和片段信息。`answered` 需要至少一条可核验的引用。

```json
{
  "kind": "answered",
  "title": "试听预约准备",
  "steps": ["核对学习目标和拟预约时段。"],
  "followUp": "需要补充所在校区和试听形式。",
  "referenceIds": ["<本次搜索返回的 referenceId>"]
}
```

单独部署的 Agent 可通过 `POST /internal/knowledge/search` 读取资料，请求头为 `Authorization: Bearer <WORKBENCH_AGENT_TOKEN>`。只有当前有效且正在运行的 `runId` 可用于搜索。服务端没有配置令牌时，内部 HTTP 接口不可用。同进程 Agent 直接调用同一搜索服务。

```json
{
  "runId": "4953583d-4d57-4b2b-8ed6-97585a325c7f",
  "query": "试听前 核对"
}
```

```json
{
  "matches": [
    {
      "referenceId": "<当前运行的引用编号>",
      "documentId": "consultation-review",
      "version": "1",
      "passageId": "p1",
      "title": "教务板块业务全景与产品需求报告",
      "section": "2.2 分环节扫描 · 咨询审核",
      "status": "sample",
      "source": "教务板块业务全景与产品需求报告的脱敏改写示例",
      "text": "预约试听前核对学习目标和拟预约时段。"
    }
  ]
}
```

### 里程碑 A 检索契约

同进程搜索和 `POST /internal/knowledge/search` 使用同一套候选字段。内部 HTTP 请求在 `runId`、`query` 之外可附带 `conditions`。同进程调用由 Agent 把当前话题中已确认的条件传给搜索服务，两轮检索都传。旧调用可以省略 `conditions`，任何一个未知条件也可以省略。

```json
{
  "runId": "4953583d-4d57-4b2b-8ed6-97585a325c7f",
  "query": "试听安排 审批",
  "conditions": { "campus": "武汉校区", "format": "online" }
}
```

候选片段在现有字段上增加 `scope`。存储、返回和消费采用以下取值。旧版本缺少标注时视为对应维度 `unknown`，消费端允许字段缺省。

| 字段 | 取值及含义 |
| --- | --- |
| `scope.campus` | `{ "kind": "all" }` 表示所有校区。 `{ "kind": "specific", "names": ["武汉校区"] }` 表示明确列出的校区，列表不能为空。 `{ "kind": "unknown" }` 表示尚未确认。 |
| `scope.format` | `online`、`offline`、`any`、`unknown` 分别表示线上、线下、明确不限和尚未确认。请求条件中的 `format` 只接受 `online` 或 `offline`。 |

校区与条件按规范名称精确匹配，首轮联调统一使用「武汉校区」。检索只使用启用且未撤回的版本，在截取前 6 个候选前排除与已知条件明确冲突的片段。通用及范围未知的候选仍可供 Agent 核对准备事项。正式办理结论须由 `reviewed`、范围明确适用且原文足以支持结论的条款提供依据。

导入时可在资料头增加单行 JSON，例如 `scope: {"campus":{"kind":"specific","names":["武汉校区"]},"format":"online"}`。范围按资料版本保留，同一版本的切分片段继承资料范围。

原文预览使用已发布引用的 `documentId`、`version`、`passageId`，并按当前会话校验访问。未撤回的旧版仍可从历史打开。撤回后预览返回 `404`，资料栏应显示本次请求的状态，等待本次成功后才展示摘录。浏览器继续使用现有回答、SSE 和引用结构。

共用验收在隔离的 SQLite 库导入两条脱敏测试规则，线上条款写「可以直接安排试听」，线下条款写「审批通过后方可安排试听」，均标为 `reviewed` 且适用「武汉校区」。两条规则仅作为联调夹具。

| 操作 | 预期结果 |
| --- | --- |
| 问「武汉校区线上试听能直接排吗」，再回复「改线下」 | 回答从可以直接安排切换为先审批，引用和原文随之切换。 |
| 仅保留通用清单、范围未知、样例或其他范围条款 | 可给有依据的准备项，办理依据不足时提示核实。 |
| 加入超过 6 条明确不适用的高相关结果 | 正确条款仍能进入候选集。 |
| 导入两条结论冲突且都适用的条款 | 说明冲突并提供两条出处，办理结论待核实。 |
| 撤回当前冲突条款后，在新一轮复问 | 检索不再返回撤回条款，结论仅根据仍有效的条款生成，撤回版原文继续返回 `404`。 |
| 发布新版，再撤回被历史引用的旧版 | 新回答引用启用版。历史在撤回前能打开原版本，撤回后不能加载旧摘录，关闭资料栏可以回到原对话。 |
| 另一个匿名会话猜到本轮的引用地址 | 原文预览返回 `404`。规则适用范围与调用方对这条引用的访问权限分别验证。 |
| 更正试听形式后另问退费材料，再问学员实际约上没有 | 新主题不沿用之前的试听条件或引用。实际状态进入预约记录核实，答复不引用制度来断定实际状态。 |

可用 `node --import tsx --test --test-name-pattern="scoped SQLite rules" backend/test/attachments-workbench.test.ts` 复测合成试听规则的导入、SQLite 检索、实际答复与引用预览。

## 模型选择与可选模型适配

本地规则的 ID 为 `local-rules`。DeepSeek 启用时提供 `deepseek-flash`（默认）和 `deepseek-v4-pro`。其他已配置模型的 ID 由后端返回。省略 `modelId` 的新消息使用服务端默认项。后端在受理时锁定所选模型，重发返回原提交，失败重试沿用原消息的模型。历史及 SSE 的 `Run` 可附带 `modelId`，旧消息可缺省。该字段表示发送时所选选项，规则分支仍在本地处理。

同进程 Agent 通过 `ModelClient.generate({ instructions, input, schema }, signal)` 接入可选模型。DeepSeek 使用官方非流式 Responses API 的 `text.format: json_schema`。其他兼容模型继续使用非流式 Chat Completions 和严格 `response_format: json_schema`。发送内容是问题、必要上下文及已筛选的可引用原文。模型返回 JSON 字符串，格式为 `{"steps":[{"referenceId":"<本次候选引用编号>","quote":"<候选中的一段完整原文>"}]}`。没有适用原文时返回 `{"steps":[]}`。

Agent 核对每个编号和完整原文后才发送文本，并汇总实际使用的编号。状态、标题、补问和核实指引由本地代码生成，试听审批结论由本地代码依据已审核、适用的明确条款判定。浏览器仍接收现有 `AgentResult` 对应的 SSE。结构无效或引文无法核验时，该运行以失败结束。开启方式与所需凭据见[可选模型接入](RUNBOOK.md#可选模型接入)。

针对上一条相关业务答复的预约核对表格式调整沿用原话题，在本地按当前可用原文重新排版。自由写作的格式校验失败时，错误归属于当前运行，之前已完成的答复仍可查看和复制。普通问题和自由写作走独立的模型请求，返回 `{"paragraphs":["第一段","第二段"]}`。输入是当前问题。明确要求修改上一段一般答复或草稿时，附带该段文字。业务检索候选、附件字节和个人记忆不进入此请求。Agent 校验完整段落数组后才发送正文。选本地规则模式时，保留问候、意图澄清和可本地生成的回复草稿，一般问题提示切换模型。

## 决策工作台扩展契约（第二阶段联调）

以下字段均为可选，旧历史可省略。现有发送、模型锁定、文本序号、答复结果和资料权限规则继续沿用。

| 接口 | 补充字段与行为 |
| --- | --- |
| `Run` 与 SSE | `Run.trace?: {stepIndex, phase, at}[]`。追加事件名为 `trace`，载荷另带 `runId`。`stepIndex` 从 `1` 起按运行递增，`at` 为 ISO 时间。`phase` 取 `retrieving`、`searching_web`、`checking_scope`、`composing`、`verifying_citations`，只报告实际开始的公开操作。轨迹按运行保存，随 `snapshot`、终态、运行读取和历史返回。轨迹事件不写入正文事件 ID。订阅收到轨迹后继续，实时流沿用现有终止条件，包括终态快照、`final`、`failed` 和连接失败。 |
| `Run.answer` | `clarifications?: {id, label, fill}[]` 提供可填入草稿的快捷项。只在确实需要补充条件时发送。无字段时，前端使用已知试听补问文案或保留自由输入。 |
| 单条 `Citation` | `highlights?: string[]` 提供本轮实际使用、已核验且能在对应片段 `text` 中逐字匹配的摘录。字段属于该答复中的引用，同一片段在不同答复中可有不同摘录。 |
| 原文预览 | 新增 `isCurrent?: boolean` 和 `scope?: {campus?, format?}`，范围采用里程碑 A 的结构。当前版本与审核状态分别展示，范围未知时不推断为通用。撤回继续返回 `404`。 |
| 候选经验 | 第一阶段只在前端准备事件，包含答复、运行和对话 ID、本轮问题、结论及版本化引用。提交、审核与版本化连接经验写回里程碑。 |

脱敏联调使用武汉校区的线上、线下两条资料。先取轨迹事件，再取正文增量，断开后以快照恢复并重复发送一个轨迹序号，预期正文完整且轨迹无重复。测试同一片段不同答复的高亮、回查旧版、撤回 `404` 及匿名会话隔离。历史缺少任一新增字段仍须可读。

## 会话附件

删除对话会中止活跃运行、关闭对应 SSE 流，并在同一事务内清理运行、引用、消息与附件。附件配额随事务提交立即释放。未完成的记忆提炼任务会被清理，已有记忆沿用来源有效性校验，来源失效时进入待复核状态。已提交的反馈、已保存的话术草稿和知识资料继续保留。

`POST /api/conversations/:id/attachments?fileName=…` 接收 `application/octet-stream` 文件字节，返回 `{attachmentId,name,mediaType,size}`。每条消息可选传一个 `attachmentId`，有附件时 `question` 可以省略或为空。带附件的历史消息增加 `attachment` 描述。同一发送编号重复提交时沿用原问题、附件和模型。重试复用原附件和模型。

`GET /api/conversations/:id/attachments/:attachmentId` 仅供原会话在对应对话打开附件。图片支持 PNG、JPEG、WebP，上限 8 MiB。Markdown 和 TXT 接收 UTF-8，可带 BOM，上限 256 KiB。未发送的附件 24 小时后失效。已发送件随对话保存。上传和历史读取始终校验会话和对话归属。

模型目录可附 `supportsImage: true`。图片只由所选的视觉模型处理。`attachment_read` 表示对附件内容的独立答复，可无知识库引用。`answer.attachmentEvidence` 可提供附件摘录或图中可见字段，与制度引用分开显示。文件内容只供本会话识别与问答。现行规则仍由已审核且适用的知识库资料支持。

## 教务资料导入

导入 UTF-8 Markdown 文件时，在首部的 `---` 之间逐行填写 `id`、`version`、`title`、`source` 和 `status`。`id` 与 `version` 可用 1–80 位字母、数字、点、下划线或连字符，以字母或数字开头。`status` 取 `sample` 或 `reviewed`。资料正文用标题划分段落，导入后由搜索与引用预览接口使用。

```markdown
---
id: trial-checklist
version: 1
title: 试听预约核对清单
source: 教务资料联调样例
status: sample
---

## 预约试听

预约试听前核对学员的学习目标和可预约时段。
```

同一 ID 的新版本启用后，检索使用启用版。历史引用仍可通过版本和片段编号查看当时的资料。相同内容重复导入时跳过；同一版本的内容有变更时需要启用新版本编号。

运行 `npm run knowledge:seed` 可初始化三份演示资料，包括咨询审核、访谈笔记和新人培养。此命令跳过已导入的文档。`backend/fixtures/knowledge/consultation-review.v2.md` 用于验证版本更新，可按[运行手册](RUNBOOK.md#导入教务资料)单独导入。

## 联调步骤

1. 在独立的开发数据库导入模拟或脱敏资料。
2. 用默认本地 Agent 验证页面、资料检索、流式事件和版本化引用。
3. 通过可控输入或模型替身核对正常回复、资料缺口、失败输出和引用，再单独登记实际模型服务的接入结果。
4. 重启后端后查询同一对话和资料，确认持久化结果。

## 知识库原件与下载

文档列表与详情对生效资料返回 `downloadable: true`。已关联原件时另返回 `attachedFile`，包含 `fileName`、`mediaType`、`size`（字节）和 `updatedAt`。未成功导入的资料暂不可下载。

| 接口 | 用法 |
| --- | --- |
| `GET /api/knowledge/:documentId/download` | 返回关联原件，无原件时返回当前生效版 Markdown。指定 `?format=markdown` 可直接下载 Markdown。响应带附件文件名及 `X-Content-Type-Options: nosniff`。 |
| `POST /api/knowledge/documents/:documentId/file?fileName=<文件名>` | 以 `application/octet-stream` 发送原始字节，关联或替换原件。返回 `{ documentId, attachedFile }`。 |
| `DELETE /api/knowledge/documents/:documentId/file` | 移除关联原件。返回 `{ removed: true, documentId }`，资料仍可下载生效版 Markdown。 |

三个接口均需当前工作台会话。其他账号的个人资料和不存在的文档统一返回 404。团队资料可由 Leader 关联、替换或移除原件，成员收到 403 `FORBIDDEN`。接受 PDF、DOCX、XLSX、MD、TXT，校验文件名、非空、文件头或 UTF-8 正文。文件无效返回 400 `INVALID_FILE`，超过 20 MiB 返回 413 `FILE_TOO_LARGE`。

对话明确索要文件时，`Answer.files` 可包含最多五条下载卡片。每条含 `documentId`、`fileName`、`mediaType`、`size`、`source`（`attachment` 或 `markdown`）、`title`、`status`、`visibility` 和 `downloadUrl`。下载仍按请求时的文档和权限校验。引用可含 `downloadable: true` 与关联原件的 `fileName`。待核资料保留待核说明。查无文件返回 `insufficient`。

## 权威人读文档库与引用映射

后台检索切片（`knowledge_documents`）可通过 `knowledge_canonical_links` 绑定到面向人阅读的权威手册（`canonical_documents`），按 7 大业务板块分类（`consultation`、`enrollment`、`finance`、`communication`、`supervision`、`forms`、`other`）。

| 接口 | 权限与用法 |
| --- | --- |
| `GET /api/knowledge/canonical?topic=…` | 仅 `leader`（成员 `403`，未登录 `401`）。返回 `{ topics, documents, teamScripts }`，仅包含权威手册与已发布团队话术，不暴露后台切片。 |
| `GET /api/knowledge/canonical/:id` | 仅 `leader`。返回权威手册完整章节 `sections`、`markdown`、`linkedCorpusCount` 及 `attachedFile`。 |
| `PATCH /api/knowledge/canonical/:id` | 仅 `leader` + 同源校验。更新 `title`、`topic`、`summary`、`sortOrder`；非法分类返回 `400 INVALID_INPUT`。 |
| `GET /api/knowledge/documents?view=personal` | 登录用户。仅返回本人个人资料与个人话术，不返回团队切片（不传 `view` 保持旧兼容行为）。 |
| `GET /api/knowledge/search?q=…&scope=personal\|canonical` | `personal` 仅搜本人资料；`canonical` 仅 `leader` 可用，搜权威手册与团队话术。 |

- **气泡引用扩展**：当命中切片已绑定生效权威手册时，`Citation` 附带 `canonicalDocumentId`、`canonicalTitle`、`canonicalTopic`、`canonicalSection`、`canonicalDownloadable` 与 `canonicalFileName`（底层 `documentId / version / passageId` 保留用于 `run_references` 核验与历史回查）。
- **原文预览扩展**：`GET /api/knowledge/:id/preview` 通过既有 `canPreview` 校验后，如命中绑定权威手册，附加 `canonical`（含 `sections`、`matchedSection`、`downloadable` 与 `attachedFile`），允许所有登录用户在对话气泡内阅读并下载自己合法引用到的权威手册；权威手册撤回时自动降级返回原片段。
- **原件与下载扩展**：`GET /api/knowledge/:documentId/download` 与 `POST/DELETE /api/knowledge/documents/:documentId/file` 均支持传入 `canonical_documents.id`（下载全员可用，写操作限 `leader`）。

## Wiki 增量维护（W2 本地）

沿用 Wiki 审核员权限。GET /api/wiki 增加 maintenance，POST /api/wiki/maintenance/scan 请求补扫，POST /api/wiki/pages/:id/restore 提交 version、targetVersion 创建待审稿。

- maintenance 提供 enabled、running、activeTaskId、counts 和 tasks。任务 kind 为 source_revision 或 related_suggestion，status 为 pending、running、done、failed 或 manual_required。核对 reason、affectedSources、conflicts 和 draftId。done 仅表示处理结束。
- scan 返回 enqueued、coalesced、skipped 和 pendingCount。关闭维护返回 409。restore 在总开关内独立可用，仅限 W1 已发布结构化场景，version 为当前版本，targetVersion 为目标历史版本，成功返回待审核草稿。非审核员 403，版本格式非法 400，历史不存在 404，版本冲突或原文失效 409。

手动巡检的计数仅反映当前批次。后续批次查看 maintenance.running 和 counts。

## W3 目录与缺口

Wiki 总开关及 WORKBENCH_WIKI_ORGANIZATION_ENABLED 同时开启时，指定审核员可访问 /api/wiki/catalog 与 /api/wiki/gaps。新增提案决策、导航撤销与缺口处置都需校验版本。

以下路径以 /api/wiki 为前缀。写操作使用 JSON。版本冲突时刷新后重新核对。

| 方法与路径 | 操作 |
| --- | --- |
| GET /catalog | parentId 和 cursor 选层与翻页，返回子节点、成员和关联 |
| POST /catalog/scan | 可选 nodeId 和 mode（incremental 或 weekly_summary），返回 202 和任务标识 |
| GET /catalog/jobs 或 /catalog/jobs/:id | 列表或任务详情，检查状态、计数和 hasMore |
| GET /catalog/proposals | 默认 pending，可按 status 查询 |
| POST /catalog/proposals/:id/decision | revision、action（approve 或 reject），可传 edits。建稿后仍须审核发布 |
| POST /catalog/links | 审核员建立关系 |
| POST /catalog/links/:id/revoke 或 /restore | 按 revision 撤销或恢复，恢复时重新校验端点 |
| GET /gaps | items 内含受控分类、次数、日期、状态和版本 |
| POST /gaps/:id/decision | revision、action（confirm、resolve 或 dismiss） |
