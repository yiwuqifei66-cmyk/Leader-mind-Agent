# Leader 智能体当前范围

依据 [项目需求](REQUIREMENTS.md)、[教务需求清单](ACADEMIC_AFFAIRS_REQUIREMENTS.md)、[知识缺口](KNOWLEDGE_GAPS.md) 与仓库现状整理。用于多窗口协作时收束范围；变更时同步 [共识日志](DECISIONS.md) 与 [项目进度](PROGRESS.md)。

## 本仓库

- 正式代码与文档仓库为本机 `Leader-mind-Agent/`，对应 GitHub 个人仓库 [yiwuqifei66-cmyk/Leader-mind-Agent](https://github.com/yiwuqifei66-cmyk/Leader-mind-Agent)。
- 远程默认分支为 `main`。接手前先看本机 `git status` 与 [项目进度](PROGRESS.md) 文首。

## 本期在做

- 面向分区负责人的教务工作台：对话问答、处理清单、带教示例、版本化原文引用。
- 首条试用场景：咨询审核与预约试听（含补问、适用范围、资料不足与核实指引）。
- 本机知识库与可选的团队知识快照（只读挂载）：目录、搜索、引用预览。
- 本机账号开放自助注册。聊天、个人资料和长期记忆按账号隔离。验证原浏览器会话后，可在注册时确认接续旧记录。组织与分区授权的业务验收另排。
- 可选模型接入（本机配置密钥）；默认仍可走本地规则答复。

## 本期不做或只给核实方向

- 不在本窗开发旁路 monorepo（如 `Leaderagent` / `Leaderagent-frontend-pr` / `knoedele10/Leaderagent`）的产品代码，除非用户书面把该旁路改动写进本窗切片。
- 不接入真实业务库之前，不回答具体学员档案、某单退款进度、是否已约上、是否到账等实时状态；只说明应到何处核实。
- 不把待核样例写成已确认的正式制度结论。
- 不自动推送远程、不发送对外消息、不改正式资料发布状态，除非用户对本窗明确授权。
- 录音、视频、批量业务原件入库、业务系统写回：后续评估，不在默认切片内。

## 与旁路知识快照的关系

- 本地联调可按 [运行手册](RUNBOOK.md) 只读挂载团队预览库（文档记录为 47 份样例、110 个片段，均为待核）。
- 快照是依赖，不是本仓库的开发目标。缺口与补齐标准见 [知识缺口](KNOWLEDGE_GAPS.md)。
- 从其他项目学到的切段或引用质量经验，落地时只改本仓库约定与实现，并记入共识与进度。

## 文档阅读顺序（新窗口）

`SCOPE.md` → `PROGRESS.md` 文首 → `DECISIONS.md` → `../AGENTS.md` → 任务相关的 `BACKEND_API.md` / `RUNBOOK.md` / `AGENT_ARCHITECTURE.local.md`（本机）。
