# Leader-mind-Agent 开发工作流

> 状态：已定稿（2026-12-13）  
> 适用仓库：`Leader-mind-Agent/`（配套阅读根目录 [AGENTS.md](../AGENTS.md) 与 `docs/` 四件套：[OVERVIEW.md](OVERVIEW.md)、[ARCHITECTURE.md](ARCHITECTURE.md)、[DECISIONS.md](DECISIONS.md)、[PROGRESS.md](PROGRESS.md)）

## 前提与角色分工

中间由 **Kiro** 负责拍板和关键转接，不要求全自动无人值守；Kiro 不写代码，专注业务判断、方案拍板与最终验收。

| 角色 | 职责定位 |
| --- | --- |
| **Kiro（负责人）** | 筛选需求、参与方案拍板、批准开工、做最终业务验收与提交/推送决策 |
| **Grok（工作流助手 / 项目助手）** | 整理会议纪要与需求清单、编写独立业务验收题、用 Grok Build (`grok`) 跑业务测试并核对证据；**不主动改代码** |
| **Gemini / Antigravity** | 按 `design-first-dev` 与 Kiro 一起定方案、代调只读 Codex 审方案并结合审阅意见优化定稿、获批后代调 Codex CLI 实施并做宿主工程初检与文档同步 |
| **Codex CLI** | 只读审阅方案（挑风险、缺口与验收盲区）；获批后按定稿任务单写代码并跑通工程自动化检查 |

---

## 任务分级（避免小活走重流程）

- **完整流程（9 步）**：适用于新增功能模块、改动数据库/共享 API 契约、涉及会议业务口径变更或跨模块重构。
- **轻量流程（4 步）**：适用于局部 Bug 修复、纯技术优化或小范围调整。跳过第 1、3、5 步，直接走：`Kiro + Antigravity 定简短方案 → Codex CLI 实施（因未审方案，开工前先复述目标确认） → 跑自动化回归 → Kiro 验收与隔离提交`。

---

## 完整工作流（9 步闭环）

### 1. 会议信息 → 需求清单（Grok）
- Kiro 将腾讯会议链接或逐字稿交给 Grok。
- Grok 整理为 `01-requirements.md`：每条写清会上依据，无依据的标为「待确认」。
- **Kiro 决策**：挑出本次要做的切片需求，带入第 2 步。

### 2. 方案设计（Kiro + Antigravity）
- 按 `design-first-dev` 工作流先读 `docs/` 四件套，再一起收敛一页纸 **6 层架构设计单**，落盘为 `02-plan.md`。
- `02-plan.md` **即后续的任务单底稿**，写清：目标、接口与数据改动、允许/禁止触碰路径（含无关未提交文件清单与护栏测试红线）、失败降级方案、完成判定与验收样本。

### 3. Codex 只读审方案（Antigravity 代调）
- Antigravity 使用只读模式调用 Codex CLI 审阅 `02-plan.md`，产出直接落盘为 `03-codex-review.md`。
- Codex 只审不改，输出：它理解的目标、潜在风险与缺口、建议补充的边界/验收点。

### 4. 联合修订与开工拍板（Kiro + Antigravity）
- Antigravity 结合 `03-codex-review.md` 的意见，在对话中与 Kiro 一起逐项判断采纳或驳回，优化并定稿 `02-plan.md`。
- 如需大幅改动方案，可再调一次只读 Codex 复审；确认无误后，由 **Kiro 拍板「可以开工」**。

### 5. 准备独立业务验收题（Grok）
- 方案定稿后，Grok 对照会议纪要、`01-requirements.md` 和定稿 `02-plan.md`，编写独立验收题 `04-acceptance-cases.md`（每题写清期望结果与依据，无依据标「待确认」）。
- 不再由 Grok 二次转写技术任务单，避免技术细节衰减。

### 6. 写代码与工程初检（Codex CLI 实施 + Antigravity 宿主复核）
- 获 Kiro 拍板后，Antigravity 直接调用 Codex CLI 按定稿 `02-plan.md` 实施：
  - **已走过第 3 步审阅的完整任务**：直接一次执行到底，无需二次停顿复述；
  - **跳过第 3 步的轻量任务**：开工前先复述目标确认无偏差再改码。
- Codex 交付时必须附上：改动文件清单、`git status --short`、`git diff --stat`、明确确认未触碰禁止清单且未削弱护栏测试（如 `backend/test/output-mode-guardrails.test.ts`），以及工程四项检查结果（`npm run check`、`npm run build`、`npm test`、`node --import tsx --test frontend/test/decision-workbench.test.ts`）。
- **不执行 `git commit` / `git push`**；Antigravity 作为宿主独立复核 diff 边界与工程检查通过后，交接给第 7 步。

### 7. 业务实测（Grok）
- Grok 使用 Grok Build (`grok`) 按 `04-acceptance-cases.md` 逐题执行实测，只客观记录实际输出与现场证据。

### 8. 核对结果（Grok）
- Grok 对照验收题输出 `05-test-report.md`，列出通过、失败与未跑到的项。
- 失败项写清现象和可能原因，明确区分：**代码问题** / **资料缺口** / **口径未定**。
- 证据不足的一律标为「无法判定」，不计为通过。

### 9. Kiro 最终验收与收尾
- **不通过**：代码问题交回第 6 步由 Codex 修复后重走测试与核对；方案本身问题退回第 2 步重定。
- **通过**：
  1. 同步更新项目 `docs/` 四件套（`PROGRESS.md` 必更，涉及架构/契约/红线时同步 `OVERVIEW.md`、`ARCHITECTURE.md`、`DECISIONS.md`）；
  2. 由 Kiro 决定是否本地提交与推送；本地提交统一使用 `git commit --only -- <显式文件列表>` 隔离提交，严禁混入工作区其他未提交文件。

---

## 贯穿全程的约定

### 1. 过程文件存放规范
每轮任务在 `docs/workflows/YYYY-MM-DD-<切片短名>/` 下建独立目录，按固定编号落盘，转接时直接传文件路径，不靠口头复述：

```text
docs/workflows/YYYY-MM-DD-<切片短名>/
├── 01-requirements.md      # Grok：会议需求清单
├── 02-plan.md              # Kiro + Antigravity：定稿方案 / 任务单
├── 03-codex-review.md      # Codex：只读审阅意见
├── 04-acceptance-cases.md  # Grok：独立业务验收题
└── 05-test-report.md       # Grok：实测输出与核对结论
```

`docs/workflows/` 由 Git 忽略。最终结论写入项目概览、架构地图、共识日志与项目进度。已结束的任务可按原目录名保存为本机 ZIP，逐文件核对内容后再回收展开目录。回查时将压缩包解压到 `docs/workflows/`，包内已包含日期目录。

### 2. 本机 Codex CLI 与模型配置约定
- 默认使用本机最新 `codex`（当前 PATH 中已验证 `codex-cli 0.177.4` 可正常调用 `gpt-6.3-astra`），日常调用直接沿用 `~/.codex/config.toml` 的默认模型与推理强度，不硬编码旧路径或旧型号；特殊场景再通过 CLI 参数临时覆盖。
- 修改 `~/.codex/config.toml` 等本机全局配置前，必须先征得 Kiro 确认。

### 3. 安全与协作红线
- Grok 不主动修改业务代码；任何写入仓库、提交、推送、修改本机配置或对外发送动作前须确认。
- Slack / ductor 暂不接入，后续有跨端看进度需求时再评估。
