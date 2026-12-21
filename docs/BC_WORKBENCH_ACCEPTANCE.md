# B+C 工作台本地验收记录

2026-12-19，基于 ea00d2d 和当时工作区已有界面修改。开发与本地联调完成，尚未上线，业务验收待办。没有调整后端、共享契约或正式资料。

## 接入范围

| 页面 | 本轮改动 | 主要路径（frontend/src 下） |
| --- | --- | --- |
| 共用布局 | 保留导航、账号、审核、已保存宽度与主题。历史和依据优先为正文留出约 680 px，空间不足时改用抽屉。正文和输入框上限 1040 px。 | App.tsx、workbenchPreferences.ts、styles.css、main.tsx |
| 问答 | 以对话、消息、运行和回答标识选择本轮。旧轮可回看，切换轮次重新加载原文。保留加载助手、复制、反馈和引用。 | answerSelection.ts、ExchangeView.tsx、ReferenceDrawer.tsx、answer-context.css |
| 知识库 | 分类、搜索、列表与卡片、资料原文同屏阅读，窄屏使用对话框。校验资料 ID 和版本。 | KnowledgeWorkspace.tsx、knowledge-workspace.css |
| 记忆 | 已记住与待确认分组、来源、编辑、删除、候选确认和忽略，支持按需展开历史与粘贴提炼。 | MemoryWorkspace.tsx、MemoryOverview.tsx、memory-workspace.css |

## 检查记录

- Node 24.14.0。执行 `npm --prefix frontend run check`、`node --import tsx --test --test-reporter=tap frontend/test/*.test.ts`、`npm --prefix frontend run build -- --outDir ../bc.local/build-1797690572531`、`git diff --check`。类型、构建和差异检查通过，37 项测试全部通过。构建有 lucide-react 的 use client 指令警告。独立输出未替换原 dist。
- 新增 frontend/test 下的 answer-selection、answer-context、knowledge-workspace、memory-workspace 四个测试文件，共 13 项。
- 本机 127.0.0.1 端口 4329，使用项目 createApp、SQLite 内存库、隔离账号、脱敏夹具和本地规则。Chromium 在 1920、1440、1280、768、390、320 px 检查三页，覆盖浅色、深色、减少动画、Esc、侧栏收放和跨页草稿。修复 320 和 390 px 长问题挤出关闭按钮，复测无横向溢出。
- 隔离接口联调覆盖逐轮依据与原文返回、问候后回看旧轮、真实上传、长文件名、资料切换、清除筛选、焦点恢复、宽屏转窄屏、记忆修改、取消删除、本人确认与粘贴提炼。截图仅存本机 bc.local，demo.png、knowledge1440.png、memory1440.png 为三页代表图。
- 浏览器拦截部分请求模拟了改期两轮澄清、询问是否替换草稿、原文延迟与拒绝访问、候选忽略和确认、失败任务重试及空库。仅验证界面响应，未证明真实模型生成或权限策略。重连、失败和资料版本校验另有前端单测。

## 验收边界与回退

目前仅展示已有引用、附件条件、待补充项及澄清选项。跨轮通用事实摘要和推荐问题缺少稳定接口，未自行推断。偏好示例仅作通用说明。尚未使用真实模型、生产 PostgreSQL 与正式账号做本轮验收。

保留原有 21 项暂存及其他工作区改动。本轮未提交。撤回时仅移除本次新增组件、样式和测试，并在已有文件按变更块撤回对应接入，避免整文件覆盖原有界面调整。停止本机隔离服务后内存测试数据失效。
