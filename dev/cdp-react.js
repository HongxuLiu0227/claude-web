/* 用 CDP 驱动无头 Chrome 验证新版 React UI：打开页面（带 token）→ 新建对话 → 发消息 → 截图
 * 用法：node dev/cdp-react.js "http://127.0.0.1:7794/?token=xxx"
 * 需要本机装了 Chrome（或设置 CHROME_PATH），仅开发自测用。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const cands = process.platform === 'win32'
    ? [
        path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
        path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
        path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
      ]
    : process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return cands.find((p) => { try { fs.accessSync(p); return true; } catch { return false; } }) || cands[0];
}

const CHROME = findChrome();
const APP = process.argv[2] || 'http://127.0.0.1:7794';
const CWD = path.join(__dirname, '..');
const PORT = 9333;
const OUT = path.join(__dirname, 'ui-react.png');
const PROFILE = path.join(os.tmpdir(), 'cw-cdp-react-profile');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--hide-scrollbars', '--mute-audio',
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });

  let targets = null;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      targets = await r.json();
      if (targets.length) break;
    } catch { /* not up yet */ }
    await sleep(250);
  }
  if (!targets || !targets.length) { console.error('chrome 未启动'); process.exit(1); }

  const page = targets.find((t) => t.type === 'page') || targets[0];
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });

  let id = 0;
  const waiting = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const i = ++id;
    waiting.set(i, (m) => (m.error ? rej(new Error(method + ': ' + JSON.stringify(m.error))) : res(m.result)));
    ws.send(JSON.stringify({ id: i, method, params }));
  });

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  const consoleErrors = [];
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.method === 'Runtime.exceptionThrown') consoleErrors.push(JSON.stringify(m.params.exceptionDetails).slice(0, 500));
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') consoleErrors.push(m.params.args.map((a) => a.value || a.description).join(' ').slice(0, 300));
  });

  await send('Page.navigate', { url: APP });
  await sleep(3000);

  const evaluate = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400));
    return r.result.value;
  };

  /* 点「新建对话」打开弹窗 */
  await evaluate(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => x.title === '新建对话');
    if (!b) throw new Error('找不到新建按钮');
    b.click(); return 'ok';
  })()`);
  await sleep(500);
  const shot0 = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(OUT.replace('.png', '-modal.png'), Buffer.from(shot0.data, 'base64'));

  /* 填 cwd 并确认（React 受控组件要用 native setter） */
  await evaluate(`(() => {
    const input = [...document.querySelectorAll('input')].find(x => x.placeholder === '/path/to/project');
    if (!input) throw new Error('找不到 cwd 输入框');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(CWD)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const ok = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === '开始');
    if (!ok) throw new Error('找不到开始按钮');
    ok.click(); return 'ok';
  })()`);
  await sleep(500);

  /* 发消息 */
  await evaluate(`(() => {
    const ta = document.querySelector('textarea');
    if (!ta) throw new Error('找不到输入框');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, '用一句话介绍这个目录，然后运行 ls -la 给我看结果');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    const sendBtn = [...document.querySelectorAll('button')].find(x => x.title === '发送');
    sendBtn.click(); return 'sent';
  })()`);

  /* 等待生成完成（顶栏状态回到「空闲」，最长 90s） */
  let status = '';
  for (let i = 0; i < 90; i++) {
    await sleep(1000);
    status = await evaluate(`(() => {
      const pill = [...document.querySelectorAll('header span')].find(s => s.textContent.match(/空闲|启动中|生成中|出错/));
      return pill ? pill.textContent : '';
    })()`);
    if (status === '空闲') break;
    if (status === '出错') { console.error('状态出错'); break; }
  }
  console.log('最终状态:', status);

  const stats = await evaluate(`JSON.stringify({
    toolCards: document.querySelectorAll('.my-2.rounded-xl').length,
    codeBlocks: document.querySelectorAll('.code').length,
    shikiBlocks: document.querySelectorAll('.shiki').length,
    sidebarItems: document.querySelectorAll('aside button').length,
  })`);
  console.log('渲染统计:', stats);

  const shot1 = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(OUT, Buffer.from(shot1.data, 'base64'));
  console.log('截图:', OUT);

  /* 展开第一个工具卡片再截一张 */
  await evaluate(`(() => {
    const card = document.querySelector('.my-2.rounded-xl button');
    if (card) card.click();
    return 'ok';
  })()`);
  await sleep(500);
  const shot2 = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(OUT.replace('.png', '-tool.png'), Buffer.from(shot2.data, 'base64'));

  console.log('JS 异常:', consoleErrors.length ? consoleErrors : '无');
  await send('Browser.close').catch(() => {});
  try { chrome.kill(); } catch { /* ignore */ }
  process.exit(consoleErrors.length ? 1 : 0);
})().catch((e) => { console.error('失败:', e.message); process.exit(1); });
