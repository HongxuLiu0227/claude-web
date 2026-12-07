/* 浏览器端验证「生成中切换权限 → 下一条消息携带新权限」全链路：
 * mock 服务端 + 无头 Chrome 真实点击（Radix Select 需要真实鼠标事件）。
 * 用法：node dev/cdp-perm.js   （自起自停，依赖本机 Chrome）
 *
 * 断言：
 *  1. 生成中把权限切到「只读规划」，本轮结束后下拉框不被旧状态回弹
 *  2. 下一条消息在 mock 进程记录中以 --permission-mode plan 的新进程执行
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT_CDP = 9343;
const PORT_SRV = 7795;
const TOKEN = 'cdp-perm-token';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-cdp-perm-'));
const MOCK_LOG = path.join(TMP, 'mock.jsonl');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  /* ---- mock 服务端 ---- */
  fs.mkdirSync(path.join(TMP, 'claude-home', 'projects'), { recursive: true });
  const srv = spawn(process.execPath, [
    path.join(ROOT, 'server', 'index.js'),
    '--port', String(PORT_SRV), '--open', 'false', '--token', TOKEN,
  ], {
    env: {
      ...process.env,
      CLAUDE_EXE: path.join(ROOT, 'dev', 'mock-claude.js'),
      CLAUDE_CONFIG_DIR: path.join(TMP, 'claude-home'),
      MOCK_LOG,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stderr.on('data', (d) => process.stderr.write('[srv] ' + d));
  await sleep(1200);

  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run',
    `--remote-debugging-port=${PORT_CDP}`, `--user-data-dir=${path.join(TMP, 'chrome')}`, 'about:blank',
  ], { stdio: 'ignore' });

  try {
    let targets = null;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${PORT_CDP}/json/list`);
        targets = await r.json();
        if (targets.length) break;
      } catch { /* not up */ }
      await sleep(250);
    }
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
    const jsErrors = [];
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.method === 'Runtime.exceptionThrown') jsErrors.push(JSON.stringify(m.params.exceptionDetails).slice(0, 300));
    });

    const evaluate = async (expr) => {
      const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400));
      return r.result.value;
    };
    /* 真实鼠标点击（Radix 组件需要 pointer/mouse 事件序列） */
    const click = async (findExpr) => {
      const rect = await evaluate(`(() => {
        const el = ${findExpr};
        if (!el) return null;
        el.scrollIntoView();
        const r = el.getBoundingClientRect();
        return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
      })()`);
      if (!rect) return false;
      const { x, y } = JSON.parse(rect);
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      return true;
    };
    const typeIn = async (selector, text) => evaluate(`(() => {
      const ta = document.querySelector(${JSON.stringify(selector)});
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, ${JSON.stringify(text)});
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return 'ok';
    })()`);
    const statusPill = () => evaluate(`(() => {
      const p = [...document.querySelectorAll('header span')].find(s => s.textContent.match(/^(空闲|启动中|生成中|出错)$/));
      return p ? p.textContent : '';
    })()`);
    const waitStatus = async (want, timeoutMs) => {
      for (let i = 0; i < timeoutMs / 500; i++) {
        if ((await statusPill()) === want) return true;
        await sleep(500);
      }
      return false;
    };

    await send('Page.navigate', { url: `http://127.0.0.1:${PORT_SRV}/?token=${TOKEN}` });
    await sleep(3500);

    /* 新建对话 */
    await click(`[...document.querySelectorAll('button')].find(x => x.title === '新建对话')`);
    await sleep(400);
    await evaluate(`(() => {
      const input = [...document.querySelectorAll('input')].find(x => x.placeholder === '/path/to/project');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, ${JSON.stringify(ROOT)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return 'ok';
    })()`);
    await click(`[...document.querySelectorAll('button')].find(x => x.textContent.trim() === '开始')`);
    await sleep(400);

    /* 发第一条（默认全自动） */
    await typeIn('textarea', 'CDP-PERM 第一条');
    await click(`[...document.querySelectorAll('button')].find(x => x.title === '发送')`);
    if (!(await waitStatus('生成中', 10000))) throw new Error('未进入生成中');

    /* 生成中切权限到「只读规划」 */
    await click(`document.querySelector('header [role="combobox"]')`);
    await sleep(500);
    await click(`[...document.querySelectorAll('[role="option"]')].find(o => o.textContent.includes('只读规划'))`);
    await sleep(300);
    const selectedDuringReply = await evaluate(`document.querySelector('header [role="combobox"]').textContent.trim()`);
    console.log('生成中选择:', selectedDuringReply);

    /* 等本轮结束（mock 约 2~3s），检查下拉框不被回弹 */
    if (!(await waitStatus('空闲', 20000))) throw new Error('第一轮未完成');
    await sleep(500);
    const modeAfterCompletion = await evaluate(`document.querySelector('header [role="combobox"]').textContent.trim()`);
    console.log('本轮结束后下拉框:', modeAfterCompletion);
    const notReverted = modeAfterCompletion === '只读规划';

    /* 发第二条，应在新进程以 plan 执行 */
    await typeIn('textarea', 'CDP-PERM 第二条');
    await click(`[...document.querySelectorAll('button')].find(x => x.title === '发送')`);
    if (!(await waitStatus('空闲', 20000))) throw new Error('第二轮未完成');
    await sleep(500);

    /* mock 进程记录断言 */
    const log = fs.readFileSync(MOCK_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const starts = log.filter((r) => r.event === 'start');
    const msgs = log.filter((r) => r.event === 'msg');
    const msg2 = msgs.find((r) => r.text === 'CDP-PERM 第二条');
    const proc2 = msg2 && starts.find((r) => r.pid === msg2.pid);
    const argv2 = proc2 ? proc2.argv : [];
    const hasPlan = argv2.includes('--permission-mode') && argv2[argv2.indexOf('--permission-mode') + 1] === 'plan';
    const isNewProc = msg2 && starts.length >= 2 && msg2.pid !== starts[0].pid;

    console.log('\n--- 断言 ---');
    console.log(`${notReverted ? '✅' : '❌'} 下拉框未被旧状态回弹（生成中选 plan，完成后仍是 plan）`);
    console.log(`${msg2 ? '✅' : '❌'} 第二条消息已进入进程执行`);
    console.log(`${isNewProc ? '✅' : '❌'} 第二条在新进程运行（配置变更触发重启）`);
    console.log(`${hasPlan ? '✅' : '❌'} 新进程实际 argv 含 --permission-mode plan`, argv2.join(' '));
    console.log('JS 异常:', jsErrors.length ? jsErrors : '无');

    const pass = notReverted && msg2 && isNewProc && hasPlan && !jsErrors.length;
    console.log(pass ? '\n全部通过' : '\n存在失败');
    process.exitCode = pass ? 0 : 1;
  } finally {
    try { chrome.kill(); } catch { /* ignore */ }
    srv.kill();
    await sleep(300);
    fs.rmSync(TMP, { recursive: true, force: true });
  }
})().catch((e) => { console.error('失败:', e.message); process.exit(1); });
