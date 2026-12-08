'use strict';
/* 公网访问：把本机服务暴露成 https 公网地址。
 *
 * 两个 provider：
 *  - cloudflare（默认）：cloudflared 快速隧道，免账号、免域名、无验证页、自带 TLS。
 *    本应用的实时通道走 WebSocket（Cloudflare 会缓冲 SSE，WS 则实测全通）。
 *  - localtunnel（备选）：`npx localtunnel`，免账号；
 *    但浏览器首次访问有一层「隧道密码」验证页，且免费版偶发 502/503 抖动。
 *
 * 安全前提：所有 API 仍要求访问令牌，公网地址必须带 token 才能用。 */
const { spawn } = require('child_process');

function log(...args) { console.log('[claude-web]', ...args); }

function spawnTunnel(cmd, args, urlPattern, onUrl) {
  let proc = null;
  let stopped = false;
  let resolveUrl;
  const url = new Promise((resolve) => { resolveUrl = resolve; });

  try {
    proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch {
    resolveUrl(null);
    return { url, stop() { /* noop */ } };
  }

  let resolved = false;
  const onData = (d) => {
    if (resolved) return;
    const m = String(d).match(urlPattern);
    if (m) {
      resolved = true;
      resolveUrl(m[0]);
    }
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  proc.on('error', () => resolveUrl(null));
  proc.on('exit', (code) => {
    if (!resolved) { resolved = true; resolveUrl(null); }
    if (!stopped) log(`隧道进程意外退出（${cmd}），code =`, code);
  });
  setTimeout(() => { if (!resolved) { resolved = true; resolveUrl(null); } }, 20000);

  return {
    url,
    stop() {
      stopped = true;
      try { proc && proc.kill(); } catch { /* ignore */ }
    },
  };
}

function startLocaltunnel(port) {
  const cmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const t = spawnTunnel(cmd, ['-y', 'localtunnel', '--port', String(port)], /https:\/\/[a-z0-9.-]+\.loca\.lt/, null);
  t.url.then((u) => {
    if (u) {
      log(`🌐 公网地址 → ${u}`);
      log('⚠️  首次在浏览器打开会要求输入「隧道密码」：访问 https://loca.lt/mytunnelpassword 查看（就是你的公网 IP），每台设备输一次即可');
    } else {
      log('⚠️ localtunnel 启动失败（需要联网，npx 首次会下载 localtunnel）');
    }
  });
  return t;
}

function startCloudflare(port) {
  const t = spawnTunnel('cloudflared', ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'], /https:\/\/[a-z0-9-]+\.trycloudflare\.com/, null);
  t.url.then((u) => {
    if (u) {
      log(`🌐 公网地址 → ${u}`);
    } else {
      log('⚠️ 隧道启动失败：检查 cloudflared 是否可用（brew install cloudflared），或 --tunnel localtunnel');
    }
  });
  return t;
}

/**
 * @param {number} port      本地服务端口
 * @param {string} token     访问令牌（拼进打印的公网 URL）
 * @param {string|boolean} provider  'cloudflare'（默认）| 'localtunnel'
 */
function startTunnel(port, token, provider) {
  const p = (provider === true ? 'cloudflare' : String(provider || 'cloudflare')).toLowerCase();
  const t = p.startsWith('local') ? startLocaltunnel(port) : startCloudflare(port);
  t.url.then((u) => {
    if (u) log(`🔑 带令牌直达链接 → ${u}/?token=${encodeURIComponent(token)}`);
    if (u) log('⚠️  任何拿到这个地址的人都能操作本机 claude（含执行命令），请只在自己的设备上打开');
  });
  return t;
}

module.exports = { startTunnel };
