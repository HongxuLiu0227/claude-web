# Claude Web

在电脑或手机浏览器里使用 Claude Code。网页和终端共享会话记录，命令执行和文件修改都在你的电脑上完成。

- **聊天** · 发送文字和图片，实时查看回复、代码高亮和文件改动。
- **会话** · 按项目折叠列表，置顶或收藏会话，搜索历史消息，导出 Markdown。
- **审批** · 查看待执行的命令或文件改动，选择「允许本次」或「拒绝」。

## 本机启动

安装 [Node.js](https://nodejs.org/)（推荐 24.x）和 Claude Code。先在终端运行 `claude`，确认能正常对话。

```bash
git clone https://github.com/HongxuLiu0227/claude-web.git
cd claude-web
npm ci
npm run build
npm start
```

浏览器会自动打开。点「选择工作目录」开始新对话，或从侧栏继续历史会话。默认仅本机可访问，端口为 `7788`。下次在项目目录运行 `npm start` 即可。

## 从手机或另一台电脑访问

在主机上安装 `cloudflared`（macOS 可用 `brew install cloudflared`）。如果本机服务正在运行，先按 `Ctrl+C` 停止，再用下面的命令启动远程访问。

```bash
node server/index.js --tunnel
```

1. 在另一台设备上打开主机终端显示的临时公网地址。未单独设置密码时，用终端里的 `token` 登录。
2. 点「新建对话」→「浏览…」，选择主机上的项目目录。远程新对话默认使用人工审批。
3. 使用期间保持主机唤醒、联网。结束时在终端按 `Ctrl+C` 关闭服务和隧道。

> 登录后可以操作这台电脑上的项目。请勿分享公网地址、密码或令牌。

## 开发与排查

`npm run dev` 启动开发环境，`npm test` 运行模拟测试，`npm run doctor` 检查 Claude Code 环境。

[常用命令](常用命令.md) · [CI 工作流](.github/workflows/ci.yml) · [MIT 许可证](LICENSE)
