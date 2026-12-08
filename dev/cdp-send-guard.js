/* 浏览器端验证发送链路的两个保护（构建当前源码后运行）：
 *  T5 等待连接期间切换会话 → 消息不投送、原文还原
 *  T6 服务端 409 拒绝 → 原文还原到输入框、可重发
 *
 * 用 __cw 调试钩子精确控制时序（比赌网络往返可靠）；
 * 用 mock 进程记录断言消息是否真实进入进程。
 * 用法：node dev/cdp-send-guard.js   （自起自停，依赖本机 Chrome）
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT_CDP = 9344;
const PORT_SRV = 7796;
const TOKEN = 'cdp-guard-token';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-cdp-guard-'));
const MOCK_LOG = path.join(TMP, 'mock.jsonl');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ' — ' + detail : ''}`);
};

(async () => {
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
    const send_ = (method, params = {}) => new Promise((res, rej) => {
      const i = ++id;
      waiting.set(i, (m) => (m.error ? rej(new Error(method)) : res(m.result)));
      ws.send(JSON.stringify({ id: i, method, params }));
    });
    await send_('Page.enable');
    await send_('Runtime.enable');
    await send_('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const jsErrors = [];
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.method === 'Runtime.exceptionThrown') jsErrors.push(JSON.stringify(m.params.exceptionDetails).slice(0, 300));
    });
    const evaluate = async (expr) => {
      const r = await send_('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400));
      return r.result.value;
    };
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
      await send_('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await send_('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      return true;
    };
    const statusPill = () => evaluate(`(() => {
      const p = [...document.querySelectorAll('header span')].find(s => s.textContent.match(/^(空闲|启动中|生成中|出错)$/));
      return p ? p.textContent : '';
    })()`);
    const waitStatus = async (want, timeoutMs) => {
      for (let i = 0; i < timeoutMs / 400; i++) {
        if ((await statusPill()) === want) return true;
        await sleep(400);
      }
      return false;
    };
    const draftValue = () => evaluate(`document.querySelector('textarea').value`);
    const bubbleCount = (text) => evaluate(`[...document.querySelectorAll('main div')].filter(e => e.textContent.trim() === ${JSON.stringify(text)}).length`);
    const mockMsgs = () => {
      try {
        return fs.readFileSync(MOCK_LOG, 'utf8').split('\n').filter(Boolean)
          .map((l) => JSON.parse(l)).filter((r) => r.event === 'msg').map((r) => r.text);
      } catch { return []; }
    };

    await send_('Page.navigate', { url: `http://127.0.0.1:${PORT_SRV}/?token=${TOKEN}` });
    await sleep(3500);

    /* fetch 打点：记录每次 /api/chat 的请求与响应，便于诊断 */
    await evaluate(`(() => {
      window.__fetches = [];
      const orig = window.fetch;
      window.fetch = async (...args) => {
        const res = await orig(...args);
        if (String(args[0]).includes('/api/chat')) {
          window.__fetches.push({ body: JSON.parse(args[1].body).text, status: res.status, t: Date.now() });
        }
        return res;
      };
      return 'ok';
    })()`);

    /* 新建对话（公共准备） */
    const newChat = async () => {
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
    };

    /* ================= T5：等待连接期间切换会话 → 不投送、原文存回原会话草稿、不污染当前会话 ================= */
    await newChat();
    // 同一个同步任务里：点发送 + 立刻切换 chatId——send() 的 await 只能在同步代码之后继续，
    // 这精确构造「connectChatSSE 在途时会话被切换」的竞态
    await evaluate(`(() => {
      const ta = document.querySelector('textarea');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, 'T5-不应投送');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      [...document.querySelectorAll('button')].find(x => x.title === '发送').click();
      window.__cw.useStore.setState({ chatId: 's:other-session' });
      return 'sent+switched';
    })()`);
    await sleep(2500);

    check('T5 消息未进入任何进程', !mockMsgs().includes('T5-不应投送'), mockMsgs().join('|') || '(无 msg 记录)');
    check('T5 消息未发出 POST', await evaluate(`!window.__fetches.some(f => f.body === 'T5-不应投送')`));
    check('T5 原文存回原会话草稿（可找回）', await evaluate(`Object.values(window.__cw.useStore.getState().drafts).includes('T5-不应投送')`));
    check('T5 当前会话输入框未被覆盖', (await draftValue()) === '', await draftValue());
    check('T5 无跨会话提示污染', await evaluate(`!document.body.innerText.includes('已切换会话，消息未发送')`));

    /* ================= T5b：切到 B 并输入 B 的草稿 → A 的回滚不覆盖 B、不提示到 B ================= */
    await newChat();
    await evaluate(`(() => {
      const ta = document.querySelector('textarea');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, 'T5B-原文');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      [...document.querySelectorAll('button')].find(x => x.title === '发送').click();
      window.__cw.useStore.setState({ chatId: 's:session-b' });
      return 'ok';
    })()`);
    await sleep(300);
    // 切走后在 B 输入新草稿
    await evaluate(`(() => {
      const ta = document.querySelector('textarea');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, 'T5B-B的草稿');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return 'ok';
    })()`);
    await sleep(2500);
    check('T5b B 的草稿完整保留', (await draftValue()) === 'T5B-B的草稿', await draftValue());
    check('T5b A 的原文存回 A 的草稿（可找回）', await evaluate(`Object.values(window.__cw.useStore.getState().drafts).includes('T5B-原文')`));
    check('T5b 无跨会话提示污染', await evaluate(`!document.body.innerText.includes('已切换会话')`));

    /* ================= T6：409 拒绝 → 原文可找回、可重发 ================= */
    await newChat();
    // 第一轮用 --mock-delay=4000 保证「生成中」窗口足够长，不赌时序
    await evaluate(`(() => {
      const ta = document.querySelector('textarea');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, 'T6-第一条');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      window.__cw.useStore.setState({ settings: { model: '', extra: '--mock-delay=4000', defPerm: 'bypassPermissions' } });
      [...document.querySelectorAll('button')].find(x => x.title === '发送').click();
      return 'ok';
    })()`);
    if (!(await waitStatus('生成中', 10000))) throw new Error('T6 未进入生成中');

    // 模拟多标签页状态失同步：本地以为空闲，服务端实际在忙 → 后到者被 409。
    // 注意：两个发送的 POST 到达顺序不确定（第一个要等新建 EventSource 连接，
    // 第二个复用已有连接反而可能先出网）——所以断言「恰好一条被拒」而不是指定谁被拒。
    await evaluate(`window.__cw.useStore.setState({ status: 'idle' }); window.__cw.send('T6-第二条'); 'ok'`);
    await sleep(1500);
    const fetches = JSON.parse(await evaluate(`JSON.stringify(window.__fetches)`));
    console.log('  (fetch 记录:', JSON.stringify(fetches), ')');
    const f1 = fetches.find((f) => f.body === 'T6-第一条');
    const f2 = fetches.find((f) => f.body === 'T6-第二条');
    check('T6 恰好一条被 409 明确拒绝', !!(f1 && f2) && ((f1.status === 409) !== (f2.status === 409)), JSON.stringify(fetches));
    const rejected = f1.status === 409 ? 'T6-第一条' : 'T6-第二条';
    check('T6 被拒消息原文还原到输入框', (await draftValue()) === rejected, await draftValue());
    check('T6 被拒消息没有气泡残留', (await bubbleCount(rejected)) === 0);
    check('T6 被拒消息未进入进程', !mockMsgs().includes(rejected), '');
    check('T6 提示包含服务端原因', await evaluate(`document.body.innerText.includes('正在生成中')`));

    // 等第一轮结束后点发送重发原文
    if (!(await waitStatus('空闲', 20000))) throw new Error('T6 第一轮未完成');
    await click(`[...document.querySelectorAll('button')].find(x => x.title === '发送')`);
    if (!(await waitStatus('空闲', 20000))) throw new Error('T6 重发未完成');
    const finalMsgs = mockMsgs();
    check('T6 被拒消息重发后恰好执行一次', finalMsgs.filter((t) => t === rejected).length === 1, finalMsgs.join('|'));
    check('T6 两条消息最终各执行一次', finalMsgs.filter((t) => t === 'T6-第一条').length === 1
      && finalMsgs.filter((t) => t === 'T6-第二条').length === 1, finalMsgs.join('|'));

    /* ================= T6b：409 等待期间用户输入了新草稿 → 新草稿不被覆盖，旧原文保留为失败气泡 ================= */
    await newChat();
    await evaluate(`(() => {
      const ta = document.querySelector('textarea');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, 'T6B-占住');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      window.__cw.useStore.setState({ settings: { model: '', extra: '--mock-delay=4000', defPerm: 'bypassPermissions' } });
      [...document.querySelectorAll('button')].find(x => x.title === '发送').click();
      return 'ok';
    })()`);
    // 等第一条真正到达服务端进程（mock 日志为准，不用 UI 状态赌时序），再发第二条——
    // 否则第二条可能因复用已连接的 SSE 先出网，反而先被受理（与 T6 同样的竞速反转）
    {
      const t0 = Date.now();
      while (!mockMsgs().includes('T6B-占住') && Date.now() - t0 < 10000) await sleep(200);
      if (!mockMsgs().includes('T6B-占住')) throw new Error('T6b 第一条未到达服务端');
    }

    // 同一个同步任务：发出会被 409 的消息 + 立即在输入框输入新草稿
    await evaluate(`(() => {
      window.__cw.useStore.setState({ status: 'idle' });
      window.__cw.send('T6B-被拒文');
      const ta = document.querySelector('textarea');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, 'T6B-新草稿');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return 'ok';
    })()`);
    await sleep(2000);
    check('T6b 新草稿完整保留（未被旧原文覆盖）', (await draftValue()) === 'T6B-新草稿', await draftValue());
    check('T6b 旧原文保留为失败气泡（可找回）', await evaluate(`document.body.innerText.includes('T6B-被拒文') && document.body.innerText.includes('未发送')`));
    check('T6b 被拒文未进入进程', !mockMsgs().includes('T6B-被拒文'), '');
    check('T6b 有服务端原因提示', await evaluate(`document.body.innerText.includes('正在生成中')`));

    /* ================= T7：WS 断线重连不把同一回复拆成两个气泡 ================= */
    await newChat();
    await evaluate(`(() => {
      const ta = document.querySelector('textarea');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, 'T7-重连测试');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      window.__cw.useStore.setState({ settings: { model: '', extra: '--mock-delay=3000', defPerm: 'bypassPermissions' } });
      [...document.querySelectorAll('button')].find(x => x.title === '发送').click();
      return 'ok';
    })()`);
    await sleep(4500); // mock 延迟 3s 后开始流式，确保已在生成中
    await evaluate(`window.__cw.reconnect(); 'reconnecting'`);
    if (!(await waitStatus('空闲', 25000))) throw new Error('T7 回合未完成');
    await sleep(500);
    const assistantBubbles = await evaluate(`[...document.querySelectorAll('main div.px-6.py-2')].filter(e => !e.className.includes('justify-end')).length`);
    check('T7 重连后同一回复只有一个气泡', assistantBubbles === 1, `assistant 气泡数=${assistantBubbles}`);

    console.log('JS 异常:', jsErrors.length ? jsErrors : '无');
    check('无 JS 异常', jsErrors.length === 0);
  } finally {
    try { chrome.kill(); } catch { /* ignore */ }
    srv.kill();
    await sleep(300);
    fs.rmSync(TMP, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r).length;
  console.log(`\n${results.length - failed}/${results.length} 通过`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('失败:', e.message); process.exit(1); });
