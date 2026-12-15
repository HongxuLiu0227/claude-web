/* 浏览器端验证发送、重连与切换会话（构建当前源码后运行）：
 *  侧栏置顶/收藏：筛选、刷新、其他设备同步，不干扰当前会话或草稿
 *  Markdown 导出：失败重试、预览与下载内容一致、手机抽屉和草稿保持
 *  消息搜索：翻页、过滤、响应乱序、长会话定位与手机抽屉
 *  T5 等待连接期间切换会话 → 消息不投送、原文还原
 *  T6 服务端 409 拒绝 → 原文还原到输入框、可重发
 *  T7 生成中真正断开 WS 并错过 result → 重连从转录恢复，不重发、不丢草稿
 *  T8 历史刷新晚于会话切换 → 正文和 Token 用量不串台
 *  T9 释放响应晚于会话切换 → 不打断新会话的流式输出
 *  T10–T15 图文重试、响应丢失、离线核对、会话隔离与重新登录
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
  const project = path.join(TMP, 'claude-home', 'projects', 'guard');
  fs.mkdirSync(project, { recursive: true });
  const appendHistory = (id, type, text, tokens) => {
    const message = { role: type, content: [{ type: 'text', text }], usage: { input_tokens: tokens } };
    fs.appendFileSync(path.join(project, id + '.jsonl'),
      JSON.stringify({ sessionId: id, cwd: ROOT, type, message }) + '\n');
  };
  for (const id of ['guard-a', 'guard-b']) {
    appendHistory(id, 'user', id);
    appendHistory(id, 'assistant', '正文-' + id, id === 'guard-a' ? 1000 : 2000);
  }
  const srv = spawn(process.execPath, [
    path.join(ROOT, 'server', 'index.js'),
    '--port', String(PORT_SRV), '--open', 'false', '--token', TOKEN,
  ], {
    env: {
      ...process.env,
      HOME: TMP, USERPROFILE: TMP, // 审计、标题等数据也只写到测试目录
      CLAUDE_WEB_PASSWORD: 'retry-fixture',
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
    const waitFor = async (expr, label) => {
      for (let i = 0; i < 200; i++) {
        if (await (typeof expr === 'function' ? expr() : evaluate(expr))) return;
        await sleep(50);
      }
      throw new Error('等待超时：' + label);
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

    // T7 要关闭页面实际使用的会话连接，期间阻止列表通知触发历史刷新。
    await send_('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.WebSocket = class extends WebSocket {
        constructor(...args) {
          super(...args);
          const path = new URL(this.url).pathname;
          if (path === '/api/events') window.__chatSocket = this;
          if (path === '/api/sessions/events') {
            window.__listSocket = this;
            this.addEventListener('message', ev => {
              if (window.__muteList) ev.stopImmediatePropagation();
            });
          }
        }
      };
    ` });
    await send_('Page.navigate', { url: `http://127.0.0.1:${PORT_SRV}/?token=${TOKEN}` });
    await waitFor('!!window.__cw?.useStore.getState().boot', '应用启动');

    await require('./session-flags-checks')({
      evaluate, waitFor, check, click, send_, base: `http://127.0.0.1:${PORT_SRV}`, token: TOKEN,
    });
    await require('./export-browser-checks')({
      evaluate, waitFor, check, send_, appendHistory, project, tmp: TMP,
    });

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

    // 等第一条确实进入 mock，再模拟本地状态过期、服务端仍在忙。
    await waitFor(() => mockMsgs().includes('T6-第一条'), 'T6 第一条送达');
    await waitFor("window.__fetches.some(f => f.body === 'T6-第一条' && f.status === 200)", 'T6 首条请求获受理');
    await evaluate(`window.__cw.useStore.setState({ status: 'idle' }); window.__cw.send('T6-第二条'); 'ok'`);
    const retry = `document.querySelector('button[title="重新发送"]')`;
    await waitFor(`!!${retry}`, 'T6 拒绝后显示重试按钮');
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

    // 等第一轮结束后，从失败提示一键重发已还原的草稿。
    await waitFor('window.__cw.useStore.getState().cost > 0', 'T6 首轮收到 result');
    if (!(await waitStatus('空闲', 20000))) throw new Error('T6 第一轮未完成');
    await click(retry);
    await waitFor(() => mockMsgs().includes(rejected), 'T6 重试到达 mock');
    if (!(await waitStatus('空闲', 20000))) throw new Error('T6 重发未完成');
    check('T6 重试成功后清空原草稿和重试按钮', (await draftValue()) === '' && await evaluate(`!${retry}`));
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
    await waitFor(() => mockMsgs().includes('T6B-占住'), 'T6b 第一条送达');
    await waitFor("window.__fetches.some(f => f.body === 'T6B-占住' && f.status === 200)", 'T6b 首条请求获受理');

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

    /* T7：页面在生成中断开，独立观察连接等待同一轮的 result 和空闲状态 */
    await newChat();
    const chatId = await evaluate('window.__cw.useStore.getState().chatId');
    const observer = new WebSocket(`ws://127.0.0.1:${PORT_SRV}/api/events?chatId=${encodeURIComponent(chatId)}&token=${TOKEN}`);
    let result, ended = false;
    observer.onmessage = ({ data }) => {
      const m = JSON.parse(data);
      if (m.k === 'ev' && m.d.type === 'result') result = m.d;
      if (result && m.k === 'state' && m.status === 'idle') ended = true;
    };
    try {
      await waitFor(() => observer.readyState === WebSocket.OPEN, 'T7 观察连接');
      await evaluate(`window.__muteList = true;
        window.__cw.useStore.setState(s => ({ settings: { ...s.settings, extra: '' } }));
        window.__cw.send('T7-重连测试')`);
      await waitFor(`((s) => s.runningInfo && s.messages.at(-1)?.blocks?.some(b => b.type === 'text' && b.text))
        (window.__cw.useStore.getState())`, 'T7 已收到部分正文');
      await evaluate(`(() => {
        const ta = document.querySelector('textarea');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ta, 'T7-保留草稿');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        // 延迟交付真实 close 事件，确保自动重连一定晚于 mock 完成，不赌重试定时器。
        const old = window.__oldSocket = window.__chatSocket;
        const onclose = old.onclose;
        old.onclose = ev => { window.__deliverClose = () => onclose.call(old, ev); };
        old.close();
      })()`);
      await waitFor('!!window.__deliverClose', 'T7 会话连接关闭');
      await waitFor(() => ended, 'T7 服务端完成回合');
      check('T7 页面已断开且确实错过 result', await evaluate(`window.__oldSocket.readyState === WebSocket.CLOSED
        && window.__oldSocket === window.__chatSocket && window.__cw.useStore.getState().status === 'running'`));

      // mock 不写转录。这里只补齐磁盘数据，禁用全局通知直到页面自行重连并恢复。
      appendHistory(result.session_id, 'user', 'T7-重连测试');
      appendHistory(result.session_id, 'assistant', result.result, 7000);
      await evaluate('window.__deliverClose()');
      await waitFor(`window.__chatSocket !== window.__oldSocket && window.__chatSocket.readyState === WebSocket.OPEN
        && window.__cw.useStore.getState().status === 'idle'`, 'T7 新连接收到空闲状态');
      for (let i = 0; i < 80; i++) {
        if (await evaluate('window.__cw.useStore.getState().contextTokens === 7000')) break;
        await sleep(50);
      }
      const { messages, runningInfo, contextTokens } = await evaluate('window.__cw.useStore.getState()');
      const replies = messages.filter(m => m.role === 'assistant');
      check('T7 重连恢复磁盘完整回复且只有一个气泡', replies.length === 1
        && replies[0].blocks?.some(b => b.type === 'text' && b.text === result.result) && contextTokens === 7000);
      check('T7 已清除生成中指示', runningInfo === null);
      check('T7 草稿仍在当前输入框', (await draftValue()) === 'T7-保留草稿');
      check('T7 未重复投送', mockMsgs().filter(t => t === 'T7-重连测试').length === 1
        && await evaluate("window.__fetches.filter(f => f.body === 'T7-重连测试').length === 1"));
    } finally {
      observer.close();
      await evaluate('window.__muteList = false');
    }

    const openHistory = async (id) => {
      const button = `[...document.querySelectorAll('aside button')].find(b => b.textContent.includes('${id}'))`;
      if (!(await click(button))) throw new Error('侧栏找不到会话 ' + id);
      await waitFor(`window.__cw.useStore.getState().sessionId === '${id}'`, '打开 ' + id);
    };
    // 读完真实响应后只延迟交付给 api()。交付后等到下一任务，让页面先处理完响应。
    const holdResponse = (pathname) => evaluate(`(() => {
      const orig = window.fetch;
      window.fetch = async (...args) => {
        const response = await orig(...args);
        if (new URL(args[0], location.href).pathname === '${pathname}' && response.ok) {
          window.fetch = orig;
          const body = await response.json();
          response.json = () => new Promise(resolve => {
            window.__release = () => {
              delete window.__release;
              resolve(body);
              return new Promise(done => setTimeout(done, 0));
            };
          });
        }
        return response;
      };
    })()`);

    await require('./message-search-checks')({
      evaluate, waitFor, check, click, send_, appendHistory, holdResponse, draftValue,
    });

    /* T8：真实的转录变更触发 A 刷新，等 B 已打开再让 A 刷新完成 */
    await openHistory('guard-a');
    await holdResponse('/api/session');
    appendHistory('guard-a', 'assistant', 'A 的迟到内容', 12000);
    await waitFor('!!window.__release', 'A 的后台刷新响应');
    await openHistory('guard-b');
    await evaluate('window.__release()');
    const history = await evaluate(`(() => {
      const { sessionId, messages, contextTokens } = window.__cw.useStore.getState();
      return { sessionId, messages, contextTokens };
    })()`);
    check('T8 A 的后台刷新不能覆盖 B 正文', history.sessionId === 'guard-b'
      && history.messages.length === 2 && history.messages[1]?.blocks?.[0]?.text === '正文-guard-b');
    check('T8 B 保持自己的 Token 用量', history.contextTokens === 2000, String(history.contextTokens));

    /* T9：A 释放成功，等 B 真的收到流式文字再交付 A 的响应 */
    await openHistory('guard-a');
    await evaluate(`window.__cw.useStore.setState(s => ({ settings: { ...s.settings, extra: '' } }));
      window.__cw.send('T9-A')`);
    await waitFor(`((s) => s.procAlive && s.status === 'idle' && s.cost > 0)(window.__cw.useStore.getState())`, 'A 生成完毕');
    await holdResponse('/api/close');
    await click(`document.querySelector('header button[title^="释放后台"]')`);
    await waitFor('!!window.__release', 'A 的释放响应');
    await openHistory('guard-b');
    const live = await evaluate(`new Promise((resolve, reject) => {
      const store = window.__cw.useStore;
      const timer = setTimeout(() => reject(new Error('没有收到 B 的流式正文')), 10000);
      const unsubscribe = store.subscribe(async s => {
        const msg = s.messages.at(-1);
        const block = msg?.blocks?.at(-1);
        if (msg?.role !== 'assistant' || block?.type !== 'text' || !block.text || block.done !== false) return;
        unsubscribe();
        await window.__release();
        const current = store.getState();
        const next = current.messages.at(-1);
        const text = next?.blocks?.[msg.blocks.length - 1];
        resolve({
          running: current.sessionId === 'guard-b' && current.status === 'running' && current.procAlive && !!current.runningInfo,
          streaming: next?.key === msg.key && text?.done === false && text.text.startsWith(block.text),
          hint: current.hint.text,
        });
        clearTimeout(timer);
      });
      window.__cw.send('T9-B');
    })`);
    check('T9 A 的释放响应不结束 B 的回合', live.running);
    check('T9 B 的正文保持流式追加状态', live.streaming);
    check('T9 B 不显示 A 的释放提示', live.hint === '', live.hint);

    await require('./retry-checks')({
      evaluate, waitFor, check, click, newChat, openHistory, draftValue, mockMsgs, appendHistory, send_,
    });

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
