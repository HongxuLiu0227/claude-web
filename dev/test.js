/* 自包含端到端测试：用 dev/mock-claude.js 冒充 claude CLI 起服务器。
 * 覆盖：鉴权、静态文件/目录穿越、SSE 事件流、空闲回收、--resume 恢复、
 *       列表变化推送、启动配置（权限/模型/额外参数）变更后的进程重启链路。
 * 运行：npm test（mock CLI，不消耗 API；转录目录隔离在临时目录） */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PORT = 7793;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'test-token-123';
const IDLE_SEC = 3; // --idle-timeout 0.05 分钟
const FAKE_CLAUDE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-test-claude-home-'));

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

function postChat(chatId, text, extra = {}) {
  return fetch(`${BASE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
    body: JSON.stringify({ chatId, cwd: ROOT, text, ...extra }),
  });
}

/* 打开一个 chat 的 SSE 流，返回事件收集器 */
function openChatStream(chatId) {
  const seen = {
    inits: [],       // 每次 init 事件的 { argv, pid, session_id }
    results: 0,
    exits: [],
    notices: [],
    states: [],
    errors: [],
    text: '',
  };
  const ready = (async () => {
    const es = await fetch(`${BASE}/api/events?chatId=${chatId}&cwd=${encodeURIComponent(ROOT)}&token=${TOKEN}`);
    const reader = es.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    seen.close = () => reader.cancel();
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
        if (m.k === 'state') seen.states.push(m.status);
        else if (m.k === 'error') seen.errors.push(m.text);
        else if (m.k === 'exit') seen.exits.push(m);
        else if (m.k === 'notice') seen.notices.push(m.text);
        else if (m.k === 'ev') {
          const d = m.d;
          if (d.type === 'system' && d.subtype === 'init') {
            seen.inits.push({ argv: d.argv || [], pid: d.pid, session_id: d.session_id });
          }
          if (d.type === 'result') seen.results++;
          if (d.type === 'stream_event' && d.event && d.event.type === 'content_block_delta' && d.event.delta.text) {
            seen.text += d.event.delta.text;
          }
        }
      }
    }
  })();
  ready.catch(() => {});
  return seen;
}

async function waitFor(cond, timeoutMs, what) {
  for (let i = 0; i < timeoutMs / 100; i++) {
    if (cond()) return true;
    await sleep(100);
  }
  console.log(`  (等待超时: ${what})`);
  return false;
}

async function main() {
  /* ---- 用 mock CLI 启动服务器（转录目录隔离到临时目录） ---- */
  fs.mkdirSync(path.join(FAKE_CLAUDE_HOME, 'projects'), { recursive: true });
  const env = { ...process.env, CLAUDE_EXE: path.join(__dirname, 'mock-claude.js'), CLAUDE_CONFIG_DIR: FAKE_CLAUDE_HOME };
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
  if (!(await waitFor(() => ready, 10000, '服务器启动'))) {
    check('服务器启动', false); srv.kill(); process.exit(1);
  }
  check('服务器启动', true);

  try {
    /* ================= 基础 ================= */
    const noAuth = await get('/api/sessions', false);
    check('无 token 被拒（401）', noAuth.status === 401, `HTTP ${noAuth.status}`);
    const withAuth = await get('/api/sessions');
    check('带 token 正常访问', withAuth.status === 200, `HTTP ${withAuth.status}`);
    const index = await get('/');
    check('GET / 返回页面', index.status === 200 && index.body.includes('<'), `HTTP ${index.status}`);

    // WHATWG URL 解析会归一化 ../（含 %2e%2e 形式），但不会解码 %2f
    const distDir = path.join(ROOT, 'web', 'dist');
    const evilDir = distDir.slice(0, distDir.lastIndexOf(path.sep)) + path.sep + 'dist2';
    fs.mkdirSync(evilDir, { recursive: true });
    fs.writeFileSync(path.join(evilDir, 'secret.txt'), 'should-not-serve');
    try {
      const evil = await get('/x%2f..%2f..%2fdist2%2fsecret.txt');
      check('目录穿越被拒绝', evil.status === 403 && evil.body !== 'should-not-serve', `HTTP ${evil.status}`);
    } finally {
      fs.rmSync(evilDir, { recursive: true, force: true });
    }

    /* ================= 场景 1：切换权限模式后，下一条消息用新配置重启 ================= */
    {
      const c1 = 'cfg-change-' + Date.now();
      const s = openChatStream(c1);
      await postChat(c1, '第一轮', { permissionMode: 'bypassPermissions' });
      await waitFor(() => s.results >= 1, 15000, 'cfg-change 第一轮 result');
      check('场景1 第一轮完成（全自动）', s.results === 1, `results=${s.results}`);

      await postChat(c1, '第二轮', { permissionMode: 'plan' });
      await waitFor(() => s.results >= 2, 15000, 'cfg-change 第二轮 result');
      const [i1, i2] = s.inits;
      check('场景1 两轮各起了一次进程（init 两次）', s.inits.length === 2, `inits=${s.inits.length}`);
      check('场景1 第二轮是新进程（pid 不同）', i1 && i2 && i1.pid !== i2.pid, `${i1?.pid} → ${i2?.pid}`);
      const argv2 = (i2 && i2.argv) || [];
      check('场景1 第二轮实际启动参数含 plan', argv2.includes('--permission-mode') && argv2[argv2.indexOf('--permission-mode') + 1] === 'plan', argv2.join(' '));
      check('场景1 第二轮带 --resume 且 sessionId 一致', argv2.includes('--resume') && i1 && i2 && i2.argv[argv2.indexOf('--resume') + 1] === i1.session_id, i2 ? i2.session_id : '');
      s.close();
    }

    /* ================= 场景 2：配置不变时复用同一进程 ================= */
    {
      const c2 = 'cfg-same-' + Date.now();
      const s = openChatStream(c2);
      await postChat(c2, '第一轮', { permissionMode: 'bypassPermissions' });
      await waitFor(() => s.results >= 1, 15000, 'cfg-same 第一轮');
      await postChat(c2, '第二轮', { permissionMode: 'bypassPermissions' });
      await waitFor(() => s.results >= 2, 15000, 'cfg-same 第二轮');
      check('场景2 两轮复用同一进程（pid 相同）', s.inits.length === 2 && s.inits[0].pid === s.inits[1].pid, `pid=${s.inits[0]?.pid}`);
      check('场景2 无重启（无 exit 事件）', s.exits.length === 0, `exits=${s.exits.length}`);
      s.close();
    }

    /* ================= 场景 3：生成中改配置 → 不重启/不重发/不提前应用 ================= */
    {
      const c3 = 'cfg-busy-' + Date.now();
      const s = openChatStream(c3);
      await postChat(c3, '第一轮（慢）', { permissionMode: 'bypassPermissions' });
      await waitFor(() => s.text.length > 0, 10000, 'cfg-busy 开始流式输出');
      // 生成中切换权限并发第二条消息
      await postChat(c3, '第二条（排队）', { permissionMode: 'plan' });
      await sleep(400);
      check('场景3 生成中不重启进程（无 exit）', s.exits.length === 0, `exits=${s.exits.length}`);
      check('场景3 生成中不提前完成（result 仍只有 0/1 轮中）', s.results <= 1, `results=${s.results}`);
      check('场景3 收到排队提示', s.notices.some((n) => n.includes('配置已变更')), s.notices.join('|') || '(无 notice)');

      await waitFor(() => s.results >= 2, 20000, 'cfg-busy 第二轮 result');
      const pids = s.inits.map((i) => i.pid);
      check('场景3 两轮结果都到达（无重复无丢失）', s.results === 2, `results=${s.results}`);
      check('场景3 第二条在新进程跑（重启发生在两轮之间）', pids.length === 2 && pids[0] !== pids[1], pids.join(' → '));
      const argv2 = (s.inits[1] && s.inits[1].argv) || [];
      check('场景3 第二条用新权限 plan', argv2.includes('--permission-mode') && argv2[argv2.indexOf('--permission-mode') + 1] === 'plan', argv2.join(' '));
      s.close();
    }

    /* ================= 场景 4：重启失败有错误反馈，状态不卡死 ================= */
    {
      const c4 = 'cfg-fail-' + Date.now();
      const s = openChatStream(c4);
      await postChat(c4, '第一轮', { permissionMode: 'bypassPermissions' });
      await waitFor(() => s.results >= 1, 15000, 'cfg-fail 第一轮');
      // extraArgs 变更触发重启；--mock-fail 让新进程启动即退出
      await postChat(c4, '第二轮', { permissionMode: 'bypassPermissions', extraArgs: '--mock-fail' });
      await waitFor(() => s.exits.some((e) => e.code === 1), 10000, 'cfg-fail 新进程退出');
      await waitFor(() => s.states.includes('error'), 5000, 'cfg-fail 状态变 error');
      check('场景4 新进程启动失败有 exit(code=1) 事件', s.exits.some((e) => e.code === 1), JSON.stringify(s.exits));
      check('场景4 状态进入 error（不卡在生成中）', s.states.includes('error') && !s.states[s.states.length - 1].match(/running|starting/), s.states.join(' → '));
      s.close();
    }

    /* ================= 空闲回收 & resume ================= */
    {
      const c5 = 'reap-' + Date.now();
      const s = openChatStream(c5);
      await postChat(c5, '第一轮', { permissionMode: 'bypassPermissions' });
      await waitFor(() => s.results >= 1, 15000, 'reap 第一轮');
      check('流式增量有内容', s.text.length > 20, `${s.text.length} 字符`);
      await waitFor(() => s.exits.length >= 1, (IDLE_SEC + 6) * 1000, '空闲回收');
      check('空闲超时后进程被回收', s.exits.length >= 1, `exits=${s.exits.length}`);
      await postChat(c5, '第二轮', { permissionMode: 'bypassPermissions' });
      await waitFor(() => s.results >= 2, 15000, 'reap 第二轮');
      check('回收后自动 --resume 恢复', s.inits.length === 2 && s.results === 2, `inits=${s.inits.length} results=${s.results}`);
      check('会话 ID 保持一致', s.inits[0].session_id === s.inits[1].session_id, String(s.inits[1]?.session_id).slice(0, 8));
      s.close();
    }

    /* ================= 列表变化推送 ================= */
    {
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
      const c6 = 'push-' + Date.now();
      const s = openChatStream(c6);
      await postChat(c6, '触发推送', { permissionMode: 'bypassPermissions' });
      await waitFor(() => s.results >= 1, 15000, 'push result');
      await waitFor(() => sessionsChanged >= 1, 5000, 'sessions-changed');
      check('会话列表变化推送', sessionsChanged >= 1, `收到 ${sessionsChanged} 次`);
      s.close();
      lreader.cancel();
      await lpump.catch(() => {});
    }
  } finally {
    srv.kill();
    fs.rmSync(FAKE_CLAUDE_HOME, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} 通过`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('测试异常：', e); process.exit(1); });
