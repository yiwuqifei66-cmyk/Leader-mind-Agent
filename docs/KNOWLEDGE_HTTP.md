# 教务知识服务接入说明

工作台开发者可以导入 [OpenAPI](knowledge-http.openapi.json)，或复制 [独立 TypeScript 客户端](../backend/src/integration/client.ts) 到 Node.js 服务端。二选一即可。示例域名、文档编号和版本都是占位值。

本版完成本机隔离联调。云端尚未启用，天关个人身份与授权协议尚未接入。**持有同一服务令牌的调用者能读取相同的资料**，联调仅配置脱敏样例。请勿给教师浏览器或模型传令牌。

## 首次联调

使用独立凭证，服务端仅配置 `{"documentId":"integration-demo","version":"1"}`。此保留编号必须单独授权，固定返回一份虚构样例，不查询业务库。可调用 list、搜索“续班”、再读取 p1。查询其他文档返回 404。正式资料需另行授权。

## 工作台怎么调

工作台插件负责识别任务、选择工具、生成回答并标明依据。工具只返回已发布的文本段落和引用信息。工作台后端负责固定服务地址和凭证，模型只能提供工具入参。可先注册搜索和读取，确实需要浏览文档时再开放目录。

```ts
import { createKnowledgeTools } from './client.js'

const tools = createKnowledgeTools(process.env.KNOWLEDGE_ORIGIN!, process.env.KNOWLEDGE_TOKEN!)
const result = await tools.searchKnowledge({ query: '续班 沟通顾虑', topK: 3 })
const hit = result.matches[0]
if (hit) {
  const { documentId, version, passageId } = hit
  const source = await tools.readKnowledge({ documentId, version, passageId })
  // 将 source.passages 和来源交给插件。已有足够上下文时也可直接使用搜索结果。
}
```

KNOWLEDGE_ORIGIN 仅填协议、主机和端口。远程使用 HTTPS，本机可用 http://127.0.0.1:3001。客户端拒绝重定向，超时为 8 秒。非 Node.js 工作台可直接按下表发起 HTTP POST。统一前缀为 `/api/integration/v1/knowledge`，请求头带 `Content-Type: application/json` 和 `Authorization: Bearer <token>`。

| 工具 | 路径 | 请求体示例 | 返回 |
| --- | --- | --- | --- |
| searchKnowledge | /search | `{"query":"续班","topK":3}` | matches 包含文档编号、版本、标题、段落编号、章节和正文 |
| readKnowledge | /read | `{"documentId":"demo","version":"1","passageId":"p1"}` | 文档信息和 passages |
| listKnowledge | /list | `{"limit":10}` | documents 仅包含编号、版本、标题 |

- query 最长 500 个 UTF-16 代码单元。只传必要检索词。topK 默认 5，范围 1 至 10。没有命中时返回空数组，插件应说明缺少依据。
- read 不传 passageId 时可与 list 一样分页。limit 默认 10，范围 1 至 20。把 nextCursor 原样作为 cursor 回传，保留相同文档编号和版本。指定段落时不能分页。
- 每次请求返回 requestId。400 检查参数，401 检查令牌，403 检查工具授权，404 表示资料不存在或不可见，409 应重新检索，429 稍后重试，503 或网络失败时暂停引用。切勿将旧缓存当作本次查询结果。
- 单请求上限 8192 字节，每个进程每个服务身份每分钟最多 60 次授权工具调用。服务记录请求号、服务身份、动作、状态与耗时。请勿在代理日志中记录正文或令牌。

## 知识服务端配置

仅 PostgreSQL 后端注册这些路由。默认不注册。下面的 PowerShell 7 示例在当前进程生成一次性联调配置。先将 demo 和 1 替换成隔离库里实际已审文档的编号和版本，再按[运行手册](RUNBOOK.md)在同一环境启动已构建的 PostgreSQL 后端。该配置不会创建示例资料。

```powershell
$token = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
$digest = [Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($token))
$grant = @{
  clientId = 'workbench-demo'
  tokenSha256 = [Convert]::ToHexString($digest).ToLowerInvariant()
  actions = @('search','read','list')
  documents = @(@{documentId='demo'; version='1'})
}
$env:WORKBENCH_KNOWLEDGE_GRANTS = ConvertTo-Json -InputObject @($grant) -Depth 5 -Compress
```

仅把 $token 的值通过双方约定的密钥管理渠道交给工作台服务端的 KNOWLEDGE_TOKEN。知识服务端配置只保留摘要。凭证没有自动过期功能，联调后移除对应配置并重启所有实例。无效配置会阻止启动。每个服务最多绑定 100 个文档，同一编号只绑定一个版本。

服务在检索前限制文档及版本，每次读取重新检查。仅允许当前有效、已审核、未撤回、无私人归属的制度和 Leader 话术，过滤团队挂载编号和空壳段落。资料发布新版后需重新授权。只读工具不接受文件路径、账号、角色或自报权限，不提供任意文件下载。

## 上线前双方验收

1. 工作台与天关负责人确定可信用户标识、资料范围与调用权限的传递和校验方式，以及撤权时效。知识服务端取用户授权与服务授权的交集，身份缺失时拒绝请求。此步待开发。
2. 用两位不同权限的测试账号核对搜索、目录、读取和旧引用，验证撤权与资料下架后工作台缓存同步失效。
3. 确认网关转发、HTTPS、日志脱敏、限流和错误降级。通过后再启用业务资料。工作台执行实际业务操作需另行设计写入权限。

本地测试命令为 `node --import tsx --test backend/test/knowledge-tools.test.ts`。默认含真实回环 HTTP 客户端测试。数据库用例优先使用发布检查的 127.0.0.1:56547/leader_pg_test 隔离测试库。未指定 WORKBENCH_PG_TEST_URL 时，仅在提供 KNOWLEDGE_TOOLS_TEST_PASSWORD 时连接 127.0.0.1 的 56681 端口，使用隔离 PostgreSQL 实例的 postgres 测试账户与临时表。不要填业务库凭证。
