# Leader 智能体

Leader 智能体是面向公司分区负责人的 AI 工作台，帮助负责人结合公司制度、分区业务资料和以往经验做关键决策、指导团队，并跟进决定的落实。

## 当前阶段

打开 Leader 智能体即可通过对话体验教务问答、处理清单和带教示例。左侧提供新建对话和对话历史。当前工作台负责人也负责开发首版 Agent。[开发分工](docs/TEAM.md)

顶栏可分别收起左侧对话栏或右侧资料栏。拖动侧栏与对话之间的分隔线可调宽度。资料栏默认收起，从顶栏或回复引用打开后与对话并排显示。窗口太窄时，可横向滚动查看展开的侧栏。

`frontend/` 使用 React、TypeScript 和 Vite。`backend/` 使用 Node.js 24、TypeScript、Fastify 5 和 SQLite，提供会话、对话历史、流式回复、知识检索和纠错反馈。首版 Agent 在后端进程中运行，默认通过真实资料检索和确定性规则生成答复。咨询审核与预约试听是首条试用场景。[项目需求](docs/REQUIREMENTS.md)

默认启动无需模型服务或凭据。要联调模型，可在后端显式配置兼容 Chat Completions 的服务地址和模型 ID。[可选模型接入](docs/RUNBOOK.md#可选模型接入)

## 启动教务问答原型

使用 Node.js 24 和 npm。在仓库根目录打开 PowerShell，安装锁定的依赖并启动开发服务器。

```powershell
npm ci
npm run knowledge:seed
npm run dev
```

`knowledge:seed` 用于初始化演示资料。在浏览器打开 Vite 打印的地址，默认是 `http://127.0.0.1:5173/`。本地后端使用 `http://127.0.0.1:3001/`。运行 `npm run check` 检查 TypeScript，`npm run build` 构建项目，`npm test` 运行自动检查。配置和资料导入见[本地运行手册](docs/RUNBOOK.md)。

打开工作台后可以直接问「预约试听前要核对什么？」。也可以问「给我一份预约前核对表」，用「复制清单」带走空白字段。点击回复下方的引用，可以查看对应版本的原文。

## 项目文档

| 文档 | 查看内容 |
| --- | --- |
| [项目需求](docs/REQUIREMENTS.md) | 目标用户、产品能力、首期候选场景和验收标准 |
| [两人分工](docs/TEAM.md) | 工作台与 Agent 的职责边界、交接样例和协作方式 |
| [项目进度](docs/PROGRESS.md) | 当前状态、待确认事项、后续里程碑和验收记录 |
| [后端 API 与联调契约](docs/BACKEND_API.md) | 浏览器、业务后端和 Agent 的请求、事件、错误与资料导入格式 |
| [本地运行手册](docs/RUNBOOK.md) | 安装、启动、配置、资料导入与排障 |
| [开发 Agent 规则](AGENTS.md) | 开发工具参与项目时应遵守的改动范围、协作和验证要求 |

开始开发任务前，查阅项目进度和开发 Agent 规则。双方按同一份接口契约准备联调用例。
