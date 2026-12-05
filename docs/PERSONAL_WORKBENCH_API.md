# 个人知识库与记忆联调

开发演示沿用 `leader_session` 匿名 Cookie。资料、任务和记忆的归属均由服务端会话确定，调用方不传用户编号。团队样例继续共用，正式团队访问权限待试用前另行接入。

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

资料记录含 `id,title,name,visibility,status,version,passageCount,updatedAt`，失败时含 `error`。可见性为 `personal` 或 `team`，状态为 `processing`、`ready` 或 `failed`。导入上限 256 KiB。同一会话上传同名同内容文件复用原记录。导入失败可重试原件，编码或正文有问题时需修正文件重新上传。个人上传只能作为个人参考，不能建立已审核的业务规则。原有引用预览路径保持不变；资料详情可直接预览可见资料。

团队资料记录可带 `reviewStatus`，取值为 `sample` 或 `reviewed`。搜索命中沿用片段的 `status` 字段。引用继续使用同一组文档编号、版本和片段编号。

记忆记录含 `id,text,kind,scope,status,version,updatedAt,sources`，人工确认后附 `confirmedAt`。类型为 `preference` 或 `fact`，状态为 `active`、`pending` 或 `suspended`。来源含 `kind,quote`，站内消息还返回 `conversationId,messageId`，粘贴还返回 `jobId,sourceId`。链接的消息来源全部失效时暂停使用，用户独立填写的记忆可继续使用。任务含 `id,status,createdAt`，站内来源附 `conversationId`，完成后可附 `summary`，失败时附 `error`。

创建对话可传 `temporary:true`，跳过长期记忆读取和提取。临时标记随历史和详情返回。可以明确确认一条自己的消息，也可以主动从本人历史或本人粘贴内容提取待确认条目。自动提炼开启后，建立常规对话时最多认领三个最近有完整答复且闲置 15 分钟的本人非临时会话。只有可逐字核对、无冲突的明确低风险偏好会自动生效。关闭自动提炼或更新删除记忆后，过期任务不能发布旧结果。

Agent 输入可附带 `personalMemory:{version,items}`，条目只含 `id,text,kind,scope`。结果可返回 `usedMemoryIds`，后端校验本轮提供且仍有效的记忆，汇总为浏览器可见的 `usedMemories`。个人资料候选和引用可带 `visibility`。记忆不能作为审批依据。
