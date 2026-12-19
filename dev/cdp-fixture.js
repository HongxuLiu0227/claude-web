'use strict';
// 让系统分别分配服务和浏览器端口，避免串到其他测试或用户的浏览器。
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

async function serverUrl(proc) {
  for await (const line of createInterface({ input: proc.stdout })) {
    if (line.includes('ready → ')) return line.split('ready → ')[1];
  }
  throw new Error('测试服务启动失败');
}

async function openBrowser(tmp) {
  const bin = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const dir = path.join(tmp, 'chrome');
  const chrome = spawn(bin, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    // 某些系统会在临时配置里自动打开扩展页，使测试页进入后台并暂停动画帧。
    '--disable-extensions', '--disable-sync', '--disable-background-networking',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--remote-debugging-port=0', '--user-data-dir=' + dir, 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  let error;
  chrome.on('error', err => { error = err; });
  let ws;
  let id = 0;
  const waiting = new Map();
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const key = ++id;
    const timer = setTimeout(() => {
      waiting.delete(key);
      reject(new Error('等待浏览器命令超时 ' + method));
    }, 30000);
    timer.unref();
    waiting.set(key, m => {
      clearTimeout(timer);
      if (m.error) reject(new Error(method + ': ' + m.error.message));
      else resolve(m.result);
    });
    ws.send(JSON.stringify({ id: key, method, params }));
  });
  async function close() {
    // Windows 上启动器可能与浏览器不是同一个进程，先让后者释放临时配置目录。
    if (ws?.readyState === WebSocket.OPEN) {
      const closed = once(ws, 'close').catch(() => {});
      void send('Browser.close').catch(() => {});
      await Promise.race([closed, delay(1500, null, { ref: false })]);
    }
    ws?.close();
    if (chrome.exitCode === null && chrome.signalCode === null) {
      const exited = once(chrome, 'exit').catch(() => {});
      await Promise.race([exited, delay(1200, null, { ref: false })]);
      if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill();
    }
    // Edge 的启动器可能先于持有文件句柄的子进程退出。
    if (process.platform === 'win32') await delay(500);
  }
  try {
    for (let i = 0; i < 60; i++) {
      if (error) throw error;
      try {
        const port = fs.readFileSync(path.join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim();
        const response = await fetch('http://127.0.0.1:' + port + '/json/list');
        const page = (await response.json()).find(t => t.type === 'page' && t.url === 'about:blank');
        if (page?.webSocketDebuggerUrl) {
          ws = new WebSocket(page.webSocketDebuggerUrl);
          break;
        }
      } catch { /* 等待浏览器就绪 */ }
      await delay(200);
    }
    if (!ws) throw new Error('测试浏览器未能启动');
    await once(ws, 'open');
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
    };
    ws.onclose = () => {
      for (const done of waiting.values()) done({ error: { message: '测试浏览器已关闭' } });
      waiting.clear();
    };
    await send('Page.bringToFront');
    return { ws, send, close };
  } catch (err) {
    await close();
    throw err;
  }
}

module.exports = { openBrowser, serverUrl };
