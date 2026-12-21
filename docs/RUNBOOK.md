# 教务智能体本地运行手册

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

  会同时更新权威人读手册与后台 FTS5 检索索引，改一次人机同步。该段为 SQLite 流程，生产 PostgreSQL 的应用更新不执行此命令。

## 生产 PostgreSQL 17

### 已发布范围

按[项目进度](PROGRESS.md)记录，2026-12-18 完成生产库切换，12 月 19 日发布 `edu-20261219-152130`。这份记录描述当次发布，排查时先核对在跑镜像，不能用本地 HEAD 推断线上版本。

- 产品名称为“教务智能体”。应用镜像同时交付前端和后端，包含问答、知识库、我的记忆三页改版，小助手加载态及自适应回答卡片。思考区和行动草稿已移除。普通回答、重点话术、短答和预约核对表按内容呈现。
- 当次已备份旧版与生产库，仅重建应用。HTTPS 登录页、静态资源、健康检查和容器内隔离自称检查通过。账号、会话、消息、运行、Wiki 页及来源计数与备份时一致。当时 11 页有效，3 名审核员匹配，Wiki 已开启。这些数字是当次快照。未用真实账号新增对话，业务验收仍待完成。

### 下一次发布前

**12 月 20 日整改候选尚未放行。** 先核对工作区的 `docs/RELEASE_RECORD.md` 和 `docs/REMEDIATION_20261219.md`。部署材料缺失时先补齐受控版本。不要直接从混有未提交改动的开发目录打包。

1. 核对发布提交、锁文件、Dockerfile、生产编排、迁移与复制工具、镜像摘要及前端资源清单。编排与复制工具须实际包含在发布材料中。按候选记录在干净环境完成发布检查。
2. 对照候选代码与容器实际收到的配置。当前工作区的 `compose.production-pg.yml` 设置了 `WORKBENCH_TRUST_PROXY`，尚未显式传入 `WORKBENCH_TRUSTED_PROXY_IPS` 和 `WORKBENCH_REGISTRATION`。仅在 Compose 的项目 .env 中增加变量不能保证应用收到。候选生产注册缺省为 invite，代理缺省仅信任回环。按真实直连地址核对代理名单、HTTPS 转发、邀请或关闭注册、默认 member、管理员接管及独立审核名单。先在隔离环境走通登录与权限检查。示例 IP 和 Wiki 开关不得覆盖生产实值。
3. 涉及数据库结构、账号口令、停用状态或文件格式变化时，先验证旧数据迁移、恢复与回退兼容性。按整改台账完成受控补列和全量基线更新。未满足条件时停止，不能靠重建应用代替迁移。

### 生产定位与只读检查

以下命令在服务器 Bash 运行。进入 `/opt/leader-workbench/app`，核对服务器 .env 选择 `COMPOSE_FILE=compose.production-pg.yml` 和 `COMPOSE_PROJECT_NAME=leader-prod`。保留 .env、上级 pg-secrets、只读数据目录、Wiki 名单与报价校验配置以及 `leader-prod_pgdata` 卷。只输出必要的元数据。

```bash
cd /opt/leader-workbench/app || exit 1
docker compose config --services
docker compose ps
docker compose images
docker compose exec -T postgres pg_isready -U postgres -d leader_production
curl -fsS -H 'Host: jiaowu.luisclaw.cloud' http://127.0.0.1:13001/api/health
curl -fsS https://jiaowu.luisclaw.cloud/api/health
```

应看到 postgres 和 leader-workbench 两个服务。它们共享网络命名空间，宿主机回环 13001 转到应用 3001，端口映射显示在 postgres 服务下。数据库只监听共享命名空间内的回环 5432。直接用宿主机端口作为 Host 可能被拒绝。部署前按[数据库手册](ops/CLOUD_DATA_ACCESS.md)确认库和架构。

### 备份、更新与恢复

1. 记录现有应用镜像 ID、可恢复的镜像副本与对应配置、数据库容器 ID、备份位置及业务计数。按[数据库手册](ops/CLOUD_DATA_ACCESS.md)备份并核实可恢复性。保留旧版本及持久化文件。
2. **仅适用于已获发布授权、数据库健康且无需变更数据库服务的应用更新。** 将批准的构建内容同步至应用目录，保留服务器配置。核对构建产物与批准清单。仅重建应用，避免影响同机其他服务。

```bash
docker compose up -d --no-deps --build --wait leader-workbench
```

3. 重跑上述只读检查，核对数据库容器 ID、应用镜像、HTTPS 首页标题、实际引用的 JS、CSS 和小助手图片与发布清单。对照更新前后业务计数，正常写入导致的变化单独解释。通过授权的验收账号检查登录、逐轮依据、资料预览、记忆及审核权限，记录已完成项和未测项。健康接口成功不能替代登录与业务验收。
4. 若登录、权限、原文或数据检查失败，暂停放行。仅在结构、账号和文件格式兼容时，恢复留存的应用镜像和配套配置并重新核验。有数据风险时先冻结写入、保全增量，在独立目标恢复并核验后再决定切换。禁止删除卷或直接切回旧 SQLite。

### 迁移历史

2026-12-18 切换时的旧快照位于 `/opt/leader-workbench/pg-backups/live.sqlite` 和 `live.sqlite.dump`，旧代码在同目录 sqlite-app。这些文件不含切换后写入的数据。

首次导入使用 scripts/production-pg-copy.mjs，限离线迁移容器，NODE_ENV=migration、WORKBENCH_STORAGE=postgres-offline-copy、WORKBENCH_PG_SCHEMA=leader_live，挂载只读 /snapshot.sqlite 和 /run/secrets/workbench_pg，连接专用空库。参数 copy 仅新建架构，无参数只核验。生产应用使用 postgres-production，禁止复用测试连接。


<details>
<summary>历史 SQLite 单容器部署（已停用，不适用于现网）</summary>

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
docker exec -it leader-workbench node backend/dist/set-account-role.js <username> leader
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

</details>

## 账号准入和恢复 · 2026-12-20 开发变更

找回密码已取消，见[逐项验收清单](FEATURE_REVIEW.md)。其他操作以[整改台账 A01–A04](REMEDIATION_20261219.md)的前置条件和人工核验步骤为准。旧试用版的全员 Leader 开关不能用作生产授权依据。正式切换前核实精确代理 IP、邀请模式、管理员接管与独立审核名单。当前脚本仅供有权限的管理员在核实目标库和操作工单后使用。使用个人系统账号重新认证维护终端并复述目标账号。共享容器账号不能单独作为人员身份凭证，须配合堡垒机审计及双人复核。

| 经核实后执行的命令 | 行为 |
| --- | --- |
| `npm run account:access -- invite <账号>` 或 `revoke-invite <账号>` | 签发或撤销绑定账号的 24 小时邀请码 |
| `npm run account:access -- disable <账号>` | 停用、撤销会话和未用凭据 |
| `npm run account:set-role -- <账号> <member或leader>` | 经授权调整活跃账号持久角色，审核员另行授权 |

签发时禁止重定向输出、截屏、终端录制或将凭据复制进工单。禁止在命令行上传入密码或邀请码。核对账号事件和通知结果。切换及回退均须保留新版双读、停用和撤销能力。数据库结构扩展后重新建立并验证独立全量归档基线。