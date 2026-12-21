# 云端数据库访问与导出手册

> 2026-12-18 已切换至独立生产 PostgreSQL 17。旧 SQLite 快照与独立开发库均不能用于当前生产核验。请按[生产手册](../RUNBOOK.md#生产-postgresql-17)备份和核验。

本文档说明如何从本机安全访问云服务器上与 教务智能体相关的两套数据库。两套数据库均**不开放公网端口**，全部经由本机 SSH 密钥走加密通道访问。

> 安全红线：本机 SSH 配置文件与 `connection.env`（含数据库密码）永不提交到 Git、不贴入文档、不发群聊；排查线上数据时默认使用**只读模式**，避免误改线上业务数据。

---

## 一、先确认目标

| 用途 | 服务与位置 | 判断依据 |
| --- | --- | --- |
| 生产工作台 | Compose 项目 `leader-prod` 的 `postgres` 服务，PostgreSQL 17 + pgvector | 数据库 `leader_production`，架构 `leader_live`，卷 `leader-prod_pgdata` |
| 旧 SQLite | 服务器 data 目录只读挂载到 /app/.data | 仅供迁移历史追溯，无法反映新写入 |
| 独立开发库 | `leader-rag-dev-postgres` 和宿主机回环 15432 | 与生产数据隔离，不能用于生产核验 |

下列命令在授权服务器的 Bash 中执行。先按[运行手册](../RUNBOOK.md#生产-postgresql-17)核对 Compose 项目和服务，库名、架构或服务不符时停止。

```bash
cd /opt/leader-workbench/app || exit 1
docker compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -U postgres -d leader_production <<'SQL'
BEGIN READ ONLY;
SELECT current_database(), to_regnamespace('leader_live');
SELECT count(*) AS accounts FROM leader_live.workbench_accounts;
SELECT count(*) AS conversations FROM leader_live.conversations;
SELECT count(*) AS wiki_pages FROM leader_live.wiki_pages;
COMMIT;
SQL
```

这里只核对总量。有效 Wiki 页数、审核员授权和引用有效性需单独核实。排查时优先使用汇总结果，无需导出对话正文。

## 二、备份、恢复与反馈导出

授权备份时，在上述目录运行以下命令。备份目录须为受限目录并有足够空间。每次生成独立目录，失败时保留未完成标记。

```bash
(
  set -eu
  umask 077
  dest=$(mktemp -d /opt/leader-workbench/pg-backups/pg-XXXXXXXX)
  docker compose exec -T postgres pg_dump -U postgres -Fc leader_production > "$dest/db.partial"
  docker compose exec -T postgres pg_restore --list < "$dest/db.partial" > "$dest/contents.txt"
  mv "$dest/db.partial" "$dest/db.dump"
  sha256sum "$dest/db.dump" > "$dest/db.sha256"
  echo "$dest"
)
```

目录清单可读仅表示归档头可解析。另在隔离的空目标实际恢复，核对账号权限、会话、文档与原件、Wiki 版本及引用、索引和反馈。记录恢复点、耗时和复核人。数据库归档不包含宿主机配置、密钥、角色定义和外部文件，按各自的受控流程留存。

**反馈导出**须先核实发布镜像内的导出工具支持生产目标，且运行环境为 `postgres-production` 和 `leader_live`。确认工单与接收范围后，在受限目录执行以下命令。工具支持 markdown 或 csv，输出包含全量反馈。失败时不分发残缺文件。

```bash
(
  set -eu
  umask 077
  dest=$(mktemp -d /opt/leader-workbench/pg-backups/feedback-XXXXXXXX)
  docker compose exec -T leader-workbench node backend/dist/export-feedback.js markdown > "$dest/export.partial"
  mv "$dest/export.partial" "$dest/feedback.md"
  echo "$dest"
)
```


## 三、访问预留开发库：PostgreSQL 17（`leader-rag-dev-postgres`）

仅供开发使用。有两种连接方式：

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
- 二进制备份直接在服务器落盘，传输后复核 SHA-256，避免文本管道转码。
