# 工作台后端 API 与 Agent 联调契约

本文约定浏览器、工作台后端与 Agent 的交接方式。默认从本地工作台验证。安装、启动与配置见[本地运行手册](RUNBOOK.md)，模块维护边界见[两人开发分工](TEAM.md)。

## 服务边界

- 浏览器访问工作台后端，提交问题或读取业务记录。开发时使用同源 `/api` 请求，经 Vite 代理转发到 `http://127.0.0.1:3001/`。
- 工作台后端保存对话、用户反馈和人工导入的教务资料，提供浏览器 API 和供 Agent 使用的内部接口。
- 首版 Agent 在后端进程中组织上下文、检索资料并生成输出。默认使用确定性答复，可在启动时显式配置模型服务。

## 浏览器接口

请求体与响应使用 JSON。流式回复使用 `text/event-stream`。浏览器先建立本地会话，之后带上服务端设置的 HttpOnly `leader_session` cookie。查询不到记录或记录属于其他会话时返回 `404`。

| 方法与路径 | 请求及响应 |
| --- | --- |
| `POST /api/workbench/session` | 建立会话，返回 `{"ok":true}`。 |
| `GET /api/conversations` | 返回 `conversations` 数组，每项包含 `id`、`title` 和 `updatedAt`。仅列出已有消息的对话。 |
| `POST /api/conversations` | 传 `{"id":"<客户端生成的 UUID>"}`，返回对话详情，初始 `exchanges` 为空数组。 |
| `GET /api/conversations/:id` | 返回对话详情。每个 `exchanges` 元素包含用户消息 `id`、`question` 和该消息最近一次的 `run`。 |
| `POST /api/conversations/:id/messages` | 传客户端生成的 `requestId`（UUID）与 `question`，成功返回 `202` 与 `messageId`、`runId`。重发同一问题时复用原 `requestId`，会得到相同的提交结果。 |
| `GET /api/runs/:id` | 返回当前 `Run` 快照。 |
| `GET /api/runs/:id/events` | 打开该次运行的 SSE，事件见下文。 |
| `POST /api/runs/:id/retry` | 重试对话中最近一条提问的失败运行。成功返回 `202`、原 `messageId` 与新 `runId`。同一运行上的重复重试返回已有结果。 |
| `GET /api/knowledge/:id/preview?version=…&passageId=…` | 返回该片段的 `documentId`、`version`、`passageId`、`title`、`section`、`status`、`source`、`text`。路径中的 `id` 是资料 ID。 |
| `POST /api/messages/:id/feedback` | 路径中的 `id` 使用 `run.answer.id`。传 `{"reason":"…"}`，返回 `{"feedbackId":"…"}`。再次提交同一回答的反馈会更新内容。 |

提交消息示例：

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
- `REQUEST_CONFLICT`（409）表示同一个 `requestId` 提交了不同内容。
- `RUN_ACTIVE`（409）表示该对话已有生成中的回复。
- `NOT_RETRYABLE`（409）表示该运行当前不能重试。

## 运行结果与 SSE

`Run` 包含 `id`、`conversationId`、`messageId`、`status`、`sequence` 和 `text`。`status` 取 `running`、`completed` 或 `failed`。完成时提供 `answer`，其 `kind` 可以是 `answered`、`needs_more_info`、`insufficient` 或 `needs_verification`，分别对应完整建议、需要补问、现有资料不足以及需要业务人员核实。失败时提供 `error`，结构为 `{code,message}`。

连接开始先发送 `snapshot`，携带完整的 `Run`，包括重连前累积的文本和序号。运行中发送 `delta`，其 `text` 是该段新文本。终态通过 `final` 或 `failed` 发送完整 `Run` 后关闭连接。首条 `snapshot` 已是终态时，可直接按其结果完成界面显示。断线后可重连或通过 `GET /api/runs/:id` 读取最新快照。

```text
event: snapshot
data: {"id":"4953583d-4d57-4b2b-8ed6-97585a325c7f","conversationId":"473c2726-d5fa-410a-b459-92a8fb271eb5","messageId":"422e521b-1825-4c24-9692-431405bd5155","status":"running","sequence":0,"text":""}

event: delta
data: {"sequence":1,"text":"先确认学员的学习目标。"}

event: final
data: {"id":"4953583d-4d57-4b2b-8ed6-97585a325c7f","conversationId":"473c2726-d5fa-410a-b459-92a8fb271eb5","messageId":"422e521b-1825-4c24-9692-431405bd5155","status":"completed","sequence":2,"text":"先确认学员的学习目标。","answer":{"id":"027a5244-4a13-48d6-a378-1f38e04e028a","kind":"answered","title":"试听预约准备","steps":["核对学习目标和拟预约时段。"],"citations":[{"documentId":"consultation-review","version":"1","passageId":"p1","title":"教务板块业务全景与产品需求报告","section":"2.2 分环节扫描 · 咨询审核","status":"sample"}]}}
```

`answer` 的 `followUp` 可省略，`citations` 无引用时为空数组。预览资料时使用引用返回的版本和片段编号，会话须已收到该引用。手工测试本地演示失败和重试时，发送 `模拟故障`。

如果后端重启时仍有运行未完成，查询该 run 会得到 `failed` 和 `INTERRUPTED` 错误。这个结果也可以出现在终态 `snapshot` 中。

## Agent 适配器与资料搜索

适配器签名为 `generate(input, onDelta, signal): Promise<AgentResult>`。`input` 包含 `runId`、`question` 与当前对话中最多八条之前的 `history`，每条包含 `question` 及可选 `answer`，按提问顺序排列。`onDelta` 接收要显示的文本片段，`signal` 用于响应取消。

教务方法类问题先按问题和相关上下文检索。首轮未找到合适的资料时，Agent 改写检索词补查一次，并合并找到的片段。遇到具体学员或业务申请的实际状态，Agent 给出核实指引。资料或条件不足时，Agent 标明缺口或发起补问。

适配器完成后返回 `kind`、`title`、`steps`、可选 `followUp` 和 `referenceIds`。引用编号由工作台在检索时签发，归属于当前运行。工作台核对引用是否可用，再生成浏览器预览所需的版本和片段信息。`answered` 需要至少一条可核验的引用。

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

## 可选模型适配

同进程 Agent 通过 `ModelClient.generate({ instructions, input, schema }, signal)` 接入可选模型。默认使用确定性答复。模型模式用非流式 Chat Completions 和严格 `response_format: json_schema`，发送问题、必要上下文及已筛选的可引用原文。服务在 `choices[0].message.content` 返回 JSON 字符串，格式为 `{"steps":[{"referenceId":"<本次候选引用编号>","quote":"<候选中的一段完整原文>"}]}`。没有适用原文时返回 `{"steps":[]}`。

Agent 核对每个编号和完整原文后才发送文本，并汇总实际使用的编号。状态、标题、补问和核实指引由本地代码生成，试听审批结论由本地代码依据已审核、适用的明确条款判定。浏览器仍接收现有 `AgentResult` 对应的 SSE。结构无效或引文无法核验时，该运行以失败结束。开启方式与所需凭据见[可选模型接入](RUNBOOK.md#可选模型接入)。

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
