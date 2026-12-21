# 教务智能体发布交付记录

候选状态为未放行。每次候选版本复制此表至受控工单，记录核验人、日期和证据位置。不得粘贴密码、环境文件、真实原件或令牌。

| 项目 | 本次处理及放行条件 |
| --- | --- |
| 源码范围 | 原基线 ea00d2d。原有生产入口、运行配置、工作台页面与文档整理分属不同改动。需各负责人逐项确认后再组合，不用线上记录推定本地文件已部署 |
| 必须入版 | 生产编排 compose.production-pg.yml、复制工具 scripts/production-pg-copy.mjs、数据库迁移、启动入口、无敏感配置示例、依赖锁、Dockerfile 和手册。前两项在起点未跟踪 |
| 构建 | 在干净检出以 Node 24 执行 `npm ci`、`npm run release:check`、`node scripts/release-manifest.mjs`。保留提交、锁摘要、前端文件摘要、测试计数、Node 与 npm 版本。输入检查不授予发布许可 |
| 镜像 | 由发布负责人补齐构建命令、不可变镜像完整摘要、架构及签名验证记录。核对容器内前端文件与清单 |
| 配置 | 确认配置版本、数据库结构与迁移版本、备份位置索引。生产要求 HTTPS，代理精确名单，默认 member，邀请或关闭注册，审核员名单独立。知识页、自动审核、模型及搜索逐项记录实际值 |
| 恢复 | 核对上一可用镜像摘要及配置、双读口令与停用状态兼容性。结构变化后新建全量基线，隔离恢复后验收登录、权限、原件、索引、引用，记录恢复点、耗时和复核人 |
| 停止条件 | 任何权限错误、回退版本无法识别新版账号状态或文件、引用失效未阻断、缺少备份或未通过完整检查时暂停放行。由发布负责人冻结写入，使用验证过的兼容版本，独立目标恢复核验后再切换 |
| 业务签字 | 教务负责人逐条核实业务差异，指定教师确认合成场景和上线前验收结果。尚未执行 |

## 无敏感值的配置示例

以下仅展示开关，具体连接参数和凭据由部署环境提供。代理地址是文档示例，需按实际直连来源替换。

```ini
NODE_ENV=production
WORKBENCH_STORAGE=postgres-production
WORKBENCH_PG_SCHEMA=leader_live
WORKBENCH_REGISTRATION=invite
WORKBENCH_DEFAULT_ROLE=member
WORKBENCH_TRUST_PROXY=true
WORKBENCH_TRUSTED_PROXY_IPS=192.0.2.10
WORKBENCH_WIKI_ENABLED=false
WORKBENCH_WIKI_AUTO_REVIEW=false
WORKBENCH_WEB_SEARCH_ENABLED=false
```
