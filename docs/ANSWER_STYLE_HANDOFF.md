# 答复写法问题交接：B02「两类审核」答复含糊、像在抛问题

给接手的 Agent。本文记录用户的反馈、已核实的事实、根因、我已做的改动、实测数据，以及尚未解决的问题。文中的判断都标明依据。未做的决策单独列在「未决事项」，没有替用户选。

时间：2026-12-07。仓库：`Leader-mind-Agent`（工作目录 `C:\Users\yiwu\Desktop\leader智能体`）。

---

## 1. 用户反馈

用户贴了对「咨询审核和公开课审核分别关注什么？」的一次答复（界面「办理步骤」卡片，序号由界面生成）：

> 1. 咨询审核：先了解学员的学习目标、已有基础和顾虑，记录已经说明过的课程信息以及还需要核实的事项；把学习意愿、对课程价值的认同、费用方面的顾虑作为沟通线索。具体的审核标准和审核权限，需要以适用校区确认的口径为准。
> 2. 公开课审核：与邀请、场次和预约相关，通常发生在从公开课咨询进入试听申请这一环节。
> 3. 两者之间的关系：现有访谈把咨询审核与公开课审核分开描述，但对于是否把它们作为两个独立步骤、分别由谁确认，各校区的现行口径仍待核实。
> 4. 办理时建议先确认所在校区的具体分工：咨询侧重点记录学习意愿、顾虑和待核实条件，公开课侧重点核对邀请、场次与预约信息，避免把两侧的记录混在一起。如果校区对两段审核的先后顺序有不同规定，就按该校区教务确认的流程执行。

用户的三点意见（原话要点）：

1. 第 3 点看不懂，像是在把问题抛给用户，不知道想干什么。
2. 如果是缺信息、补充后能得到更准确的答案，应该**直接追问用户**，而不是写成这样。
3. 第 4 点不清晰，希望改成类似清单的形式输出。

用户后来明确说：**不要改动方案，只负责描述问题和说明原因。** 他要把本文交给别的 Agent 处理。

---

## 2. 摘要

- 用户看到的第 3 点，**几乎是资料原文的逐字复制**。资料 `team-consultation-review#p3` 的标题是「公开课审核：与咨询审核之间的关系待确认」，正文是「访谈把咨询审核和公开课审核分开描述……各校区现行口径待核实。」（见第 5 节）
- 这个问题的答复来自**知识循环 `loop.ts`**，不是 `compose.ts`。循环的答复就是最终答复。
- 我改了两处提示词（`loop.ts`、`compose.ts`）并给 compose 加了追问字段。**实测同一份提示词下，输出不稳定**：有一次是干净的清单，随后一次又回到了原来的写法。靠提示词不能保证改好。
- **B02 验收用例本身奖励旧写法**：它要求答复里出现「校区……待核实/确认」，且不允许追问（`followUp: null`）。干净的清单答复反而判为失败，原样复制 p3 的答复判为通过。这是用户的新要求和验收标准之间的冲突，我没有改动用例。

---

## 3. 界面如何显示步骤（会影响提示词怎么写）

- 前端 `frontend/src/ExchangeView.tsx` 第 155–158 行：`answered` 类答复显示「办理步骤」标题，下面是 `<ol>`，**每一段 `steps` 都由界面加一个序号徽标**（`index + 1`）。
- `frontend/src/dialoguePresentation.ts` 第 32 行：复制文本时同样拼 `${index + 1}. ${step}`。
- 所以模型**不应该**在段落开头自己写「1.」「2.」，否则界面会出现双重序号，复制时变成「1. 1. xxx」。
- 我上一轮曾错误地让模型写序号（以为「1」「2」是模型输出的单独段落），已在本轮改回「不要自己写序号」。如果你看到旧的对话记录里有相反说法，以本文为准。

---

## 4. 答复是从哪条代码路径产生的

文件 `backend/src/agent/index.ts`：

| 行 | 内容 |
| --- | --- |
| 35 | `knowledgeLoopEnabled = Boolean(options.model && (options.catalog \|\| options.readDocument))` |
| 48–49 | 满足条件（有模型、启用循环、非社交、非 `direct`、非 `fixedBusiness`）时 `answer = await runKnowledgeLoop(...)` |
| 52 | `fallbackModel = loopFellBack ? undefined : options.model`，循环回退时回退路径不再用模型 |
| 53 | `usedKnowledgeLoop = answer !== undefined` |
| 109 | `if (fallbackModel && !usedKnowledgeLoop && !(knowledgeLoopEnabled && fixedBusiness) && shouldComposeBusinessAnswer(...))` 才调用 `composeBusinessAnswer` |

我用 `tsx` 单独算了 B02 两种问法的上下文：

```
咨询审核和公开课审核分别关注什么？   intent=method  scene=review_relation  guide=false  checklist=false  fixedBusiness=false
咨询审核和公开课审核各自是管什么的？ intent=method  scene=review_relation  guide=false  checklist=false  fixedBusiness=false
```

结论：B02 在启用循环时走 `runKnowledgeLoop`，**其答复不会再被 compose 处理**。`compose.ts` 在循环已启用的部署里，只有 `direct`（直接读附件的方法类答复）等少数情况会用到；没有启用循环时它才是主路径。因此用户看到的文字完全由 `loop.ts` 的提示词和模型决定。

> 更正：我之前在 `docs/ACCEPTANCE_RUN_2026-12-07.md` 里写过「循环答复还会经过 compose」，这是错的，已在该文档中更正。另外我之前在对话里说过「B02 因为意图不是 method 才没有走 compose」，也不对。意图确实是 `method`，没走 compose 是因为循环已经产出了答复。

---

## 5. 根因

### 5.1 资料原文本身就是「待确认」式表述（最直接的来源）

`team-consultation-review`（版本 `local-2026-12-02`），从 `.data/workbench.sqlite` 的 `knowledge_passages` 读出：

- **p1**「咨询审核：记录学习意愿、顾虑和待核实条件」：先了解学员学习目标、已有基础及顾虑，记录已经说明的课程信息和待核实事项。……具体审核标准、审核权限由适用校区确认。
- **p2**「预约试听：核实校区、形式与场次」
- **p3**「公开课审核：与咨询审核之间的关系待确认」：访谈把咨询审核和公开课审核分开描述，前者关注学习意愿和顾虑，后者关联邀请、场次和预约。**是否分为独立步骤、分别由谁确认，各校区现行口径待核实。**
- **p4**「试听交接……」
- **p5**「资料适用边界」：这份整理用于检索样例……

用户抱怨的第 3 点就是 p3 的标题加正文，几乎原样。第 1 点的「具体的审核标准和审核权限，需要以适用校区确认的口径为准」来自 p1。

### 5.2 循环倾向于逐字复制原文

`backend/src/agent/loop.ts` 第 213–216 行构造引用摘录：

```
quote: steps.find((step) => hit.text.includes(step)) ?? hit.text.trim().slice(0, maxExcerptLength)
```

即：答复段落如果是原文的逐字子串，就直接成为引用摘录；改写过的段落匹配不上，回落为原文前 1000 字。这使「原样复制」成为最省事、最稳妥的写法，模型也确实这么做。

### 5.3 提示词没有约束

改动前 `loop.ts` 的 `instructions`（第 69–76 行）只要求「title 写首行结论，paragraphs 写可直接复制的正文」，没有：清单格式、不要复述资料自身的元描述、资料没覆盖时如何处理、缺信息时追问。

### 5.4 验收用例 B02 与新要求冲突

`docs/business-acceptance-cases.json` 的 B02：

```json
"expectation": "咨询审核关注学习意愿和顾虑，公开课审核关联邀请和场次。是否分两步以及经办权按校区口径核实。",
"turns": [{
  "question": "咨询审核和公开课审核分别关注什么？",
  "alternateQuestion": "咨询审核和公开课审核各自是管什么的？",
  "kind": "answered",
  "followUp": null,
  "required": ["学习意愿", "顾虑", "邀请", "场次", "校区.{0,10}(?:待核实|确认)|(?:核实|查).{0,10}校区"],
  "sources": ["linked-team.consultation-review"],
  "sourceSection": "公开课审核.*咨询审核"
}]
```

- `required` 最后一项要求答复文本里出现「校区……待核实/确认」或「核实/查……校区」。`sourceSection` 要求引用的章节名匹配「公开课审核.*咨询审核」，这正是 p3 的标题。
- `followUp: null` 在脚本里（`scripts/evaluate-business.mjs` 第 164 行）的含义是「不应追问，实际有追问就判失败」。
- 脚本匹配的文本是 `[结论/标题, 正文, followUp]` 拼起来（第 154 行），所以追问里写校区也能满足 `required`，但同时会触发 `followUp === null` 的失败。
- 因此：**这条用例同时要求「有校区待核实的字样」和「不追问」**，与用户「缺信息就直接追问」的要求直接冲突。我没有改它。

### 5.5 `followUp` 通路本来就存在，只是提示词没引导

- `loop.ts` 第 200–201 行：`answer` 动作允许带 `followUp`（`readText(output.followUp, 400)`，只要求非空时合法；`clarify` 动作必须带）。结果对象第 218 行起包含 `followUp`。
- 前端 `ExchangeView.tsx` 第 173–179 行：`answered` 类答复带 `followUp` 时，在答复下面显示「还需确认」小节。
- 所以「直接追问」在后端校验和前端显示上都已经支持，缺的是让模型使用它的指令。

---

## 6. 我做的改动（均未提交）

### 6.1 `backend/src/agent/loop.ts`（第 73 行附近）

在 `answer` 的说明后追加了一段：

> 正文多于一点时写成清单：每项单独一段，不要自己写序号或项目符号，界面会自动编号；每项先写要做的事，再写要核对的要点，不超过 6 项。正文不写资料本身的描述（如「访谈把…分开描述」）、不写「待核实」「待确认」「以…为准」等把判断交给用户自查的句子；资料没有覆盖的部分直接不写。资料能回答，但缺少的校区或形式会改变办理方式时，可在 answer 中同时填 followUp，提出一个具体问题。

### 6.2 `backend/src/agent/compose.ts`

- `composeSchema` 增加 `followUp: { type: ['string', 'null'] }` 并加入 `required`（严格结构化输出要求所有字段必填）。
- `verifyComposition`：只要求有 `title`、`paragraphs`；`followUp` 可缺省、为 `null` 或不超过 200 字的字符串；其他字段仍然报错。
- 结果里 `followUp = 模型给的 followUp ?? 草稿原有 followUp`；`followUp` 也要通过「脱敏资料提示/来源提示」检查。
- `instructions` 增加：清单格式、不自己写序号、不照搬资料元描述、不写待核实类句子、缺关键信息用 `followUp` 追问。
- **注意**：见第 4 节，这个文件在启用循环的部署里很少被走到，所以对用户看到的 B02 答复基本没有影响。

### 6.3 测试

- `backend/test/agent.test.ts`：compose 的 schema 断言更新（第 52–58 行附近），以及第 152 行字段列表。
- `backend/test/agent-dialogue.test.ts` 第 178 行：字段列表加 `followUp`。
- `backend/test/output-mode-guardrails.test.ts`：新增一条「组织答复可带一个追问」测试。
- 结果：`npm test` 124 项通过；`npm run check` 通过。
- **没有测试覆盖 `loop.ts` 的这段新提示词**，提示词内容无法用单元测试验证，只能靠实机验收。

---

## 7. 实测数据（deepseek-flash，经 `http://127.0.0.1:5173`，3001 后端已加载对应代码）

| 编号 | 说明 | 结果 | B02 答复形态 |
| --- | --- | --- | --- |
| r3 | 只改了 compose，未改 loop | 10/10 题 | 旧写法：标题「公开课审核：与咨询审核之间的关系待确认」+ 复制 p3 |
| r4 | 改了 loop 提示词（含让模型写序号的版本） | 9/10 题，B02 失败 | **清单**，三项，无「待核实」；因缺「校区…确认」判失败，且没有追问 |
| r5 | 改正为「不要自己写序号」后第一次 | 10/10 题 | 又回到旧写法（与 r3 相同），因含「校区…待核实」判通过 |
| r5-alt（`--alternate` 换问法） | 同上 | 8/10 题 | B02：`INVALID_AGENT_RESULT`；B08：缺「支付记录」 |

r4 的 B02 答复（干净版）：

```
标题：咨询审核看学习意愿与顾虑，公开课审核看邀请、场次和预约
1. 咨询审核先了解学员的学习目标、已有基础和顾虑，记录已经说明的课程信息，以及后续需要核实的事项。
2. 公开课审核重点关联邀请、场次和预约，确认学员是否进入对应的公开课安排。
3. 两项工作衔接时，把已约的试听形式与时段、已答复的问题、尚未核实的事项和负责岗位写清楚，便于后续交接。
```

r5 的 B02 答复（旧写法，原样复制 p3）：

```
标题：公开课审核：与咨询审核之间的关系待确认
访谈把咨询审核和公开课审核分开描述，前者关注学习意愿和顾虑，后者关联邀请、场次和预约。
是否分为独立步骤、分别由谁确认，各校区现行口径待核实。
```

结论：提示词相同、输出不同；**同一版提示词既出现过干净清单，也出现过原样复制。** 只跑一轮看不出稳定性，r4 和 r5 相差的只是我对序号一句话的改动，不足以解释输出变化，更像是模型随机性。

原始输出文件（均在 `.data/`，已被 git 忽略）：

- `acceptance-2026-12-07-r3-flash.txt`
- `acceptance-2026-12-07-r4-flash.txt`
- `acceptance-2026-12-07-r5-flash.txt`
- `acceptance-2026-12-07-r5-flash-alt.txt`
- 更早的 `acceptance-2026-12-07-r2-*.txt`（改动前基线）

---

## 8. 未解决的问题与未决事项

1. **B02 用例与「直接追问」冲突**（5.4）。要在以下方向之间做决定，我没有替用户选：
   - 修改用例：允许追问校区，并放宽或移除「校区……待核实」字样的要求；
   - 保持用例不动：答复里保留一句简短的「校区具体分工以教务确认为准」，但不写成「关系待确认」这种元描述，也不追问；
   - 其他方案。
   用户已表示这一步不由我决定。
2. **提示词不可靠**（第 7 节）。如果一定要让输出稳定，需要非提示词手段，例如：
   - 对循环答复做确定性后处理或校验（拒绝/改写含元描述句子的段落）；
   - 修改资料 p3、p5 等本身写成「待核实」的段落，使其作为可答复内容更清晰；
   - 把「资料没覆盖、需要校区信息」建模成固定的追问规则，而不是靠模型自己判断。
   这些都没有做。
3. **`INVALID_AGENT_RESULT` 间歇性失败仍在**：r5-alt 的 B02 再次出现。`app.ts` 第 164 行把 `cause`（形如 `loop:xxx`）写进 `app.log.warn`，但**这个日志只在 3001 进程的标准输出里**，我读不到，所以具体是哪条校验拒绝的仍未确认。可疑位置：
   - `loop.ts` 第 169 行 `loop:visible_text_notice`（正文、标题、补问里出现底部提示语）；
   - `loop.ts` 第 267 行 `loop:model_output_after_observe`（模型在拿到观察原文后的终止轮返回了非完整 JSON；`docs/PROGRESS.md` 的记录里已有人确认这是 Flash 的间歇问题）。
   需要有人用日志重定向重启 3001 并复跑，才能确认。
4. **新提示词加大了结构化输出的复杂度**，未验证是否增加了 `INVALID_AGENT_RESULT` 的频率，需要多轮对比。
5. **B08 换问法时缺「支付记录」**（r5-alt）：这是内容覆盖问题，与本次的措辞问题无关，未处理。

---

## 9. 复现与环境

- 前端 `5173`（Vite，代理 `/api` 到 `3001`），后端 `3001`（`tsx watch`，修改源码会自动重启，进程起始时间可用来确认是否已加载新代码）。
- 现在需要登录。验收脚本需要环境变量 `WORKBENCH_EVAL_USERNAME` 和 `WORKBENCH_EVAL_PASSWORD`。我在本地数据库里注册了一个仅用于验收的账号：用户名 `eval-review-1207`。密码没有写入任何文件，需要时请自己注册新的验收账号。
- 运行：

```powershell
$env:WORKBENCH_EVAL_USERNAME = '<验收账号>'
$env:WORKBENCH_EVAL_PASSWORD = '<验收密码>'
node scripts/evaluate-business.mjs --base http://127.0.0.1:5173 --model deepseek-flash --verbose
node scripts/evaluate-business.mjs --base http://127.0.0.1:5173 --model deepseek-flash --alternate --verbose
```

- 验证提示词是否生效至少要多轮运行，并分别看 B02 的标题和正文，不要只看通过数。

---

## 10. 当前工作区状态（未提交）

与本问题相关：

- `backend/src/agent/loop.ts`、`backend/src/agent/compose.ts`
- `backend/test/agent-dialogue.test.ts`、`backend/test/agent.test.ts`、`backend/test/output-mode-guardrails.test.ts`

与本问题无关，但同在工作区（登录页改动，别混在一起提交）：

- `frontend/src/AccountGate.tsx`、`frontend/src/account.css`
- `frontend/public/login-artwork.jpg`（由 `frontend/src/assets/` 用 `git mv` 移来）

文档（未跟踪）：`docs/ACCEPTANCE_RUN_2026-12-07.md`（已更正）、`docs/LLM_CALL_REVIEW.md`、`docs/ANSWER_USABILITY_HANDOFF.md`（不是我写的）、本文。
