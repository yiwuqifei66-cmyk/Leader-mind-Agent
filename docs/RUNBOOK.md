# Leader 智能体本地运行手册

## 启动与停止

从仓库根目录打开 PowerShell，使用 Node.js 24 和 npm 安装锁定的依赖，启动工作台和后端。

```powershell
npm ci
npm run knowledge:seed
npm run dev
```

浏览器打开 `http://127.0.0.1:5173/`，后端默认在 `http://127.0.0.1:3001/` 提供 API。开发时由前端代理 API 请求。在启动进程的 PowerShell 窗口按 `Ctrl+C` 停止。

## 本地配置

| 环境变量 | 用途 |
| --- | --- |
| `WORKBENCH_DB_PATH` | 指定 SQLite 文件位置，默认使用仓库根目录的 `.data/workbench.sqlite`。开发与测试可使用不同路径。 |
| `WORKBENCH_AGENT_TOKEN` | 供 Agent 服务调用内部知识接口。未配置时不开放该接口，本地模拟 Agent 仍可运行。 |

环境变量在启动后端前设置。令牌由调用双方保管，避免写入项目文档、浏览器配置或 Git。

## 导入教务资料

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
- 本地开发库由一个后端实例使用。备份时先停止后端并确认资料导入已经结束，再复制 SQLite 数据文件。恢复时将配置指向恢复副本，再重启并核对原有对话与引用。
