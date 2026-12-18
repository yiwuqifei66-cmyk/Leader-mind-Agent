# Leader 智能体本地运行手册

## 启动与停止

### 已完成本机 PostgreSQL 切换的工作区

日常请打开 [本机工作台](http://127.0.0.1:3001/)。本机切换标记为 `.data/pg-local/active.local`。工作台和运维命令按该标记选择同一个 PostgreSQL 架构。切换记录、凭据、原文件和备份均应留在本机，禁止提交到 Git。不要在这个工作区重新执行 `knowledge:seed`，也不要把旧文件复制回正在使用的目录。

重启电脑后，在仓库根目录打开 PowerShell。已构建的版本直接运行以下启动命令。代码更新后先运行 `npm run build`。在前台运行时按 `Ctrl+C` 停止工作台，数据库仍然运行。

```powershell
npm run start:pg
```

该命令使用 [PowerShell 启动脚本](../scripts/start-postgres-local.ps1)，先检查本机 PostgreSQL 17 和数据目录，再启动 3001 的工作台和已构建的页面。无需另开前端。若服务已经运行，请使用现有入口。另开 PowerShell 可执行 `Invoke-RestMethod http://127.0.0.1:3001/api/health` 复核数据库连接。

仅在需要前端热更新时，已运行工作台的同一台机器可单独运行 `npm run dev -w @leader/frontend`。页面为 `http://127.0.0.1:5173/`，通过开发代理连接 3001。自定义前端端口时，前后端使用相同的 `WORKBENCH_UI_PORT`。不要同时启动两套后端。

本机工作库使用 56549。预检工作台限 56550。独立自动化测试数据库使用 56547，测试工作台使用 56548。连接失败、工作库标记无效或目标不符时，先核对本机配置与进程。不要删除标记、重新初始化或改写 SQLite。备份、恢复、只读核对及复测方式见[本机迁移验收](POSTGRESQL_ACCEPTANCE.md)。

### 未启用 PostgreSQL 的新开发工作区

从仓库根目录打开 PowerShell，使用 Node.js 24 和 npm 安装锁定的依赖，启动独立 SQLite 演示工作区。

```powershell
npm ci
npm run knowledge:seed
npm run dev
```

浏览器打开 `http://127.0.0.1:5173/`，后端默认在 `http://127.0.0.1:3001/` 提供 API。开发时由前端代理 API 请求。在启动进程的 PowerShell 窗口按 `Ctrl+C` 停止。

### 注册和登录

工作台默认启用本机账号。打开页面后可自行注册，再用同一账号登录。使用原浏览器和原工作台地址打开注册页，仍持有有效匿名 Cookie 时，可勾选关联已有对话、附件、个人资料和记忆。在个人中心可退出当前登录。

运行十题验收脚本时，先创建一个本地验收账号，并在当前 PowerShell 会话为它设置 `WORKBENCH_EVAL_USERNAME` 和 `WORKBENCH_EVAL_PASSWORD`。脚本登录后使用临时对话，并在结束时退出。

### 接入本地团队知识库

在原项目根目录设置两个团队知识库路径。若团队模块尚未构建，在团队仓库执行 `npm run build -w @leader/knowledge`。

```powershell
$env:WORKBENCH_PORT = '3101'
$env:WORKBENCH_TEAM_KNOWLEDGE_MODULE = (Resolve-Path '../Leaderagent-frontend-pr/packages/knowledge/dist/index.js').Path
$env:WORKBENCH_TEAM_KNOWLEDGE_DB_PATH = (Resolve-Path '../Leaderagent-frontend-pr/.data/academic-unified/preview.sqlite').Path
npm run dev
```

访问 `http://127.0.0.1:5173/`，登录后在知识库中查找团队资料。前端默认端口可用 `WORKBENCH_UI_PORT` 调整。后端启动时读取团队库的 SQLite 快照，源数据库保持只读。更换资料库或同步源库的更新后需要重启原版后端。工作台共享资料应已经整理为可共享的版本，业务原件及员工会话库单独保管。待核资料可浏览和作参考，正式办理由适用的已审核资料支持。

## 本地配置

| 环境变量 | 用途 |
| --- | --- |
| `WORKBENCH_DB_PATH` | 独立 SQLite 开发文件路径。未切换时默认使用 `.data/workbench.sqlite`。使用 PostgreSQL 时保持未设置。 |
| `WORKBENCH_STORAGE` | 已切换的工作台可保持未设置。维护时显式选择 `postgres-local`。隔离测试用 `postgres-rehearsal`。 |
| `WORKBENCH_LOCAL_OFFLINE` | 指定 `true` 时，本机 PostgreSQL 服务只使用本地规则，不加载真实模型和联网搜索。 |
| `WORKBENCH_WIKI_AUTO_REVIEW` | 本机 PostgreSQL 默认关闭自动审核。启用前核对模型、资料外发范围及正式发布授权。 |
| `WORKBENCH_AGENT_TOKEN` | 供外部 Agent 服务调用内部知识接口。未配置时不开放该接口，同进程 Agent 仍可使用本地检索。 |

环境变量在启动后端前设置。令牌由调用双方保管，避免写入项目文档、浏览器配置或 Git。

## 可选模型接入

默认使用本地规则答复，资料查询在本机完成。要接入模型，请在仓库根目录创建 UTF-8 文件 `.data/model.env`。该文件由 Git 忽略，仅供后端启动时读取。

使用 DeepSeek 官方 API 时，只需在本机填写 API Key。Flash 和 V4 Pro 共用该密钥。

```dotenv
WORKBENCH_MODEL_PROVIDER=deepseek
WORKBENCH_MODEL_API_KEY=在本机填写你的 DeepSeek Key
```

保存后启动或重启后端。工作台会提供 Flash、V4 Pro 和本地规则，新对话默认 Flash。DeepSeek 使用官方 Responses API，切换模型从下一条消息起生效。图片请选 Flash，工作台会在上传前提示模型要求。Markdown 和 TXT 在本机以 UTF-8 读取。要使用其他兼容 Chat Completions 的模型，请改用下列配置。

| 环境变量 | 用途 |
| --- | --- |
| `WORKBENCH_MODEL_URL` | 模型服务的完整 URL，路径以 `/chat/completions` 结尾。使用 HTTPS，或使用 `localhost`、`127.0.0.1`、`[::1]` 的 HTTP 地址。 |
| `WORKBENCH_MODEL_ID` | 模型服务识别的模型 ID。 |
| `WORKBENCH_MODEL_API_KEY` | 仅后端使用的模型接口密钥。访问非回环地址时必填。 |

启用时必须同时配置 URL 和模型 ID。模型端点应支持 Chat Completions 的 JSON Schema 结构化输出。以下是本机模型服务的 `.data/model.env` 示例，请填入实际地址和模型 ID。使用远程模型时，在本机文件中另加 `WORKBENCH_MODEL_API_KEY`。

```dotenv
WORKBENCH_MODEL_URL=http://127.0.0.1:8080/v1/chat/completions
WORKBENCH_MODEL_ID=your-local-model-id
```

保存文件后，下次启动后端时生效。文件缺失或为空时使用本地规则。文件无法读取或配置无效时，终端会提示问题并继续使用本地规则，提示中不会显示密钥。

也可以沿用现有的 PowerShell 方式。任一模型变量非空时，后端只使用 PowerShell 中的整组配置。缺项时沿用原有校验错误，文件不会补齐环境变量。下面是本机服务示例。

```powershell
$env:WORKBENCH_MODEL_URL = 'http://127.0.0.1:8080/v1/chat/completions'
$env:WORKBENCH_MODEL_ID = 'your-local-model-id'
Remove-Item Env:WORKBENCH_MODEL_PROVIDER, Env:WORKBENCH_MODEL_API_KEY -ErrorAction SilentlyContinue
npm run dev
```

模型模式会向配置的服务发送当前问题、必要上下文和本次检索的资料片段。对接远端时使用允许发给该模型服务的资料。要恢复本地规则，先停后端，移走或清空 `.data/model.env`，删除下列模型环境变量，再重新启动。

```powershell
Remove-Item Env:WORKBENCH_MODEL_PROVIDER, Env:WORKBENCH_MODEL_URL, Env:WORKBENCH_MODEL_ID, Env:WORKBENCH_MODEL_API_KEY -ErrorAction SilentlyContinue
npm run dev
```

## 导入教务资料

本机 PostgreSQL 工作台的 `knowledge:import` 和 `knowledge:import-canonical` 只接收已审核且已脱敏、范围明确的共享制度。资料头须包含 `status: reviewed`、`desensitized: true` 和完整校区、授课形式范围。原始样例不得改标后导入。`knowledge:build-canonical` 整理生效共享制度，`wiki:scan` 生成待审内容。共享原件关联、角色配置和反馈导出同样按工作库标记选择数据库。请遵守资料授权，先用隔离测试环境验证。

从仓库根目录初始化样例资料。已存在的文档保留启用版本。开发服务器的启动命令可以独立运行。

```powershell
npm run knowledge:seed
```

导入新的 Markdown 资料或更新版本时，传入待导入的文件路径。以下命令用于演练咨询审核资料的版本更新。

```powershell
npm run knowledge:import -- ./backend/fixtures/knowledge/consultation-review.v2.md
```

同时使用自定义数据库路径时，先设置 `WORKBENCH_DB_PATH`，使导入和开发服务器使用同一数据文件。导入格式与接口响应见[后端 API 与联调契约](BACKEND_API.md)。

## 检查和排障

```powershell
npm run check
npm run build
npm test
```

- 页面打不开时，先查看 Vite 输出的地址与端口。页面打开但 API 请求失败时，检查后端启动日志和端口 `3001`。
- 发生资料查询失败时，核对导入命令结果、数据库路径与当前服务的配置。Agent 内部接口鉴权失败时，核对两边的令牌配置及运行是否仍处于 `running`。
- 如果终端提示配置文件回退，核对 `.data/model.env` 的内容和编码。若提示 PowerShell 配置不完整，清除残留的模型环境变量或补齐整组。连接错误和服务端鉴权失败会在实际生成时出现，可用脱敏资料复测结构化输出及引用。
- 如果直连 DeepSeek 时连接被断开，而且本机已经设置 `HTTPS_PROXY`，可在启动后端的 PowerShell 中设置 `$env:NODE_USE_ENV_PROXY = '1'`，让 Node.js 使用现有代理。此设置只影响该 PowerShell 启动的进程。
- 以下文件备份仅适用于独立 SQLite 开发库。备份时先停止后端并确认资料导入已经结束，再复制 SQLite 数据文件。恢复时将配置指向恢复副本，再重启并核对原有对话与引用。

## 放入可下载协议或表格原件

1. 先导入对应的知识 Markdown，确认知识库中已能查看生效资料，记下资料编号。
2. 在仓库根目录的 PowerShell 中，使用与工作台相同的 `WORKBENCH_DB_PATH`，为本地共享文档预置原件：

   ```powershell
   npm run knowledge:attach-file -- example-agreement "C:\approved\示例协议.pdf"
   ```

   CLI 使用本地生效的共享文档编号或权威手册编号（`canonical_documents.id`）。知识库页也支持关联、替换和移除原件。个人资料由上传账号操作，团队资料由 Leader 操作。文件类型为 PDF、DOCX、XLSX、MD 或 TXT，每份原件上限为 20 MiB。
3. 从知识库下载，或在对话中问「把《示例协议》文件发我」。原件会按原始字节下载。每份生效资料都可从预览区下载 Markdown，团队快照导出当前可见正文。待核样例在答复中保留待核提示。

## 整理与同步权威人读手册

后台 AI 检索切片与面向人类阅读/引用的权威手册分层维护：

- **归拢已有切片**：导入完共享切片后运行一次（幂等，可重复执行）：

  ```powershell
  npm run knowledge:build-canonical
  ```

  会将现有共享切片按 7 大教务业务板块归拢为权威手册并建立溯源指针，不删改底层 AI 检索切片。
- **同步导入新正式手册（防漂移）**：

  ```powershell
  npm run knowledge:import-canonical -- "C:\approved\refund-policy.md" --topic finance --summary "公司正式退费处理时限规范"
  ```

  会同时更新权威人读手册与后台 FTS5 检索索引，改一次人机同步。生产容器更新代码后，在容器内运行 `node backend/dist/build-canonical-knowledge.js` 即可为线上持久化库生成权威手册映射。

## 生产部署（Docker 单容器 + Nginx HTTPS）

生产环境由后端 Fastify 同源托管构建后的 `frontend/dist`（免生产 Vite 代理与 CORS），使用 `node:24-slim` 多阶段镜像与宿主机持久化目录，零干扰服务器上其他服务。给非开发老师的访问说明见 [老师试用说明](ops/TRIAL_ACCESS.md)。

### 1. 关键环境变量

| 环境变量 | 生产值 / 说明 |
| --- | --- |
| `NODE_ENV` | `production`（自动托管 `frontend/dist`） |
| `WORKBENCH_HOST` | `0.0.0.0`（容器内监听地址，宿主机侧仅映射 `127.0.0.1:13001:3001`） |
| `WORKBENCH_PORT` | `3001` |
| `WORKBENCH_DB_PATH` | `/app/.data/workbench.sqlite`（持久化挂载到宿主机 `/opt/leader-workbench/data`） |
| `WORKBENCH_TRUST_PROXY` | `true`（Nginx HTTPS 反代场景必填，确保 `Secure` Cookie 与限流 IP 正确） |
| `WORKBENCH_DEFAULT_ROLE` | `leader`（**试用期临时开关**：全员注册/登录生效 `leader` 而数据库仍存 `member`；**正式上线前必须删掉或改为 `member`**） |
| DeepSeek 密钥 | 仅放宿主机 `/opt/leader-workbench/data/model.env`（`chmod 600`），内容见上方「可选模型接入」，**永不进 Git 或镜像** |

### 2. 首次部署与日常运维命令（云服务器）

```bash
# 1) 准备持久化目录与密钥（密钥文件手动写入，chmod 600）
mkdir -p /opt/leader-workbench/data
chmod 600 /opt/leader-workbench/data/model.env

# 2) 构建并后台启动单容器（内存上限 512m，不触碰其他容器与 PostgreSQL）
cd /opt/leader-workbench/app
docker compose up -d --build

# 3) 首次导入知识库（样例或传入脱敏知识包目录）
docker exec leader-workbench node backend/dist/import-knowledge.js --seed
# 导入其他资料：docker exec leader-workbench node backend/dist/import-knowledge.js /app/.data/imports/*.md

# 4) 查看健康状态与日志
curl -sf http://127.0.0.1:13001/api/health
docker logs --tail 100 -f leader-workbench

# 5) 运维导出全量试用反馈 / 指定正式 Leader / 关联原件
docker exec leader-workbench node backend/dist/export-feedback.js markdown > trial-feedback.md
docker exec leader-workbench node backend/dist/set-account-role.js <username> leader
docker exec leader-workbench node backend/dist/attach-knowledge-file.js <documentId> /app/.data/<file.pdf>
```

### 3. Nginx 反向代理要点（`https://jiaowu.luisclaw.cloud`）

- 反代目标：`http://127.0.0.1:13001`
- 必须配置 `proxy_buffering off;`、`proxy_cache off;`、`proxy_read_timeout 300s;`（确保 DeepSeek 思考流与答复 SSE 实时输出不被缓冲）
- 必须配置 `client_max_body_size 25m;`（支持 20 MiB 协议/表格原件与图片上传）
- 透传 `Host`、`X-Real-IP`、`X-Forwarded-For`、`X-Forwarded-Proto`
- 每次改配置前先执行 `nginx -t`，通过后再 `systemctl reload nginx`；使用 `certbot --nginx -d jiaowu.luisclaw.cloud` 签发并自动续期 HTTPS 证书。

### 4. 更新代码与备份

- **更新代码**：同步最新仓库代码到 `/opt/leader-workbench/app` 后执行 `docker compose up -d --build`（宿主机 `/opt/leader-workbench/data` 数据不丢）。
- **备份数据库**：先停止容器或低峰期复制 `/opt/leader-workbench/data/workbench.sqlite*`；恢复时放回文件并 `docker restart leader-workbench`。
- **云端数据查询、反馈导出与热备脚本**：详见 [云端数据库访问与导出手册](ops/CLOUD_DATA_ACCESS.md)。
- **云服务器配置查看、体检与日常运维**：详见 [云服务器配置查看与运维手册](ops/CLOUD_SERVER_MANUAL.md)。
