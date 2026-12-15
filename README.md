# Claude Web

在终端里用 Claude Code，阅读体验差、长回复难翻、代码块看不清。这个工具把同一个 CLI 的对话搬到网页上：

- **左边**：`~/.claude/projects` 里所有历史会话，按项目分组，点开就能看，还能**接着聊**。列表自动刷新——网页里聊完一轮、别的标签页、甚至终端里的 `claude` 有更新都会同步；打开着的历史会话内容也会跟着外部更新实时刷新。
- **中间**：聊天界面。流式逐字输出、完整 Markdown（GFM 表格/引用/列表）、**shiki 语法高亮**（VS Code 同款引擎）、可折叠的思考过程。
- **主题**：暗色 Tokyo Night / 亮色双主题，顶栏一键切换并记忆选择。
- **工具调用**：读文件、改代码、跑命令都会以卡片形式出现在对话里，展开能看到输入参数和真实输出；**Edit / Write / MultiEdit 直接渲染 diff**，一眼看清改了什么。
- 远程新对话默认使用**人工审批**。Claude Code 需要你确认时，可以在手机或电脑上核对操作，点「允许本次」或「拒绝」。
- **右边没有**：没有云端、没有账号体系。纯本机，只监听 `127.0.0.1`。

---

## 快速开始

1. 装好 [Node.js](https://nodejs.org)（推荐与 CI 一致的 24.x）和 Claude Code CLI（`claude` 命令能跑、已登录）。
2. 首次运行装依赖并构建前端：`npm install && npm run build`
3. 启动：

| 系统 | 怎么启动 |
|---|---|
| Windows | 双击 **`start.cmd`**（首次运行会自动装依赖 + 构建） |
| macOS | 双击 **`start.command`**（首次先在终端执行一次 `chmod +x start.command`） |
| Linux | `sh start.sh` |

4. 浏览器自动打开 `http://127.0.0.1:7788/?token=...`（**token 由服务端生成并自动拼进 URL**）。点欢迎页的「选择工作目录」或侧栏的 **＋**，填上项目目录，开始聊。

命令行启动（可选参数）：

```bash
npm start                              # 默认 7788 端口，自动开浏览器
node server/index.js --port 8080       # 换端口
node server/index.js --open false      # 不自动开浏览器（远程环境用）
node server/index.js --claude /usr/local/bin/claude   # 手动指定 CLI 路径
node server/index.js --token mytoken   # 手动指定访问令牌（也可 CLAUDE_WEB_TOKEN 环境变量）
node server/index.js --idle-timeout 30 # 空闲 30 分钟后挂起 claude 进程（默认 15，0 = 不挂起）
node server/index.js --host 0.0.0.0    # 监听局域网（公网请用 --tunnel）
node server/index.js --tunnel          # 公网访问：Cloudflare 快速隧道（默认）
node server/index.js --tunnel localtunnel   # 备选隧道（首次访问有验证页，偶发抖动）
npm run doctor                         # 环境自检：claude 路径 / 版本 / 转录目录
```

### 远程访问（公网）

`--tunnel` 会在启动时拉起 [Cloudflare 快速隧道](https://developers.cloudflare.com/cloudflare-one/connections/connect-apps/)（需先 `brew install cloudflared` 或对应平台安装），日志里会打印公网地址：

```
[claude-web] 🌐 公网地址 → https://xxx-yyy.trycloudflare.com
[claude-web] ⚠️  公网地址不带令牌；打开后需输入登录密码（见上方 token/你设置的 --password），请勿转发
```

在任何设备的浏览器打开这个链接并输入密码登录，就能用上本机的 Claude Code——聊天、流式输出、工具卡片全部可用（实时通道走 WebSocket，隧道/代理兼容性好）。注意：

- **地址每次启动随机变化**；要固定地址需要自己的域名 + Cloudflare named tunnel
- ⚠️ **拿到访问权=可操作本机项目**（全自动模式下等同 shell），只在自己设备上打开，别转发
- 隧道只是传输层，API 鉴权一样不少；未登录或无有效令牌一律 401

> 关闭窗口 / `Ctrl+C` 即停止服务；Claude 子进程会一起退出。

### 在远程设备上选择工作目录

使用 `--tunnel` 或 `--secure-remote` 启动后，在手机或另一台电脑上点「新建对话」→「浏览…」。这里看到的是**运行 Claude Web 的电脑**上的文件夹。本机模式仍会打开系统选择窗口。

1. 默认从「桌面」「文稿」或「启动项目」进入。「启动项目」是启动服务时所在的目录。不存在的入口会跳过，指向同一目录的入口只显示一次。
2. 点文件夹进入下一级，也可以点路径中的目录名返回。筛选框只查当前层，每次最多显示 100 项。列表不显示普通文件、以点开头的子目录或符号链接。
3. 点「选择当前目录」把路径填回弹窗，检查后再点「开始」。点「取消」会保留之前填写的路径。

想只展示自己常用的项目，可以在启动时多次指定 `--browse-root`。下面的命令会用两个自选入口**替换**默认列表。

```bash
node server/index.js --tunnel --browse-root "$HOME/Code" --browse-root "$HOME/Desktop/学习项目"
```

这个设置只控制「浏览」里能看到的范围。手动输入路径、最近目录和 Claude Code 自身的文件访问权限都不受它限制。

### 关于访问令牌与远程安全

**本机模式**（默认）：启动时生成随机 token，自动拼进打开的浏览器 URL，所有 API 校验。

**远程模式**（`--tunnel`）时自动开启加固：

- **密码登录**：公网地址不带 token，打开后弹登录框；密码 = `--password` 指定的值（未指定时 = 日志里的 token）。登录成功发 HttpOnly 会话 Cookie（7 天），token 不出现在浏览器历史/转发里
- **登录限流**：同一 IP 连续 5 次失败锁 60 秒
- 使用 `--tunnel` 或 `--secure-remote` 时，新对话默认选择人工审批。网页隐藏「全自动」，服务端将旧客户端传来的全自动请求按人工审批处理，同时忽略额外参数。启动时显式开启 `--allow-remote-bypass` 仍可选全自动。
- **安全响应头**：Referrer-Policy / X-Frame-Options / nosniff
- **审计日志**：登录尝试与每条消息都记录在 `~/.claude-web/audit.jsonl`

客户端 IP 只从明确配置的本机代理读取：`--tunnel` 自动信任 Cloudflare 头，
`--tunnel localtunnel` 使用 XFF 的最右非空地址。普通直连默认忽略转发头。
自建本机反代可加 `--trust-proxy loopback`；只有入口确实经过 Cloudflare 时才用
`--trust-proxy cloudflare`（优先读取 `CF-Connecting-IP`）。反代必须覆盖 XFF 或追加
它看到的客户端地址，多层代理需在最后一层规范化；非回环连接始终不信任这些头。
`--trust-proxy none` 可禁用代理头信任；代理设置与 `--secure-remote` 权限加固是独立选项。

即便如此，这仍是**个人自用级别**的防护，不要把公网地址发给不信任的人。

### 开发模式

```bash
npm run dev       # 服务端(7788) + Vite 热更新(5173，/api 自动代理) 并行
npm -w web run lint  # 用 oxlint 检查前端代码
npm run build     # 构建前端到 web/dist（生产模式由服务端直接 serve）
npm test          # e2e 测试：mock CLI，不消耗 API（鉴权/限流/WS/进程重启/增量转录/空闲回收等 100+ 项）
# 构建后可用本机 Chrome 跑浏览器回归
node dev/cdp-perm.js          # 权限切换、桌面和手机审批、本机与远程目录选择
node dev/cdp-send-guard.js    # 置顶与收藏、Markdown 下载、全文搜索、图文重试、回执核对、断线恢复和会话切换
node dev/cdp-render-guard.js  # 渲染容错、图片、上下文用量与手机布局
```

### 持续集成（CI）

推送到 `main`、创建或更新拉取请求（PR）时，GitHub Actions 会运行 [CI 工作流](.github/workflows/ci.yml)。也可以在 [Actions → CI](https://github.com/HongxuLiu0227/claude-web/actions/workflows/ci.yml) 点击 **Run workflow** 手动运行。

每次运行使用一台临时 Ubuntu 机器和 Node.js 24。先用 `npm ci` 按锁文件安装依赖，再依次运行上面的 lint、构建、`npm test` 和三组无头 Chrome 测试。浏览器打开的是刚构建的页面。测试使用模拟 CLI 和临时数据，无需 Claude 账号或 API 密钥，也不会启动公网隧道。

如果检查失败，在 **Actions → CI** 里点开对应记录，展开 **Build and test** 中标红的步骤查看日志。修复后再次推送即可复测。CI 只检查代码，不会部署服务。

---

## 和终端里用有什么区别

| | 终端里的 `claude` | 这个网页 |
|---|---|---|
| 对话内容 | 终端文本 | 流式 Markdown、shiki 代码高亮、可折叠思考过程 |
| 工具调用 | 紧凑打印 | 独立卡片，Edit/Write 直接看 diff |
| 历史会话 | `/resume` 翻列表 | 侧栏按项目分组，可搜索标题、路径和消息正文，点击结果直接定位 |
| 权限确认 | 交互式弹窗 | 顶栏切换模式，人工审批时可在输入框上方逐项确认 |
| 换个目录 | `cd` 再启动 | 新建对话时选目录 |

**会话是同一份。** 网页里聊的内容同样写进 `~/.claude/projects/<项目>/<sessionId>.jsonl`，所以在网页里开的历史会话可以接着聊，在终端里 `claude --resume <id>` 也能接着聊。

### 搜索历史消息

打开侧栏，默认选中的「会话」按标题和项目路径搜索。点「消息」即可在历史正文里查找同一个关键词。选择「收藏」可以把搜索范围缩小到已收藏的会话。

- 输入连续文字即可查找，英文忽略大小写，`[ ]`、`.` 等符号按原文匹配。搜索范围包括你和 Claude 已保存的消息正文及代码块，跳过思考过程、工具输入输出、图片和系统通知。
- 结果按会话更新时间从新到旧排列，同一会话内最近的消息在前。每条消息只显示一次，每页最多 30 条。点击结果可跳到对应消息，点「回到底部」恢复跟随最新回复。
- 搜索以已保存的 Markdown 原文为准。遇到格式标记或浏览器不支持文字高亮时，仍会标出整条消息。如果翻页期间会话发生变动，点结果列表上方的刷新按钮可重新搜索。

搜索在运行 Claude Web 的电脑上完成。服务端只返回匹配片段和定位信息，点击后才读取会话。首次搜索会读取本地转录，历史较多时可能需要一些时间。搜索缓存只在内存中保留，空闲一分钟后释放。

### 置顶和收藏

打开侧栏，点会话右侧的「…」。手机上先点左上角的会话列表按钮。

- **置顶会话**会移到列表顶部，显示所属项目，最近置顶的排在最前。取消置顶后，会话按更新时间回到原项目分组。
- **收藏会话**会添加星标。点搜索框下方的「收藏」可只看收藏，仍可按标题或项目路径搜索。切回「全部」会保留搜索词。
- 两个标记彼此独立。比如，你可以收藏一组学习笔记，只把今天要看的那一条置顶。

连接同一台 Claude Web 服务的设备共享标记。服务端将标记单独保存在 `~/.claude-web/session-flags.json`，不会改动 Claude 的转录文件。改名和继续聊天都会保留标记，通过网页删除会话时会清理标记。移动或替换转录文件后需要重新标记。

### 导出 Markdown

在侧栏切到「会话」，点目标会话右侧的「…」→「导出 Markdown」。先预览内容和文件名，再点「下载 .md」保存到当前设备。也可以点「复制全文」粘贴到笔记里。如果浏览器不支持直接复制，点「全选正文」后用系统菜单拷贝。

- 文件以会话标题命名，按「你」和「Claude」分段，保留正文里的列表、链接和代码块。图片附件显示为 `[图片已省略]`，思考过程、工具调用及结果、系统提示和未发送草稿不会写入文件。
- 预览展示打开弹窗时已保存的消息。若回复仍在生成，等它结束后重新打开导出窗口即可获取完整内容。
- 导出不切换当前会话，不修改转录文件，服务端也不另存副本。正文和代码中的个人信息会原样保留，分享前请检查。

### 会话和附件

- **手机输入**时回车换行，点「发送」发出消息。电脑上按 Enter 发送，Shift+Enter 换行。首次使用可以先写消息再选目录，选好后草稿会保留，确认后再发送。
- **阅读长回复**时，停在底部会跟随新内容。向上翻阅可暂停跟随，点输入栏的「回到底部」恢复跟随。
- **释放后台进程**会保留对话记录。等旧进程退出后，再发消息就能恢复。手机上点顶栏的「更多操作」可以找到释放、主题、设置和退出登录。
- **删除会话**会删除本机对应的转录文件。若不同项目中出现相同 ID 的副本，或文件名与记录 ID 不一致，页面会暂停该记录的操作，避免误删。若无法确认后台进程已经退出，记录也会保留。
- 粘贴、拖入或选择图片后，等处理完成再发送。单条最多 6 张，图片编码和文字等字段合计不能超过 32 MiB。超限会保留草稿和附件。
- 上下文用量按主模型窗口计算。没有匹配的窗口数据时，页面用「约」标明估算值。

### 消息发送失败怎么办

- **未发送**：服务端明确拒绝时，原文和图片会回到输入框。如果你已经开始写下一条，原消息会单独保留。等会话空闲后点「重新发送」，沿用原图文，使用点击时的权限和模型。也可以编辑恢复的草稿后点「发送」。
- **发送状态待确认**：网络中断时，页面会先向服务端核对这一次发送的编号。恢复网络后也可点「检查发送状态」。已受理的消息不会再次投递，确认未受理才可重试。Claude 已经开始执行、后来报错的任务不会自动重跑。
- **回执已失效**：请先查看会话记录，确认 Claude 是否已经执行。服务端只在内存中保存最近一批回执（最多 4096 条），重启或换批后无法核对旧编号。回执不保存原文和图片。

草稿和重试记录只保存在当前页面，刷新或关闭页面会丢失。使用中登录过期时，可以在原页面重新登录，不会自动重发。

---

## 权限模式（重要）

顶栏选择的权限模式从下一条消息生效。要调整新对话的默认值，打开「设置」中的「默认权限模式」。同一浏览器的本机与远程偏好分开保存。

| 选项 | 行为 | 适用 |
|---|---|---|
| **人工审批**（远程默认） | Claude Code 请求确认时暂停，逐项允许或拒绝 | 希望先查看命令或改动 |
| **全自动**（本机初始值） | 跳过常规权限询问 | 自己本机、信任的仓库 |
| 自动改文件 | 改文件自动放行，需要确认的命令会被拒绝 | 谨慎一点 |
| 默认（受限） | 大部分工具会被自动拒绝 | 只想让它读代码 |
| 只读规划 | 只出方案不动手 | 讲解、评审 |

⚠️ **全自动等于 `--dangerously-skip-permissions` 的风险**：Claude 真的会执行命令、改文件。请只在自己机器上用。

### 如何审批一次操作

1. 看到「等待审批」时，先核对工作目录。命令会显示原文，文件编辑会显示路径和替换前后的内容。可展开「完整参数」检查细节。有多个待办时，用箭头逐项查看。
2. 点「允许本次」只授权眼前这一次调用，不增加长期规则。「拒绝」会把决定交给 Claude Code，它可能继续回答或提出另一个请求。要结束整轮，点「停止」。
3. 离开当前会话后，可从侧栏的「待审批」回到原对话。断线时不会自动同意。重新连接同一个服务后，仍在等待的请求会再次显示。两个设备操作同一请求时，只接受最先到达的有效决定。

**哪些操作会询问？** 由本机 Claude Code 按已有权限规则决定。已放行的读操作等可能直接执行，已禁止的操作也可能直接被拒绝。审批卡仅处理工具授权，需要你填写答案的提问暂时通过普通聊天进行。人工审批模式会忽略「额外参数」，包括本机模式下保存的参数。

审批只保存在当前进程内存中。停止、释放进程、服务重启或 CLI 撤销请求后，旧卡片不再有效。更新旧版时请运行 `npm run build`，重启服务并刷新页面，以便前后端都支持审批。此功能用 Claude Code 2.1.318 验证过，若 CLI 不识别审批参数，请升级 CLI。

---

## 工作原理

```
浏览器 (WebSocket) ⇄ server/ (Express) ⇄ claude -p --input-format stream-json --output-format stream-json
                    │
                    └── 读 ~/.claude/projects/**.jsonl 做历史列表与回放（fs.watch 监听变化）
```

1. 服务端用 `spawn` 起一个**常驻**的 `claude` 子进程，`stdin` 喂用户消息（JSON 行），`stdout` 读事件流。
2. `--include-partial-messages` 让 CLI 吐出逐字增量，界面才有打字机效果。
3. 服务端把事件通过 **WebSocket** 推给浏览器（兼容隧道/代理；早期版本用 SSE，被 Cloudflare 缓冲后迁移）；前端按 `content_block_*` 事件组装文本/思考/工具卡片。
4. 收到 CLI 的 `init` 事件后，服务端把临时 ID 和正式会话 ID 关联到同一进程。切换页面或设备时会接回该进程，进程已退出时才用 `--resume <id>` 恢复。
5. **空闲回收**：15 分钟（可调）没活动的会话自动挂起子进程，下次发消息用 `--resume` 无痕接回，不丢上下文。
6. 中文经 stdin 时统一转成 `\uXXXX` 转义（Windows 控制台按 GBK 解码 stdin，直接写 UTF-8 会乱码）。
7. 人工审批使用 `--permission-mode manual --permission-prompt-tool stdio`。服务端接收 CLI 的 `can_use_tool` 请求，随 WebSocket 会话状态推送待办。浏览器向 `POST /api/approval` 提交会话编号、审批编号和选择，服务端用原输入应答原进程。
8. 聊天与审批使用相同的访问令牌或登录会话。登录到同一个服务的设备都可以对待办作出决定。

---

## 常见问题

**发消息后一直"生成中"，最后冒出一句 401？**
Claude Code 自己的凭据过期了，和本工具无关。先单独跑一次 `claude` 确认能正常回复；
检查 `~/.claude/settings.json` 里的 `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_BASE_URL` 是否有效。

**页面提示"访问令牌无效"？**
token 每次启动随机生成。用日志里打印的最新 URL 重新打开页面即可（或重启服务后刷新）。

**提示找不到 claude？**
先跑 `npm run doctor` 看自检，它会告诉你试过哪些路径、claude 能不能调起来。
也可以用 `--claude` 指定路径，或设置环境变量 `CLAUDE_EXE`。

**端口被占用？**
`node server/index.js --port 8090`。

**历史列表是空的？**
列表读的是 `~/.claude/projects`。如果从没用终端版聊过，那就是空的，新建对话即可。
注意 Claude Code 默认只保留 30 天内的转录（`cleanupPeriodDays`），更早的会被它自己清掉。

**停止按钮做了什么？**
先发一个 `interrupt` 控制请求（让本轮优雅结束），2.5 秒内没结束才强制杀进程；
强杀之后的下一句话会用 `--resume` 把会话接回来。

**能不能多开？**
可以，多个标签页连同一个会话会共享事件流；不同标签页各开各的对话互不影响。

---

## 放到 GitHub 上给别人用

可以，仓库里没有任何本机私有信息：不包含凭据、不包含 `~/.claude` 的数据、也没有硬编码路径。
别人克隆后只要有 Node 18+ 和已登录的 Claude Code CLI，跑 `npm install && npm run build && npm start` 就能用。

几点要注意：

- **凭据不共享**。每个人用自己的 `~/.claude`（登录态 / `ANTHROPIC_AUTH_TOKEN`），
  工具只是读本机这份配置。别把自己的 `~/.claude/settings.json` 提交进仓库。
- **不要暴露到公网**。服务只监听 `127.0.0.1`，token 只防本机攻击面，不构成公网鉴权。
  要给局域网用请自行加反代和鉴权，风险自负。
- `dev/` 里是开发自测脚本（mock CLI、e2e 测试、CDP 截图），不影响运行。

---

## 文件结构

```
claude-web/
├─ server/                 服务端（Node.js + Express）
│  ├─ index.js                路由 / 静态服务 / WS upgrade / 自检 / 启动
│  ├─ claude.js               claude 进程管理：spawn / resume / 空闲回收 / interrupt
│  ├─ approvals.js            当前进程的工具审批、单次决策和撤销
│  ├─ folders.js              远程工作目录入口、分层浏览与选择
│  ├─ transcripts.js          jsonl 转录解析 + fs.watch 变更监听
│  ├─ session-flags.js        按转录文件标识保存置顶和收藏
│  ├─ search.js               消息搜索请求和后台线程管理
│  ├─ search-worker.js        转录读取、正文匹配和文本缓存
│  ├─ export.js               生成会话 Markdown 和下载文件名
│  ├─ channel.js              两条 WebSocket 通道（聊天事件 / 列表刷新）
│  ├─ tunnel.js               公网隧道（cloudflared / localtunnel）
│  ├─ auth.js                 访问令牌 / 会话 Cookie / 登录限流 / Origin 校验
│  ├─ audit.js                审计日志（~/.claude-web/audit.jsonl）
│  └─ config.js               启动参数与常量
├─ web/                    前端（React 19 + TypeScript + Vite + Tailwind + shadcn/ui）
│  ├─ src/components/         Sidebar / ChatView / ToolCard(diff) / Markdown(shiki) / Composer / TopBar / 弹窗
│  ├─ src/lib/                zustand store / WS 流式组装 / API client / shiki 懒加载
│  └─ vite.config.ts          dev 代理 /api → 7788
├─ dev/                    mock CLI、e2e 测试、CDP 截图脚本（不影响运行）
├─ start.cmd / start.command / start.sh   三平台一键启动（首次自动 install + build）
├─ LICENSE                 MIT
└─ .gitignore
```

`dev/` 里不是运行必需的，删掉不影响使用。
