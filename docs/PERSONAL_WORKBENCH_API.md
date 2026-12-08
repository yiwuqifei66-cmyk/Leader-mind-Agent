# 个人知识库与记忆联调

正式工作台通过账号会话确定资料、任务和记忆的归属。未启用账号登录的开发演示仍可使用 `leader_session` 匿名 Cookie。话术草稿与发布接口要求账号登录。团队发布的话术对已登录账号可见。

| 方法与路径 | 请求及结果 |
| --- | --- |
| GET /api/knowledge/documents | 返回 `{documents}`，含本人上传和可见团队资料。 |
| POST /api/knowledge/documents?fileName=… | 使用 `application/octet-stream` 发送 UTF-8 Markdown 或 TXT。返回资料记录。 |
| GET /api/knowledge/documents/:id | 返回资料及 `passages`。团队快照资料可带 `version` 定位搜索结果版本。 |
| POST /api/knowledge/documents/:id/retry | 重试本人导入失败的记录。 |
| DELETE /api/knowledge/documents/:id | 移除本人的资料，并使引用失效。 |
| GET /api/knowledge/search?q=… | 返回 `{matches}`。 |
| GET /api/memory/settings、PATCH /api/memory/settings | 读取或更新 `enabled` 和 `autoExtract`，默认关闭。 |
| GET /api/memory/items、POST /api/memory/items | 列出 `{items,version}`，或用 `text`／`messageId`、`kind`、`scope` 主动确认并保存。 |
| PATCH /api/memory/items/:id、DELETE /api/memory/items/:id | 修改正文、类型、范围，或用 `action:"confirm"` 确认。删除后对读取立即生效。 |
| GET /api/memory/jobs、POST /api/memory/jobs | 列出 `{jobs}`，或对本人的 `conversationId`、确认是本人发言的 `text` 发起提取任务。 |
| POST /api/memory/jobs/:id/retry | 重试本人的失败任务。 |

资料记录含 `id,title,name,visibility,status,category,version,passageCount,updatedAt`，失败时含 `error`。可见性为 `personal` 或 `team`，状态为 `processing`、`ready` 或 `failed`。导入上限 256 KiB。同一会话上传同名同内容文件复用原记录。导入失败可重试原件，编码或正文有问题时需修正文件重新上传。个人上传只作个人参考。资料详情可直接预览当前账号可见的资料。

团队资料记录可带 `reviewStatus`，取值为 `sample` 或 `reviewed`。搜索命中沿用片段的 `status` 字段。引用继续使用同一组文档编号、版本和片段编号。

## Leader 话术

| 方法与路径 | 请求及结果 |
| --- | --- |
| `POST /api/knowledge/scripts/extract` | 传 `{rawText,scenarioHint?,conversationId?,messageId?}`，返回 `201` 与待确认草稿。来源必须属于当前账号，只传 `messageId` 时从消息推导所属对话。 |
| `GET /api/knowledge/scripts/drafts` | 返回 `{drafts}`，只含当前账号待确认的草稿。 |
| `PATCH /api/knowledge/scripts/drafts/:id` | 传 `title,scenario,scope,scriptBody,boundaries` 中需要修改的字段，返回更新后的草稿。适用范围沿用知识库的校区和试听形式结构。 |
| `DELETE /api/knowledge/scripts/drafts/:id` | 丢弃本人的待确认草稿，返回 `{ok:true}`。 |
| `POST /api/knowledge/scripts/drafts/:id/publish` | 传 `{"visibility":"personal"}` 或 `{"visibility":"team"}`。返回已发布草稿和 `publishedDocumentId`。同一草稿重复确认同一范围会返回已有结果。 |
| `DELETE /api/knowledge/scripts/team/:documentId` | Leader 撤回仍生效的团队话术，返回 `{ok:true}`。撤回立即对搜索、详情和原文引用生效。 |

草稿返回 `id,status,title,scenario,scope,scriptBody,boundaries,rawInput,sourceConversationId,sourceMessageId,targetVisibility,publishedDocumentId,createdAt,updatedAt`。原话上限 12,000 字符，场景提示上限 600 字符。模型可用时提炼结构化字段，模型不可用时保留原话并用本地模板生成可编辑草稿。草稿只存入业务表。确认发布后才写入文档和全文索引，状态更新在同一事务完成。

`member` 发布或撤回团队话术会收到 `403 LEADER_ROLE_REQUIRED`，仍可将自己的草稿存入个人知识库。已发布文档标注 `category:"leader_script"`，详情附完整 Markdown。常规文档为 `category:"policy"`。已确认话术中的 `reviewStatus` 表示发布时已确认使用，正式办理依据仍须选用适用的现行条款。

## 个人记忆

记忆记录含 `id,text,kind,scope,status,version,updatedAt,sources`，人工确认后附 `confirmedAt`。类型为 `preference` 或 `fact`，状态为 `active`、`pending` 或 `suspended`。来源含 `kind,quote`，站内消息还返回 `conversationId,messageId`，粘贴还返回 `jobId,sourceId`。链接的消息来源全部失效时暂停使用，用户独立填写的记忆可继续使用。任务含 `id,status,createdAt`，站内来源附 `conversationId`，完成后可附 `summary`，失败时附 `error`。

创建对话可传 `temporary:true`，跳过长期记忆读取和提取。临时标记随历史和详情返回。可以明确确认一条自己的消息，也可以主动从本人历史或本人粘贴内容提取待确认条目。自动提炼开启后，建立常规对话时最多认领三个最近有完整答复且闲置 15 分钟的本人非临时会话。只有可逐字核对、无冲突的明确低风险偏好会自动生效。关闭自动提炼或更新删除记忆后，过期任务不能发布旧结果。

Agent 输入可附带 `personalMemory:{version,items}`，条目只含 `id,text,kind,scope`。结果可返回 `usedMemoryIds`，后端校验本轮提供且仍有效的记忆，汇总为浏览器可见的 `usedMemories`。个人资料候选和引用可带 `visibility`。记忆不能作为审批依据。
