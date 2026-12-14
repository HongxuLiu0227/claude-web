/* 构建后运行：node dev/cdp-render-guard.js
 * 用隔离的静态页面 + 无头 Chrome 验证空 diff 回退及消息渲染错误隔离。
 * 不启动 Claude / 隧道，不读取真实会话；Chrome 可用 CHROME_PATH 指定。 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { WebSocket, WebSocketServer } = require('ws');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'web', 'dist');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-render-guard-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
let chrome, ws;

async function waitFor(fn, label) {
  for (let i = 0; i < 100; i++) {
    if (await fn()) return;
    await sleep(100);
  }
  throw new Error('等待超时：' + label);
}

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/api/')) {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url.startsWith('/api/bootstrap')
      ? { cwd: ROOT, claudeVersion: 'render-test', permissionModes: ['plan'] }
      : { sessions: [] }));
    return;
  }
  const pathname = new URL(req.url, 'http://localhost').pathname;
  const file = path.resolve(DIST, '.' + (pathname === '/' ? '/index.html' : pathname));
  if (!file.startsWith(DIST + path.sep) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
  res.setHeader('Content-Type', mime[path.extname(file)] || 'application/octet-stream');
  fs.createReadStream(file).pipe(res);
});
const wss = new WebSocketServer({ noServer: true });
let closedConnections = 0;
server.on('upgrade', (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, (client) => {
    client.on('close', () => { closedConnections++; });
  });
});

(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', `--user-data-dir=${TMP}`, 'about:blank',
  ], { stdio: 'ignore' });
  chrome.on('error', (err) => { console.error(err.message); });
  const portFile = path.join(TMP, 'DevToolsActivePort');
  await waitFor(() => fs.existsSync(portFile), '浏览器启动');
  const cdpPort = fs.readFileSync(portFile, 'utf8').split('\n')[0];
  const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
  ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await once(ws, 'open');
  let id = 0;
  const waiting = new Map();
  const uncaught = [];
  ws.on('message', (data) => {
    const m = JSON.parse(String(data));
    if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') uncaught.push(m.params.exceptionDetails);
  });
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const key = ++id;
    waiting.set(key, (m) => m.error ? reject(new Error(m.error.message)) : resolve(m.result));
    ws.send(JSON.stringify({ id: key, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
    return r.result.value;
  };
  await cdp('Runtime.enable');
  await cdp('Page.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1200, deviceScaleFactor: 1, mobile: false });
  await cdp('Page.navigate', { url: `http://127.0.0.1:${port}/` });
  await waitFor(() => evaluate('!!window.__cw && !!window.__cw.useStore.getState().boot'), '应用启动');

  const tool = (id, name, input) => ({ type: 'tool_use', id, name, input, result: 'ok' });
  const setMessages = (messages) => evaluate(`window.__cw.useStore.setState({
    chatId: 'render-test', cwd: ${JSON.stringify(ROOT)}, status: 'idle', runningInfo: null,
    drafts: { 'render-test': '保留草稿' }, messages: ${JSON.stringify(messages)}
  }); true`);
  await setMessages([{ key: 1, role: 'assistant', blocks: [
    tool('same', 'Edit', { file_path: 'same.txt', old_string: 'unchanged', new_string: 'unchanged' }),
    tool('empty', 'Write', { file_path: 'empty.txt', content: '' }),
    tool('changed', 'Edit', { file_path: 'changed.txt', old_string: 'before', new_string: 'after' }),
  ] }]);
  await waitFor(() => evaluate("document.querySelectorAll('.my-2.rounded-xl button').length === 3"), '工具卡片');
  await evaluate("document.querySelectorAll('.my-2.rounded-xl button').forEach(b => b.click()); true");
  await waitFor(() => evaluate("[...document.querySelectorAll('pre')].some(p => p.textContent.includes('old_string'))"), '原始输入回退');
  const normal = await evaluate(`({
    inputs: [...document.querySelectorAll('pre')].map(p => p.textContent),
    diffs: document.querySelectorAll('table.diff').length,
    editor: !!document.querySelector('textarea'),
    alerts: document.querySelectorAll('[role="alert"]').length
  })`);
  assert(normal.inputs.some((s) => s.includes('old_string') && s.includes('unchanged')));
  assert(normal.inputs.some((s) => s.includes('empty.txt') && s.includes('content')));
  assert.equal(normal.diffs, 1);
  assert(normal.editor && normal.alerts === 0);
  assert.equal(uncaught.length, 0);
  console.log('✅ 同文 Edit / 空 Write 回退原始 JSON，正常 Edit 仍显示 diff，页面无异常');

  // 故意提供无法渲染的消息，验证错误只影响该消息而不清空整个页面。
  await setMessages([
    { key: 2, role: 'assistant', blocks: [null] },
    { key: 3, role: 'assistant', blocks: [{ type: 'text', text: '正常邻居消息', done: false }] },
  ]);
  await waitFor(() => evaluate("document.body.innerText.includes('这条消息暂时无法显示')"), '消息错误兜底');
  assert(await evaluate("document.body.innerText.includes('正常邻居消息') && !!document.querySelector('aside') && document.querySelector('textarea').value === '保留草稿'"));
  console.log('✅ 畸形消息被隔离，邻居消息、侧边栏和草稿仍可使用');

  // 更正内容后用户可重试；不依赖重载整页，也不删除草稿。
  await setMessages([
    { key: 2, role: 'assistant', blocks: [{ type: 'text', text: '恢复后的消息', done: false }] },
    { key: 3, role: 'assistant', blocks: [{ type: 'text', text: '正常邻居消息', done: false }] },
  ]);
  await evaluate("[...document.querySelectorAll('button')].find(b => b.textContent === '重试显示').click(); true");
  await waitFor(() => evaluate("document.body.innerText.includes('恢复后的消息')"), '消息重试恢复');
  assert(await evaluate("!document.querySelector('[role=alert]') && document.querySelector('textarea').value === '保留草稿'"));
  console.log('✅ 重试可恢复更正后的内容，草稿保留');

  // 顶层异常重试会重新挂载应用：旧推送连接必须关闭，不能随重试累积。
  await waitFor(() => wss.clients.size === 1, '全局推送连接');
  const closedBefore = closedConnections;
  await evaluate('window.__cw.useStore.setState({ sessions: [null] }); true');
  await waitFor(() => evaluate("document.body.innerText.includes('页面暂时无法显示，请重试')"), '页面错误兜底');
  await waitFor(() => closedConnections > closedBefore && wss.clients.size === 0, '卸载关闭旧连接');
  await evaluate('window.__cw.useStore.setState({ sessions: [] }); true');
  await evaluate("[...document.querySelectorAll('button')].find(b => b.textContent === '重试显示').click(); true");
  await waitFor(() => evaluate("!!document.querySelector('textarea') && !document.querySelector('[role=alert]')"), '页面重试恢复');
  await waitFor(() => wss.clients.size === 1, '仅重建一条推送连接');
  assert(await evaluate("document.querySelector('textarea').value === '保留草稿'"));
  console.log('✅ 页面异常重试后恢复，旧 WS 已关闭且未累积连接，草稿保留');

  // 多行草稿撑高输入框后，程序性清空草稿（模拟发送）必须自动回缩高度。
  const baseH = await evaluate(`(() => {
    window.__cw.useStore.setState((s) => ({ drafts: { ...s.drafts, 'render-test': '' } }));
    return true;
  })()`).then(() => sleep(100)).then(() => evaluate("document.querySelector('textarea').getBoundingClientRect().height"));
  const tallH = await evaluate(`(() => {
    window.__cw.useStore.setState((s) => ({ drafts: { ...s.drafts, 'render-test': 'a\\nb\\nc\\nd\\ne\\nf' } }));
    return true;
  })()`).then(() => sleep(100)).then(() => evaluate("document.querySelector('textarea').getBoundingClientRect().height"));
  const shrunkH = await evaluate(`(() => {
    window.__cw.useStore.setState((s) => ({ drafts: { ...s.drafts, 'render-test': '' } }));
    return true;
  })()`).then(() => sleep(100)).then(() => evaluate("document.querySelector('textarea').getBoundingClientRect().height"));
  assert(tallH > baseH + 40 && Math.abs(shrunkH - baseH) <= 2, `heights: base=${baseH} tall=${tallH} shrunk=${shrunkH}`);
  console.log('✅ 多行草稿清空后输入框高度自动回缩');

  // 图片附件预览条、纯图可发送状态、消息气泡图片渲染及点击放大预览（Esc 关闭）。
  const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  await evaluate(`window.__cw.useStore.setState((s) => ({
    drafts: { ...s.drafts, 'render-test': '' },
    draftImages: { ...s.draftImages, 'render-test': [{ id: 'i1', mediaType: 'image/png', data: ${JSON.stringify(png1x1)}, name: 'dot.png' }] },
    messages: [{ key: 10, role: 'user', blocks: [
      { type: 'image', mediaType: 'image/png', data: ${JSON.stringify(png1x1)} },
      { type: 'text', text: '看这张图' },
    ] }],
  })); true`);
  await waitFor(() => evaluate("document.querySelectorAll('img').length >= 2 && !document.querySelector('button[title=\"发送\"]').disabled"), '待发缩略图与气泡图片渲染');
  await evaluate("document.querySelector('main img').click(); true");
  await waitFor(() => evaluate("!!document.querySelector('[aria-label=\"图片预览\"]')"), '点击图片打开大图弹层');
  await evaluate("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); true");
  await waitFor(() => evaluate("!document.querySelector('[aria-label=\"图片预览\"]')"), 'Esc 关闭大图弹层');
  await evaluate("document.querySelector('button[title=\"移除图片\"]').click(); true");
  await waitFor(() => evaluate("document.querySelector('button[title=\"发送\"]').disabled"), '移除唯一图片且无文字时禁用发送');
  assert.equal(uncaught.length, 0);
  console.log('✅ 输入框图片预览/移除、纯图可发送状态、气泡图片与大图弹层均正常');

  // 顶栏上下文水位胶囊（200k / [1m] 自适应 + 高水位红色告警）与侧边栏内联重命名/两步删除交互。
  await evaluate(`window.__cw.useStore.setState({
    modelId: 'claude-sonnet-4-5', contextTokens: 50000, contextWindow: 0,
    sessionsLoaded: true,
    sessions: [{ id: 's-ui-1', cwd: ${JSON.stringify(ROOT)}, title: '测试会话一', mtime: Date.now(), size: 120, msgs: 3, model: 'claude-sonnet' }],
  }); true`);
  await waitFor(() => evaluate("document.querySelector('header').innerText.includes('50k · 25%')"), '200k 模型上下文水位');
  await evaluate("window.__cw.useStore.setState({ modelId: 'k3[1m]', contextTokens: 250000 }); true");
  await waitFor(() => evaluate("document.querySelector('header').innerText.includes('250k · 25%')"), '[1m] 模型自适应 1M 窗口');
  await evaluate("window.__cw.useStore.setState({ modelId: 'claude-sonnet-4-5', contextTokens: 180000 }); true");
  await waitFor(() => evaluate("[...document.querySelectorAll('header span')].some(s => s.textContent.includes('180k · 90%') && s.className.includes('text-destructive'))"), '高水位红色预警');

  // 侧边栏重命名框与两步确认删除按钮
  await evaluate("document.querySelector('aside button[title=\"重命名会话\"]').click(); true");
  await waitFor(() => evaluate("!!document.querySelector('aside input[aria-label=\"编辑会话标题\"]')"), '打开内联重命名输入框');
  await evaluate("document.querySelector('aside input[aria-label=\"编辑会话标题\"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true");
  await waitFor(() => evaluate("!document.querySelector('aside input[aria-label=\"编辑会话标题\"]')"), 'Esc 取消重命名');
  await evaluate("document.querySelector('aside button[title=\"删除会话\"]').click(); true");
  await waitFor(() => evaluate("!!document.querySelector('aside button[title=\"再次点击确认删除\"]')"), '首次点击进入两步删除确认态');
  assert.equal(uncaught.length, 0);
  console.log('✅ 顶栏上下文水位（200k/[1m]/高水位预警）与侧边栏重命名/两步删除交互均正常');
  await cdp('Browser.close').catch(() => {});
})().catch((err) => { console.error(err); process.exitCode = 1; }).finally(async () => {
  if (ws) ws.terminate();
  if (chrome && chrome.exitCode === null) {
    const stopped = once(chrome, 'exit').catch(() => {});
    chrome.kill();
    await Promise.race([stopped, sleep(2000)]);
    if (chrome.exitCode === null) chrome.kill('SIGKILL');
  }
  for (const client of wss.clients) client.terminate();
  wss.close();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  fs.rmSync(TMP, { recursive: true, force: true });
});
