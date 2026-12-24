# Claude Web

在电脑或手机浏览器里使用 **Claude Code、Codex CLI 或 Antigravity CLI**。每次新建对话时可以选择工具。命令执行和文件修改都在运行 CLI 的主机上完成。

- **聊天** · 发送文字和图片，实时查看回复、代码高亮和文件改动。
- **会话** · 按项目折叠列表，置顶或收藏会话，搜索历史消息，导出 Markdown。
- **审批** · 查看待执行的命令或文件改动，选择「允许本次」或「拒绝」。

## 1. 首次准备

在运行 CLI 的电脑（**主机**）上完成安装。手机或另一台电脑只需浏览器。

安装 [Node.js](https://nodejs.org/zh-cn/download)（推荐 24.x）和 [Git](https://git-scm.com/downloads/)。打开终端（Windows 可用 PowerShell），确认以下命令能显示版本号。

```bash
node -v
npm -v
git --version
```

再安装下表中的**至少一个**工具。按对应的启动命令在终端完成登录，发一句「你好」，确认能收到回复后退出。网页沿用主机上各 CLI 的登录状态。

| 工具与安装说明 | 启动命令 | 所需接口 |
| --- | --- | --- |
| [Claude Code](https://code.claude.com/docs/zh-CN/quickstart) | `claude` | `claude --version`，支持 stream-json |
| [Codex CLI](https://developers.openai.com/codex/cli/) | `codex` | [`codex app-server --help`](https://developers.openai.com/codex/app-server/) |
| [Antigravity CLI](https://antigravity.google/docs/getting-started/?tab=cli) | `agy` | [`agy acp --help`](https://antigravity.google/docs/cli/acp/) |

## 2. 下载并构建 Claude Web

在准备存放 Claude Web 的文件夹里打开终端，下载仓库并进入项目目录。已经下载或解压过源码的用户可以跳过这两行。

```bash
git clone https://github.com/HongxuLiu0227/claude-web.git
cd claude-web
```

确认当前文件夹里有 `package.json`、`server` 和 `web`。在这里安装依赖，再构建网页。等第一条命令成功后再运行第二条。

```bash
npm ci
npm run build
```

构建成功后会生成 `web/dist`。后续启动命令都在 **Claude Web 根目录**运行，要处理的项目稍后在网页里选。可运行 `npm run doctor` 检查三个 CLI 的检测路径和版本。

## 3. 选择一种启动方式

### 只在主机上使用

```bash
npm start
```

终端出现 `ready → http://127.0.0.1:7788` 后，浏览器会自动打开。保持终端运行，直接进入第 4 步。

如果没有自动打开，手动访问 [http://127.0.0.1:7788](http://127.0.0.1:7788)。如果页面要求登录，默认密码是本次启动时终端里 `token` 后面的那串字符。

### 从手机或另一台电脑访问

两台设备无需连接同一个 Wi-Fi。首次使用时，在主机上安装 [cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/)。macOS 已安装 Homebrew 的用户可运行 `brew install cloudflared`。

运行 `cloudflared --version`，确认能看到版本号。如果主机已经在运行 Claude Web，先在原终端按 `Ctrl+C` 停止服务。然后在 Claude Web 根目录**任选一种方式启动**。

**使用默认密码**时，直接运行下面的命令。

```bash
node server/index.js --tunnel
```

**自设密码**时，把引号内的文字换成自己的密码，保留引号。这个参数只对本次启动生效，下次想沿用同一密码，仍需带上 `--password`。

```bash
node server/index.js --tunnel --password '请换成自己的长密码'
```

<details>
<summary>也可以用环境变量 CLAUDE_WEB_PASSWORD 设置密码</summary>

直接写在命令里的密码可能保留在终端历史中。macOS 和 Linux 用户可在 Bash 或 Zsh 中复制运行下面整段命令，看到提示后输入密码并按回车。输入时屏幕不会显示字符。

```bash
(
  printf '请输入登录密码 > '
  read -rs CLAUDE_WEB_PASSWORD
  echo
  export CLAUDE_WEB_PASSWORD
  node server/index.js --tunnel
)
```

如果同时设置了 `--password` 和 `CLAUDE_WEB_PASSWORD`，以 `--password` 为准。

</details>

等终端显示「公网地址」。下面是示例，实际地址和令牌以你的终端为准。

```text
[claude-web] ready → http://127.0.0.1:7788
[claude-web] token: <本次访问令牌>
[claude-web] 🌐 公网地址 → https://xxxx.trycloudflare.com
```

1. 在手机或另一台电脑的浏览器打开 **「公网地址」那一行的 HTTPS 链接**。`127.0.0.1` 只用于主机本地访问。
2. 在「输入密码」窗口填入**自设密码**，点「登录」。如果没有自设密码，就填终端里 `token` 后的那串字符。

> 远程登录后可以操作主机上的项目。请勿分享地址、密码或令牌。使用期间保持主机唤醒、联网，启动服务的终端也要保持运行。

## 4. 开始第一次对话

1. 在欢迎页点 **「选择工作目录」**，或点侧栏右上角的「＋」。手机上可点左上角的「☰」打开侧栏。在新建对话窗口选择 Claude、Codex 或 Antigravity。
2. 点 **「浏览…」**。本机直接选文件夹。远程可从「桌面」「文稿」或「启动项目」逐层进入，点「选择当前目录」。也可以手动输入主机上的完整路径。核对路径后点「开始」。
3. 在顶栏确认**权限模式**。Codex 和 Antigravity 默认「人工审批」。Claude 本机首次使用默认「全自动」，可以直接执行命令和修改文件，建议先选「人工审批」。远程新对话默认「人工审批」。
4. 输入「请介绍这个项目的目录结构，先不要修改文件」。电脑按 Enter 发送，Shift+Enter 换行。手机回车换行，点 **「发送」** 发出。
5. 如果出现 **「等待审批」**，先核对工作目录和具体操作，再点「允许本次」或「拒绝」。

### 模型、权限与历史

- **选择模型和思考强度**时，点击顶栏的目录或设置按钮，先选模型，再选该模型支持的思考强度。保存后从下一条消息生效，可以继续原会话。切换模型会将强度重置为「CLI 默认」。保留默认值时，由 CLI 决定实际模型和强度。
- **模型列表**来自主机上的 CLI，查询本身不会发送聊天消息。可手动填写模型 ID。部分旧版 Claude 会显示常用别名，实际可用范围取决于版本和账号。如果模型没有可选档位，强度选择会停用。
- **剩余额度**可在顶栏点击「额度」查看。按 CLI 展示不同周期、模型组、剩余比例或次数和重置时间。能确认当前模型组时，顶栏显示适用周期中最低的剩余比例。上下文占用量和本次会话费用单独显示。
- 额度来自主机登录的账号，登录网页的设备均可查看。Antigravity 使用 [agy usage --json](https://antigravity.google/docs/cli/commands/usage/)（1.5.22 起，API 密钥登录不支持），Codex 通过 [app-server](https://learn.chatgpt.com/docs/app-server) 查询，Claude Code 读取使用量报告，必要时显示最近 15 分钟内对话返回的限额信息。CLI 未提供数字时不会估算。查询不会发送聊天消息，服务端合并并发请求，普通查询缓存 1 分钟，手动刷新最短间隔 10 秒。
- **切换工具**需要新建对话。浏览器按 CLI 分别保存模型、思考强度和默认权限，远程与本机的偏好也分开保存。额外启动参数只适用于 Claude。
- **人工审批**只展示 CLI 主动请求确认的操作。Codex 使用只读沙箱并按需请求批准，选择「工作区写入」可在沙箱内改文件和执行命令。Antigravity 使用默认审批模式，主机上已配置的权限规则仍然生效。「规划模式」遵循 agy 的规则。网页只提供单次授权，不授予持久权限。
- **继续网页对话**时，展开侧栏的项目文件夹并点击标题。服务重启后会用对应 CLI 的原会话 ID 续聊。Claude 直接读取原有的项目记录。
- **导入终端对话**时，先选 Codex 或 Antigravity 和原工作目录，再点「终端会话」。首次导入只复制对话文字，省略旧图片和工具明细。已导入的会话会打开现有网页记录。网页记录保存在 `~/.claude-web/sessions/`，包含后续从网页发送的消息、图片和工具输出。终端后续的改动不会实时同步到网页副本。删除网页副本会保留这两个 CLI 的原生记录。

## 5. 停止与下次启动

- 网页里的「停止」只结束当前回复。要关闭整个服务和公网隧道，在主机终端按 `Ctrl+C`。只关浏览器标签页，服务仍会运行。
- 下次在 Claude Web 目录打开终端，本机运行 `npm start`，远程按第 3 步选择密码并启动。无需重新下载或构建。远程访问请使用新生成的地址和本次登录密码。
- 也可以用脚本在本机启动。macOS 首次在终端运行 `chmod +x start.command`，以后双击 `start.command`。Windows 双击 `start.cmd`，Linux 运行 `sh start.sh`。
- 更新源码后，先停止服务，重新运行 `npm ci` 和 `npm run build`，再按上面的方式启动。

## 常见问题

| 遇到的情况 | 怎么处理 |
| --- | --- |
| 找不到 `package.json` | 确认终端当前位于 Claude Web 根目录，可以看到 `server` 和 `web` 文件夹。 |
| 找不到某个 CLI 或发消息没有回复 | 运行 `npm run doctor`，再单独启动该 CLI 检查登录和所需接口。安装或更新 CLI 后请重启网页服务。 |
| 端口已被占用（`EADDRINUSE`） | 停掉之前启动的服务，或用 `node server/index.js --port 8090` 换端口。 |
| 本机页面能打开，但没有公网地址 | 确认启动命令带有 `--tunnel`，并检查 `cloudflared --version` 能否显示版本号。 |

[常用命令](常用命令.md) · [CI 工作流](.github/workflows/ci.yml) · [MIT 许可证](LICENSE)
