# Leader 智能体试用说明

代码在 GitHub 上。这份压缩包只补知识库，里面没有账号、对话记录和模型密钥。按下面的顺序做，做完就能在浏览器里注册并提问。

仓库地址：https://github.com/yiwuqifei66-cmyk/Leader-mind-Agent.git

克隆时如果提示找不到仓库或要求登录，把你的 GitHub 用户名发过来，需要先被加为协作者。

## 1. 安装

需要 Git 和 Node.js 24。

- Git：https://git-scm.com/download/win
- Node.js 24：https://nodejs.org/

安装后新开一个 PowerShell，确认版本号以 `v24` 开头：

```powershell
node -v
npm -v
```

## 2. 下载项目

选一个你放项目的文件夹，例如桌面。在那里打开 PowerShell：

```powershell
git clone https://github.com/yiwuqifei66-cmyk/Leader-mind-Agent.git
cd Leader-mind-Agent
npm ci
```

`npm ci` 会安装锁定的依赖，需要联网，第一次可能要几分钟。

## 3. 放入知识库

在项目里建立目录，把压缩包中的 `knowledge` 文件夹放进去。放好后应能看到这一层：

`Leader-mind-Agent\.data\knowledge-trial\knowledge\`

下面有 `2026-12-06` 和 `team-snapshot-2026-12-07` 两个文件夹。仍在项目根目录执行：

```powershell
New-Item -ItemType Directory -Force -Path .data\knowledge-trial | Out-Null
```

然后把压缩包里的 `knowledge` 文件夹复制到刚建好的 `.data\knowledge-trial` 里。

## 4. 导入

继续在项目根目录执行。第一条导入仓库自带的 3 份演示资料，第二条导入压缩包里的 59 份资料。

```powershell
npm run knowledge:seed
$files = Get-ChildItem -Path .data\knowledge-trial\knowledge -Recurse -Filter *.md
npm run knowledge:import -- $files.FullName
```

成功时每份资料打印一行「已导入」。如果打印「已存在版本，跳过」或「已存在资料，跳过」，说明这份已经导入过，不用重做。终端里的 `ExperimentalWarning` 可以忽略。

## 5. 配置模型

不配置也能打开工作台。输入框里会是「本地规则」，可以试清单和审核类问题。朋友圈文案、短信成稿需要你自己的 DeepSeek Key。

在项目里新建文件 `.data\model.env`，用记事本保存为 UTF-8，内容换成你自己的 Key：

```dotenv
WORKBENCH_MODEL_PROVIDER=deepseek
WORKBENCH_MODEL_API_KEY=你的 DeepSeek Key
```

这个文件只留在你自己的电脑上，不要发回给别人，也不要提交到 Git。

## 6. 启动

```powershell
npm run dev
```

浏览器打开 http://127.0.0.1:5173/ 。页面上点「自助注册」，用你自己的用户名和密码。注册后进入工作台。

配了 DeepSeek 时，输入框旁选 **DeepSeek Flash**。没配就保持 **本地规则**。

可以先问这几句：

1. 预约试听前要核对什么？
2. 咨询审核和公开课审核分别关注什么？
3. 家长说不知道学了以后效果怎么样，我下一句怎么回？给我一句能直接发的。
4. 帮我写一条转介绍的朋友圈文案。

第 4 句需要 DeepSeek。它会先查朋友圈资料，并追问学员素材。补一句真实可用的例子再发送，例如：学员最初不敢开口，老师带着把句子说完整，后来能自己说一段，这条突出转介绍口测。

答复里的「复制文案」或「复制清单」可以把正文带走。点引用可以看原文。这些资料标记为待核样例，办理时以教务确认的现行口径为准。不要用它判断某个真实学员现在有没有约上、退费办到哪一步。

用完后回到运行 `npm run dev` 的窗口，按 `Ctrl+C` 停止。

## 遇到问题时

- `node -v` 不是 v24：安装 Node.js 24 后重新打开 PowerShell。
- 页面打不开：看 `npm run dev` 的输出。前端地址以终端打印的为准，后端是 http://127.0.0.1:3001/ 。如果提示端口被占用，先关掉上次没停掉的窗口。
- 导入报「没有找到」或文件数为 0：回到第 3 步，确认 `.data\knowledge-trial\knowledge` 下面有两个日期文件夹。
- 配了 Key 仍提示回复生成失败：确认 `.data\model.env` 是 UTF-8，Key 没有多余空格，保存后重新执行 `npm run dev`。本机如果已经设置了 `HTTPS_PROXY`，启动前再执行 `$env:NODE_USE_ENV_PROXY = '1'`。
