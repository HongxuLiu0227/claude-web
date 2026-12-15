# Claude Web

在电脑或手机浏览器里使用 Claude Code。网页和终端共享会话记录，命令执行和文件修改都在你的电脑上完成。

- **聊天** · 发送文字和图片，实时查看回复、代码高亮和文件改动。
- **会话** · 按项目折叠列表，置顶或收藏会话，搜索历史消息，导出 Markdown。
- **审批** · 查看待执行的命令或文件改动，选择「允许本次」或「拒绝」。

## 1. 首次准备

在运行 Claude Code 的电脑（**主机**）上完成安装。手机或另一台电脑只需浏览器。

安装 [Node.js](https://nodejs.org/zh-cn/download)（推荐 24.x）、[Git](https://git-scm.com/downloads/) 和 [Claude Code](https://code.claude.com/docs/zh-CN/quickstart)。打开终端（Windows 可用 PowerShell），逐行运行下面的命令，确认都能显示版本号。

```bash
node -v
npm -v
git --version
claude --version
```

再运行 `claude`，按提示完成登录或使用已有配置。发一句「你好」，确认能收到回复后，输入 `/exit` 回到终端。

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

构建成功后会生成 `web/dist`。后续启动命令都在 **Claude Web 根目录**运行，要让 Claude 处理的项目稍后在网页里选。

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

1. 在欢迎页点 **「选择工作目录」**，或点侧栏右上角的「＋」。手机上可点左上角的「☰」打开侧栏。
2. 点 **「浏览…」**。本机直接选文件夹。远程可从「桌面」「文稿」或「启动项目」逐层进入，点「选择当前目录」。也可以手动输入主机上的完整路径。核对路径后点「开始」。
3. 在顶栏确认**权限模式**。本机首次使用默认「全自动」，可以直接执行命令和修改文件。建议第一次先选「人工审批」，这也是远程新对话的默认模式。
4. 输入「请介绍这个项目的目录结构，先不要修改文件」。电脑按 Enter 发送，Shift+Enter 换行。手机回车换行，点 **「发送」** 发出。
5. 如果出现 **「等待审批」**，先核对工作目录和具体操作，再点「允许本次」或「拒绝」。

已有历史会话时，展开侧栏的项目文件夹，点会话标题就能接着聊。

## 5. 停止与下次启动

- 网页里的「停止」只结束当前回复。要关闭整个服务和公网隧道，在主机终端按 `Ctrl+C`。只关浏览器标签页，服务仍会运行。
- 下次在 Claude Web 目录打开终端，本机运行 `npm start`，远程按第 3 步选择密码并启动。无需重新下载或构建。远程访问请使用新生成的地址和本次登录密码。
- 也可以用脚本在本机启动。macOS 首次在终端运行 `chmod +x start.command`，以后双击 `start.command`。Windows 双击 `start.cmd`，Linux 运行 `sh start.sh`。
- 更新源码后，先停止服务，重新运行 `npm ci` 和 `npm run build`，再按上面的方式启动。

## 常见问题

| 遇到的情况 | 怎么处理 |
| --- | --- |
| 找不到 `package.json` | 确认终端当前位于 Claude Web 根目录，可以看到 `server` 和 `web` 文件夹。 |
| 找不到 `claude` 或发消息没有回复 | 运行 `npm run doctor` 检查环境，再单独运行 `claude` 测试能否对话。 |
| 端口已被占用（`EADDRINUSE`） | 停掉之前启动的服务，或用 `node server/index.js --port 8090` 换端口。 |
| 本机页面能打开，但没有公网地址 | 确认启动命令带有 `--tunnel`，并检查 `cloudflared --version` 能否显示版本号。 |

[常用命令](常用命令.md) · [CI 工作流](.github/workflows/ci.yml) · [MIT 许可证](LICENSE)
