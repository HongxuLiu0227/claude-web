/* 自包含端到端测试：用 dev/mock-claude.js 冒充 claude CLI 起服务器，
 * 验证 鉴权、静态文件/目录穿越防护、SSE 事件流、发消息、空闲回收与 --resume 恢复。
 * 运行：npm test（不需要真实 claude，不消耗 API） */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PORT = 7793;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'test-token-123';
const CHAT = 'test-' + Date.now();
const IDLE_SEC = 3; // --idle-timeout 0.05 分钟

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ' — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(pathname, withAuth = true) {
  const headers = withAuth ? { Authorization: 'Bearer ' + TOKEN } : {};
  const res = await fetch(BASE + pathname, { headers });
  return { status: res.status, body: await res.text() };
}

async function main() {
  /* ---- 用 mock CLI 启动服务器 ---- */
  const env = { ...process.env, CLAUDE_EXE: path.join(__dirname, 'mock-claude.js') };
  const srv = spawn(process.execPath, [
    path.join(ROOT, 'server', 'index.js'),
    '--port', String(PORT),
    '--open', 'false',
    '--token', TOKEN,
    '--idle-timeout', String(IDLE_SEC / 60),
  ], { env, stdio: ['ignore', 'pipe', 'pipe'] });

  let ready = false;
  srv.stdout.on('data', (d) => { if (String(d).includes('ready')) ready = true; });
  srv.stderr.on('data', (d) => process.stderr.write('[server-stderr] ' + d));
  for (let i = 0; i < 50 && !ready; i++) await sleep(100);
  if (!ready) { check('服务器启动', false, '10s 内未就绪'); srv.kill(); process.exit(1); }
  check('服务器启动', true);

  try {
    /* ---- 鉴权 ---- */
    const noAuth = await get('/api/sessions', false);
    check('无 token 被拒（401）', noAuth.status === 401, `HTTP ${noAuth.status}`);
    const withAuth = await get('/api/sessions');
    check('带 token 正常访问', withAuth.status === 200, `HTTP ${withAuth.status}`);

    /* ---- 静态文件与目录穿越 ---- */
    const index = await get('/');
    check('GET / 返回页面', index.status === 200 && index.body.includes('<'), `HTTP ${index.status}`);

    // WHATWG URL 解析会归一化 ../（含 %2e%2e 形式），但不会解码 %2f，
    // 所以用编码的斜杠把 .. 偷渡到 serveStatic 的 decodeURIComponent 之后
    const distDir = path.join(ROOT, 'web', 'dist');
    const evilDir = distDir.slice(0, distDir.lastIndexOf(path.sep)) + path.sep + 'dist2'; // 与 dist 同前缀的兄弟目录
    fs.mkdirSync(evilDir, { recursive: true });
    fs.writeFileSync(path.join(evilDir, 'secret.txt'), 'should-not-serve');
    try {
      const evil = await get('/x%2f..%2f..%2fdist2%2fsecret.txt');
      check('目录穿越被拒绝', evil.status === 403 && evil.body !== 'should-not-serve', `HTTP ${evil.status}`);
    } finally {
      fs.rmSync(evilDir, { recursive: true, force: true });
    }

    /* ---- SSE + 发消息 ---- */
    const seen = { init: 0, result: 0, exit: 0, text: '', sessionId: null, errors: [] };
    const es = await fetch(`${BASE}/api/events?chatId=${CHAT}&cwd=${encodeURIComponent(ROOT)}&token=${TOKEN}`);
    const reader = es.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const pump = (async () => {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          const line = chunk.split('\n').find((l) => l.startsWith('data: '));
          if (!line) continue;
          const m = JSON.parse(line.slice(6));
          if (m.k === 'error') seen.errors.push(m.text);
          else if (m.k === 'exit') seen.exit++;
          else if (m.k === 'ev') {
            const d = m.d;
            if (d.type === 'system' && d.subtype === 'init') { seen.init++; seen.sessionId = d.session_id; }
            if (d.type === 'result') seen.result++;
            if (d.type === 'stream_event' && d.event && d.event.type === 'content_block_delta' && d.event.delta.text) {
              seen.text += d.event.delta.text;
            }
          }
        }
      }
    })();

    const post = (text) => fetch(`${BASE}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
      body: JSON.stringify({ chatId: CHAT, cwd: ROOT, text, permissionMode: 'bypassPermissions' }),
    });

    await post('第一轮');
    for (let i = 0; i < 150 && !seen.result; i++) await sleep(100);
    check('第一轮收到 init + result', seen.init === 1 && seen.result === 1, `init=${seen.init} result=${seen.result}`);
    check('流式增量有内容', seen.text.length > 20, `${seen.text.length} 字符`);
    check('无 error 事件', seen.errors.length === 0, seen.errors.join('; '));

    /* ---- 列表变化推送：订阅全局事件流，第二轮 result 后应收到通知 ---- */
    let sessionsChanged = 0;
    const les = await fetch(`${BASE}/api/sessions/events?token=${TOKEN}`);
    const lreader = les.body.getReader();
    const ldec = new TextDecoder();
    let lbuf = '';
    const lpump = (async () => {
      while (true) {
        const { value, done } = await lreader.read();
        if (done) break;
        lbuf += ldec.decode(value, { stream: true });
        if (lbuf.includes('sessions-changed')) { sessionsChanged++; lbuf = ''; }
      }
    })();
    await sleep(200);

    /* ---- 空闲回收：等待 claude 进程被挂起 ---- */
    for (let i = 0; i < (IDLE_SEC + 6) * 10 && !seen.exit; i++) await sleep(100);
    check('空闲超时后进程被回收', seen.exit >= 1, `exit=${seen.exit}`);

    /* ---- 回收后发消息应 --resume 接回同一会话 ---- */
    const sid = seen.sessionId;
    await post('第二轮');
    for (let i = 0; i < 150 && seen.result < 2; i++) await sleep(100);
    check('回收后自动 --resume 恢复', seen.init === 2 && seen.result === 2, `init=${seen.init} result=${seen.result}`);
    check('会话 ID 保持一致', seen.sessionId === sid, String(seen.sessionId).slice(0, 8));

    for (let i = 0; i < 30 && !sessionsChanged; i++) await sleep(100);
    check('会话列表变化推送', sessionsChanged >= 1, `收到 ${sessionsChanged} 次`);

    lreader.cancel();
    await lpump.catch(() => {});
    reader.cancel();
    await pump.catch(() => {});
  } finally {
    srv.kill();
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} 通过`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('测试异常：', e); process.exit(1); });
