# 云端数据库访问与导出手册

本文档说明如何从本机安全访问云服务器上与 Leader 智能体相关的两套数据库。两套数据库均**不开放公网端口**，全部经由本机 SSH 密钥走加密通道访问。

> 安全红线：本机 SSH 配置文件与 `connection.env`（含数据库密码）永不提交到 Git、不贴入文档、不发群聊；排查线上数据时默认使用**只读模式**，避免误改线上业务数据。

---

## 一、云端两套数据库总览

| 数据库 | 运行位置 | 宿主机路径 / 端口 | 当前用途 |
| --- | --- | --- | --- |
| **线上工作台 SQLite**（主库） | Docker 容器 `leader-workbench` | 宿主机 `/opt/leader-workbench/data/workbench.sqlite`（挂载为容器 `/app/.data/workbench.sqlite`） | 线上 `https://jiaowu.luisclaw.cloud` 正在使用：账号、对话、试用反馈、62 份知识库、协议原件、个人记忆 |
| **预留向量库 PostgreSQL 17** | Docker 容器 `leader-rag-dev-postgres` | 仅监听服务器本机 `127.0.0.1:15432`（含 `pgvector 0.8.7`） | 预留开发库（当前为空库，尚未接入线上工作台） |

---

## 二、常用操作：获取线上工作台 SQLite 数据

以下 PowerShell 命令均假设本机已有 SSH 配置文件路径 `$sshCfg`（例如：`C:\Users\yiwu\Desktop\leader智能体\output\leader-rag-dev-db\ssh-config`）。

> Windows PowerShell 5.1 两个必加防坑项：
> 1. 始终加 `-o ClearAllForwardings=yes`：避免 `ssh-config` 里的 `LocalForward 15432` 与已开隧道冲突导致卡死或失败；
> 2. 管道向远程 Linux `bash -s` 发送脚本时，必须使用 **无 BOM UTF-8**（`New-Object System.Text.UTF8Encoding($false)`）并把 `\r\n` 转成 `\n`。

### 1. 导出全部老师的「试用反馈」（Markdown / CSV）

```powershell
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8NoBom; $OutputEncoding = $utf8NoBom
$sshCfg = "C:\Users\yiwu\Desktop\leader智能体\output\leader-rag-dev-db\ssh-config"

# 导出 Markdown 到本机文件（改成 csv 即可导出 Excel 兼容表格）
$out = ssh -F $sshCfg -o ClearAllForwardings=yes leader-rag-dev "docker exec leader-workbench node backend/dist/export-feedback.js markdown"
[IO.File]::WriteAllText(".\trial-feedback.md", ($out -join "`n"), $utf8NoBom)
```

### 2. 只读导出线上账号、对话上下文与模型思考（用于排障）

```powershell
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8NoBom; $OutputEncoding = $utf8NoBom
$sshCfg = "C:\Users\yiwu\Desktop\leader智能体\output\leader-rag-dev-db\ssh-config"

$script = @'
docker exec leader-workbench node -e '
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("/app/.data/workbench.sqlite", { readOnly: true });
const accounts = db.prepare("SELECT id, username, role FROM workbench_accounts").all();
const convs = db.prepare("SELECT id, title, updated_at FROM conversations ORDER BY updated_at DESC").all();
const turns = db.prepare(`
  SELECT c.id AS conversationId, c.title AS conversationTitle, a.username,
         m.rowid AS turnOrder, m.question, m.model_id AS modelId,
         r.status, r.retry_of AS retryOf, r.thinking, r.answer, r.error
  FROM messages m
  JOIN conversations c ON c.id = m.conversation_id
  LEFT JOIN workbench_accounts a ON a.owner_id = c.session_id
  LEFT JOIN runs r ON r.message_id = m.id
  ORDER BY c.updated_at DESC, m.rowid ASC, r.rowid ASC
`).all().map((row) => ({
  ...row,
  answer: row.answer ? JSON.parse(row.answer) : null,
  error: row.error ? JSON.parse(row.error) : null,
}));
const feedback = db.prepare("SELECT id, author_username, category, reason, conversation_id, created_at FROM feedback ORDER BY created_at DESC").all();
console.log(JSON.stringify({ accounts, convs, turns, feedback }, null, 2));
db.close();
'
'@

$raw = ($script -replace "`r`n", "`n") | ssh -F $sshCfg -o ClearAllForwardings=yes leader-rag-dev bash -s
[IO.File]::WriteAllText(".\cloud-conversations-dump.json", ($raw -join "`n"), $utf8NoBom)
```

> 说明：严禁查询 `workbench_accounts` 的 `password_salt`、`password_hash` 或 `workbench_account_sessions` 的会话令牌。

### 3. 在线安全备份整份 SQLite 到本机

因为线上 SQLite 运行在 `WAL` 模式，**不要直接用 `cp` 拷贝正在写入的 `.sqlite` 单文件**（可能丢失 `-wal` 里的最新写入或导致损坏）。请先用 SQLite `VACUUM INTO` 生成一致性单文件快照，再拉回本地：

```powershell
$sshCfg = "C:\Users\yiwu\Desktop\leader智能体\output\leader-rag-dev-db\ssh-config"
$stamp = Get-Date -Format "yyyyMMdd-HHmm"

# 1) 在容器内生成一致性热备快照并压缩经 SSH 传回本地（不依赖 Windows scp）
$script = @'
set -e
rm -f /opt/leader-workbench/data/backup-snapshot.sqlite
docker exec leader-workbench node -e 'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync("/app/.data/workbench.sqlite"); db.exec("VACUUM INTO '\''/app/.data/backup-snapshot.sqlite'\''"); db.close();'
base64 /opt/leader-workbench/data/backup-snapshot.sqlite
rm -f /opt/leader-workbench/data/backup-snapshot.sqlite
'@
$b64 = (($script -replace "`r`n", "`n") | ssh -F $sshCfg -o ClearAllForwardings=yes leader-rag-dev bash -s) -join ""
[IO.File]::WriteAllBytes(".\workbench-backup-$stamp.sqlite", [Convert]::FromBase64String($b64))
```

### 4. 快速查看线上核心计数（只读巡检）

```powershell
$sshCfg = "C:\Users\yiwu\Desktop\leader智能体\output\leader-rag-dev-db\ssh-config"
ssh -F $sshCfg -o ClearAllForwardings=yes leader-rag-dev "docker exec leader-workbench node -e 'import { DatabaseSync } from \"node:sqlite\"; const db = new DatabaseSync(\"/app/.data/workbench.sqlite\", { readOnly: true }); console.log({ accounts: db.prepare(\"SELECT COUNT(*) c FROM workbench_accounts\").get().c, conversations: db.prepare(\"SELECT COUNT(*) c FROM conversations\").get().c, feedback: db.prepare(\"SELECT COUNT(*) c FROM feedback\").get().c, sharedDocs: db.prepare(\"SELECT COUNT(*) c FROM knowledge_documents WHERE owner_session IS NULL AND active = 1\").get().c }); db.close();'"
```

---

## 三、访问预留开发库：PostgreSQL 17（`leader-rag-dev-postgres`）

当前该库为空库，用于未来向量检索（`pgvector`）阶段。有两种连接方式：

### 方式 1：本地图形客户端（DBeaver / DataGrip / Navicat）通过 SSH 隧道连接
1. 打开一个独立 PowerShell 窗口建立转发隧道（保持开启）：
   ```powershell
   ssh -F "C:\Users\yiwu\Desktop\leader智能体\output\leader-rag-dev-db\ssh-config" -N -T leader-rag-dev
   ```
2. 客户端连接 `127.0.0.1:15432`，数据库名 `leader_rag_dev`，账号与密码从本机受限目录的 `connection.env` 中读取。

### 方式 2：直接经 SSH 在服务器容器内用 `psql` 只读检查
```powershell
$sshCfg = "C:\Users\yiwu\Desktop\leader智能体\output\leader-rag-dev-db\ssh-config"
ssh -F $sshCfg -o ClearAllForwardings=yes leader-rag-dev "docker exec leader-rag-dev-postgres psql -U leader_rag_dev -d leader_rag_dev -c '\dt'"
```

---

## 四、常见排障

- **报错 `bash: line 1: ﻿docker: command not found`**：PowerShell 默认 UTF-8 输出带 BOM，请确认已用 `New-Object System.Text.UTF8Encoding($false)`。
- **SSH 报错端口转发失败或卡住**：忘记加 `-o ClearAllForwardings=yes`（`ssh-config` 默认开了 `LocalForward 15432` 与 `ExitOnForwardFailure yes`）。
- **下载到本地的导包/备份文件乱码或损坏**：请确保落盘时保持 UTF-8 无 BOM（文本）或 `WriteAllBytes`（二进制 SQLite）。
