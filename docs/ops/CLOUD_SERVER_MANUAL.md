# 云服务器配置查看与运维手册

> 2026-12-18 工作台及数据库部署方式已更新，涉及工作台的旧单容器操作以[生产手册](../RUNBOOK.md#生产-postgresql-17)为准。

本手册用于日常查看云服务器的硬件资源、Docker 容器、Nginx 反代、HTTPS 证书与运行日志，并汇总「教务智能体（Leader-mind-Agent）」线上维护的常用安全操作。

> 安全红线：本手册**不含任何密码、私钥或 API Key**。线上密钥文件（`/opt/leader-workbench/data/model.env`）与本机数据库配置（`connection.env`）均严禁提交 Git、截屏外发或贴入群聊。

---

## 一、服务器与线上服务总览

| 项目 | 线上实际配置 |
| --- | --- |
| 云服务器 | Ubuntu x86_64（腾讯云），公网 IP `43.153.133.122`，约 3.6 GiB 内存 + 2 GiB Swap，69G 磁盘 |
| 教务智能体公网网址 | `https://jiaowu.luisclaw.cloud`（DNS 托管在腾讯云 DNSPod） |
| 宿主机反代 | Nginx（监听公网 `80` / IPv4 `443`；配置位于 `/etc/nginx/sites-available/jiaowu.luisclaw.cloud`） |
| HTTPS 证书 | Let's Encrypt（Certbot 自动续期，证书位于 `/etc/letsencrypt/live/jiaowu.luisclaw.cloud/`） |
| 应用与数据库 | Compose 项目 `leader-prod`，服务 `leader-workbench` 和 `postgres` 共享网络命名空间。应用限额 512 MiB，宿主机回环 13001 映射到应用 3001 |
| 应用代码目录 | `/opt/leader-workbench/app`，服务器 .env 选用 `compose.production-pg.yml` |
| 数据与配置 | 生产 PostgreSQL 17 使用 `leader-prod_pgdata`。data 目录只读挂载，保留 model.env、上级 pg-secrets 和服务器 .env |
| 同机其他核心服务 | `leader-rag-dev-postgres`（预留 PostgreSQL 17 + pgvector，仅监听 `127.0.0.1:15432`）、`wb.luisclaw.cloud`、`xinghe-*`、`mailu-*` 等（**严禁误操作**） |

---

## 二、如何连接云服务器（本机 Windows PowerShell）

### 方式 1：进入服务器交互终端
```powershell
ssh -F "C:\Users\yiwu\Desktop\leader智能体\output\leader-rag-dev-db\ssh-config" -o ClearAllForwardings=yes leader-rag-dev
```
- 走本机已授权的 SSH 公钥，无需输入密码。
- **必加 `-o ClearAllForwardings=yes`**：避免触发 `ssh-config` 里的数据库 `15432` 端口转发冲突。
- 看到 `root@VM-0-8-ubuntu:~#` 即已登录，看完输入 `exit` 退出。

### 方式 2：不进终端，单行一键做全量只读体检
直接在本机 PowerShell 复制运行，3 秒打印服务器资源、容器、Nginx、证书与教务服务健康状态：

```powershell
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8NoBom; $OutputEncoding = $utf8NoBom
$sshCfg = "C:\Users\yiwu\Desktop\leader智能体\output\leader-rag-dev-db\ssh-config"

$script = @'
echo "=== 1. 系统与负载 ==="
uname -sr && uptime && nproc
echo "=== 2. 内存与磁盘 ==="
free -h && df -h /
echo "=== 3. Docker 容器状态 ==="
docker ps --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
echo "=== 4. 容器实时资源占用 ==="
docker stats --no-stream --format "table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}"
echo "=== 5. 教务智能体健康与服务状态 ==="
curl -sS -m 5 https://jiaowu.luisclaw.cloud/api/health; echo ""
cd /opt/leader-workbench/app || exit 1
docker compose ps
echo "=== 6. 证书状态 ==="
certbot certificates --cert-name jiaowu.luisclaw.cloud 2>&1 | grep -E "Certificate Name|Domains|Expiry Date"
'@

($script -replace "`r`n", "`n") | ssh -F $sshCfg -o ClearAllForwardings=yes -o ConnectTimeout=10 leader-rag-dev bash -s
```

---

## 三、登录服务器后的 6 类只读查看命令

以下全部为**只读命令**，可放心执行。

### 1. 硬件、内存、磁盘与系统负载
```bash
lscpu | head -n 15     # CPU 型号与核数
free -h                # 内存与 Swap 使用量
df -h                  # 各磁盘分区剩余空间
uptime                 # 运行时长与 1/5/15 分钟系统负载
```

### 2. Docker 容器与资源占用
```bash
docker ps --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"   # 运行中的全部容器
docker ps -a --filter name=leader-                                # 仅看 Leader 相关容器
docker stats --no-stream                                          # 每个容器当前 CPU 与内存占用
docker inspect leader-workbench --format '{{json .HostConfig.Memory}}'  # 核对内存限额（536870912 = 512 MiB）
```

### 3. 教务智能体配置与运行日志
```bash
cd /opt/leader-workbench/app || exit 1
docker compose config --services
docker compose ps
docker compose images
docker compose logs --tail 50 leader-workbench
curl -fsS -H "Host: jiaowu.luisclaw.cloud" http://127.0.0.1:13001/api/health
```

### 4. Nginx 网站配置与报错日志
```bash
ls -la /etc/nginx/sites-enabled/                         # 看服务器托管的所有站点
cat /etc/nginx/sites-available/jiaowu.luisclaw.cloud     # 看教务站点反代、SSE 关缓冲与 443 配置
nginx -t                                                 # 校验全部 Nginx 配置语法（不改配置、不重启）
tail -n 50 /var/log/nginx/error.log                      # 看最近 50 行 Nginx 报错
tail -n 30 /var/log/nginx/access.log                     # 看最近访问记录
```

### 5. HTTPS 证书与自动续期状态
```bash
certbot certificates                 # 查看所有域名证书及到期日
systemctl list-timers | grep certbot # 确认自动续期定时任务处于开启状态
certbot renew --dry-run              # 演练自动续期（不改动现行证书）
```

### 6. 网络监听端口与系统服务
```bash
ss -tlnp                             # 查看全部 TCP 监听端口及对应进程（区分 127.0.0.1 本机与 0.0.0.0 公网）
systemctl status nginx --no-pager    # 查看 Nginx 服务状态
systemctl status docker --no-pager   # 查看 Docker 引擎状态
```

---

## 四、常用安全运维操作（写操作，执行前先确认）

| 场景 | 服务器执行命令 | 说明 |
| --- | --- | --- |
| 重启应用 | 在应用目录执行 `docker compose restart leader-workbench` | 仅重启现有应用，配置变更须重新创建容器 |
| 更新应用 | 按[生产部署与恢复](../RUNBOOK.md#生产-postgresql-17)执行 | 先完成备份与兼容性核对，保留 PostgreSQL 服务和卷 |
| 注册与授权 | 核对已部署版本及其账号工具 | 角色和审核名单分别核实，禁止套用历史全员 Leader 开关 |
| **安全重载 Nginx** | `nginx -t && systemctl reload nginx` | **必须先 `nginx -t` 通过再 reload**；注意本机 IPv6 443 被 Tailscale 占用，站点仅写 `listen 443 ssl;` 勿写 `listen [::]:443` |

---

## 五、常见问题排查速查表

| 现象 | 第一步查什么 | 常见原因 |
| --- | --- | --- |
| 浏览器打开 `502 Bad Gateway` | `docker ps --filter name=leader-workbench` 与 `docker logs --tail 50 leader-workbench` | 容器未启动或崩溃重启中 |
| 打开页面提示证书不匹配或 HTTPS 打不开 | `tail -n 20 /var/log/nginx/error.log` 与 `certbot certificates` | Nginx 配置中误含 `listen [::]:443` 与 Tailscale 冲突导致 reload 失败，或证书未生效 |
| 上传协议原件报 `413` | `grep client_max_body_size /etc/nginx/sites-available/jiaowu.luisclaw.cloud` | Nginx 上传上限需保持 `25m`（支持 20 MiB 原件） |
| AI 回复不逐字流式出来、卡很久突然全出 | `grep proxy_buffering /etc/nginx/sites-available/jiaowu.luisclaw.cloud` | 必须保持 `proxy_buffering off;` 与 `proxy_read_timeout 300s;` |
| 服务器卡顿或容器被 OOM 杀掉 | `free -h` 与 `docker stats --no-stream` | 同机其他容器吃满内存；核对总可用内存与 `leader-workbench` 512m 限额 |

---

## 六、相关手册索引

- 生产 PostgreSQL 只读检查、备份恢复、反馈导出和开发库区别：见 [云端数据库访问与导出手册](CLOUD_DATA_ACCESS.md)
- 本地开发、模型配置、知识导入与部署流程：见 [运行手册](../RUNBOOK.md)
- 发给非开发老师的使用说明：见 [老师试用说明](TRIAL_ACCESS.md)
