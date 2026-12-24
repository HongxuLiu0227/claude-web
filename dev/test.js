/* 自包含端到端测试：用 dev/mock-claude.js 冒充 claude CLI 起服务器。
 * 覆盖：鉴权、静态文件/目录穿越、WebSocket、空闲回收、resume、列表推送，
 *       以及「启动配置变更 → 重启生效」全链路（含竞态与失败场景）。
 *
 * 断言依据两类信号（不只看接口返回）：
 *  1. mock 的 init 事件附带实际 argv / pid / session_id
 *  2. MOCK_LOG 进程记录文件：start / exit / msg / sigterm / late-result，
 *     用于断言进程与消息的顺序和次数
 *
 * 运行：npm test（mock CLI，不消耗 API；转录目录隔离在临时目录） */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
/* 随机端口，避免上次测试的残留进程占端口导致整个套件失败 */
const PORT = 7800 + Math.floor(Math.random() * 900);
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'test-token-123';
const IDLE_SEC = 3; // --idle-timeout 0.05 分钟
const RETIRE_EVENT = process.platform === 'win32' ? 'eof' : 'sigterm';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-test-'));
const FAKE_CLAUDE_HOME = path.join(TMP, 'claude-home');
const MOCK_LOG = path.join(TMP, 'mock-log.jsonl');
const AUDIT_LOG = path.join(TMP, '.claude-web', 'audit.jsonl');
const PRELOAD = path.join(TMP, 'isolated-home.cjs');
// 审计同样隔离，不能向开发者真实 ~/.claude-web 写入测试消息。
fs.writeFileSync(PRELOAD, `require('os').homedir = () => ${JSON.stringify(TMP)};\n`);
const TEST_ENV = {
  ...process.env,
  CODEX_EXE: path.join(__dirname, 'mock-agent.js'),
  AGY_EXE: path.join(__dirname, 'mock-agent.js'),
  NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require ${JSON.stringify(PRELOAD)}`,
};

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

async function postChat(chatId, text, extra = {}, base = BASE, forwardedHeaders = {}) {
  const res = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN, ...forwardedHeaders },
    body: JSON.stringify({ chatId, cwd: ROOT, text, ...extra }),
  });
  let body = {};
  try { body = await res.json(); } catch { /* ignore */ }
  return { status: res.status, body };
}

async function getDelivery(chatId, { requestId, deliveryEpoch }) {
  const res = await fetch(BASE + '/api/delivery', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
    body: JSON.stringify({ chatId, requestId, deliveryEpoch }),
  });
  if (!res.ok) throw new Error('查询投递回执失败 HTTP ' + res.status);
  return res.json();
}

/* mock 进程记录（JSONL）：每次调用读全文件，返回 {event,...} 数组 */
function readMockLog() {
  try {
    return fs.readFileSync(MOCK_LOG, 'utf8')
      .split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch { return []; }
}
/* 从某条记录开始往后的日志（场景隔离用） */
function logSince(marker) {
  const all = readMockLog();
  const i = marker === null ? 0 : all.findIndex((r) => r.event === 'msg' && r.text === marker);
  return i < 0 ? [] : all.slice(i);
}

/* 进程是否存活（SIGKILL 杀死的进程 mock 写不出 exit 记录，只能这样探活） */
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/* 打开一个 chat 的 WS 事件流，返回事件收集器（Node 自带 WebSocket 客户端） */
function openChatStream(chatId, base = BASE, pageId = '') {
  const seen = {
    inits: [],        // { argv, pid, session_id }
    results: 0,
    resultTexts: [],
    exits: [],
    notices: [],
    userMessages: [],
    states: [],
    approvalFrames: [],  // 与 states 一一对应，保留控制请求出现、撤销以及重连时的快照
    perms: [],        // state 帧里的 permissionMode（首帧与后续一致性的断言依据）
    procAlives: [],
    errors: [],
    text: '',
    close: null,
  };
  const wsUrl = base.replace(/^http/, 'ws')
    + `/api/events?chatId=${chatId}&cwd=${encodeURIComponent(ROOT)}&token=${TOKEN}&pageId=${pageId}`;
  const ws = new WebSocket(wsUrl);
  seen.close = () => { try { ws.close(); } catch { /* ignore */ } };
  ws.onmessage = (ev) => {
    let m;
    try { m = JSON.parse(String(ev.data)); } catch { return; }
    if (m.k === 'state') {
      seen.states.push(m.status);
      seen.approvalFrames.push(m.approvals);
      seen.perms.push(m.permissionMode);
      seen.procAlives.push(m.procAlive);
    } else if (m.k === 'error') seen.errors.push(m.text);
    else if (m.k === 'exit') seen.exits.push(m);
    else if (m.k === 'notice') seen.notices.push(m.text);
    else if (m.k === 'user-message') seen.userMessages.push(m.blocks);
    else if (m.k === 'ev') {
      const d = m.d;
      if (d.type === 'system' && d.subtype === 'init') {
        seen.inits.push({ argv: d.argv || [], pid: d.pid, session_id: d.session_id });
      }
      if (d.type === 'result') { seen.results++; seen.resultTexts.push(d.result || ''); }
      if (d.type === 'stream_event' && d.event && d.event.type === 'content_block_delta' && d.event.delta.text) {
        seen.text += d.event.delta.text;
      }
    }
  };
  return seen;
}

async function waitFor(cond, timeoutMs, what) {
  for (let i = 0; i < timeoutMs / 100; i++) {
    if (cond()) return true;
    await sleep(100);
  }
  // 许多调用只等待事件，不再检查返回值。超时也要计入最终退出码。
  check(what, false, `等待 ${timeoutMs} ms 超时`);
  return false;
}

function argvHas(argv, flag, value) {
  const i = argv.indexOf(flag);
  return i >= 0 && (value === undefined || argv[i + 1] === value);
}

async function checkSessionFlags() {
  const dir = path.join(FAKE_CLAUDE_HOME, 'projects', 'marks');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'star.jsonl');
  const original = JSON.stringify({ type: 'user', sessionId: 'star', cwd: dir, message: { content: '收藏测试' } }) + '\n';
  fs.writeFileSync(file, original);
  fs.utimesSync(file, 100, 100);
  const disk = path.join(TMP, '.claude-web', 'session-flags.json');
  const records = async () => JSON.parse((await get('/api/sessions')).body).sessions;
  const before = await records();
  const target = before.find(s => s.id === 'star');
  const { id, recordKey } = target;
  const update = async (patch, action = 'flags') => {
    const response = await fetch(BASE + '/api/session/' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
      body: JSON.stringify({ id, recordKey, ...patch }),
    });
    return { status: response.status, ...await response.json() };
  };
  const invalid = await Promise.all([{}, { pinned: 1 }, { pinned: true, favorite: null },
    { favorite: false, recordKey: undefined }].map(patch => update(patch)));
  check('标记必须提供文件标识和布尔值，非法请求不创建文件',
    invalid.every(r => r.status === 400) && !fs.existsSync(disk));

  const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/api/sessions/events?token=' + TOKEN);
  let notices = 0;
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.k === 'sessions-changed' && message.listOnly === true) notices++;
  };
  await waitFor(() => ws.readyState === WebSocket.OPEN, 5000, '订阅会话标记变化');
  const pin = await update({ pinned: true });
  const again = await update({ pinned: true });
  const both = await update({ favorite: true });
  await waitFor(() => notices >= 2, 5000, '标记变化通知');
  ws.close();
  check('重复置顶保留顺序，仅在真实变更时通知其他页面刷新列表', notices === 2
    && pin.ok && pin.recordKey === recordKey && pin.pinnedAt > 0 && pin.favorite === false
    && again.pinnedAt === pin.pinnedAt && both.pinnedAt === pin.pinnedAt && both.favorite);
  const after = await records();
  const marked = after.find(s => s.id === id);
  check('标记保存在独立文件中，未改动转录、标题或原列表顺序',
    JSON.parse(fs.readFileSync(disk, 'utf8'))[recordKey].favorite && marked.favorite && marked.pinnedAt === pin.pinnedAt
    && marked.mtime === target.mtime && marked.title === target.title && fs.readFileSync(file, 'utf8') === original
    && after.map(s => s.recordKey).join() === before.map(s => s.recordKey).join());
  await update({ title: '收藏后改名' }, 'rename');
  fs.appendFileSync(file, JSON.stringify({ type: 'assistant', message: { content: [] } }) + '\n');
  const renamed = (await records()).find(s => s.id === id);
  check('改名和追加回复后保留原标记', renamed.title === '收藏后改名' && renamed.favorite && renamed.pinnedAt === pin.pinnedAt);
  const unpin = await update({ pinned: false });
  const clear = await update({ favorite: false });
  check('取消置顶保留收藏，全部取消移除磁盘条目', unpin.favorite && unpin.pinnedAt === null
    && !clear.favorite && clear.pinnedAt === null && !JSON.parse(fs.readFileSync(disk, 'utf8'))[recordKey]);
  await update({ pinned: true, favorite: true });
  const saved = fs.readFileSync(disk, 'utf8');
  for (const broken of ['{', JSON.stringify({ [recordKey]: { favorite: 'invalid' } })]) {
    fs.writeFileSync(disk, broken);
    const failed = await update({ favorite: false });
    check('标记文件损坏时列表仍可用，修改明确失败且不覆盖文件',
      (await records()).some(s => s.id === id) && failed.status === 500 && !!failed.error
      && fs.readFileSync(disk, 'utf8') === broken);
  }
  fs.writeFileSync(disk, saved);
  const copy = path.join(dir, '..', 'marks-copy', 'star.jsonl');
  fs.mkdirSync(path.dirname(copy));
  fs.copyFileSync(file, copy);
  const copies = (await records()).filter(s => s.id === id);
  check('同 ID 副本冲突期间暂停标记显示和编辑', copies.length === 2
    && copies.every(s => s.conflict && !s.favorite && !s.pinnedAt) && (await update({ pinned: false })).status === 409);
  fs.renameSync(file, file + '.bak');
  fs.renameSync(copy, file);
  const replacement = (await records()).find(s => s.id === id);
  check('替换文件不继承旧标记，旧页面不能改动新记录', replacement.recordKey !== recordKey
    && !replacement.favorite && !replacement.pinnedAt && (await update({ favorite: false })).status === 409);
  fs.unlinkSync(file);
  fs.renameSync(file + '.bak', file);
  check('删除会话清理标记', (await update({}, 'delete')).ok && !JSON.parse(fs.readFileSync(disk, 'utf8'))[recordKey]);
}

async function main() {
  /* 小容量回执表模拟换代，不让被淘汰的编号重新变成可执行的新消息。 */
  {
    const ledger = require('../server/delivery').createDeliveryLedger(1);
    const id = { chatId: 'one', requestId: 'first', deliveryEpoch: ledger.epoch };
    ledger.reserve(id);
    const second = ledger.reserve({ ...id, requestId: 'second' });
    check('回执换代后旧编号状态未知，不能重复受理',
      second.status === 'unknown' && ledger.epoch !== id.deliveryEpoch
      && ledger.reserve(id).status === 'unknown' && ledger.reserve({ ...id, deliveryEpoch: ledger.epoch }).status === 'new');
  }

  /* 信任边界的纯输入测试：不依赖操作系统能否绑定非回环网卡。 */
  const authSource = fs.readFileSync(path.join(ROOT, 'server/auth.js'), 'utf8');
  for (const mode of ['none', 'loopback', 'cloudflare']) {
    const context = {
      module: { exports: {} }, URL,
      setInterval: () => ({ unref() {} }),
      require: (name) => name === './config' ? { TOKEN, TRUST_PROXY: mode } : require(name),
    };
    vm.runInNewContext(authSource, context);
    const ip = (peer, headers) => context.module.exports.clientIp({ socket: { remoteAddress: peer }, headers });
    const headers = { 'cf-connecting-ip': '203.0.113.8', 'x-forwarded-for': '1.1.1.1, 198.51.100.9' };
    check(`${mode}: 非回环连接不信任伪造转发头`, ip('192.0.2.4', headers) === '192.0.2.4');
    const expected = mode === 'none' ? '127.0.0.1' : mode === 'cloudflare' ? '203.0.113.8' : '198.51.100.9';
    check(`${mode}: 按配置选择客户端地址`, ip('127.0.0.1', headers) === expected);
    check(`${mode}: 非法末跳不回退到可伪造的首跳`, ip('127.0.0.1', { 'x-forwarded-for': '1.1.1.1, invalid' }) === '127.0.0.1');
    check(`${mode}: 非法 Cloudflare 地址不抛异常`, ip('127.0.0.1', { 'cf-connecting-ip': 'fe80::1%lo0' }) === '127.0.0.1');
    if (mode !== 'none') {
      check(`${mode}: 忽略 XFF 空跳并使用最后一段`, ip('::1', { 'x-forwarded-for': '1.1.1.1, 198.51.100.9, ' }) === '198.51.100.9');
      check(`${mode}: IPv6 等价写法共享地址`, ip('::1', { 'x-forwarded-for': '2001:0DB8:0:0::1' }) === '2001:db8::1');
    }
  }

  /* 模拟始终未收到 exit 的清理超时，真实进程无法稳定制造这个时序。 */
  {
    const timers = [];
    const frames = [];
    const fromServer = require('node:module').createRequire(path.join(ROOT, 'server/claude.js'));
    const ctx = {
      module: { exports: {} }, process, console,
      require: (name) => {
        if (name === './config') return { argv: { claude: 'mock' } };
        if (name === './channel') return { sseSend(_, k, data) { frames.push({ k, ...data }); }, broadcastSessionsChanged() {} };
        return fromServer(name);
      },
      setTimeout(fn, ms) { const timer = { fn, ms }; timers.push(timer); return timer; },
      clearTimeout(timer) { timer.cancelled = true; },
    };
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'server/claude.js'), 'utf8'), ctx);
    const { getChat, submitMessage, stopChat } = ctx.module.exports;
    const chat = getChat('s:delayed-exit', ROOT);
    const signals = [];
    const child = new (require('node:events').EventEmitter)();
    child.kill = (signal = 'SIGTERM') => signals.push(signal);
    child.stdin = { end() {} };
    child.agent = { interrupt: () => true, close() {} };
    chat.proc = child;
    chat.status = 'running';
    stopChat(chat);
    timers.shift().fn();
    const cleanup = chat.terminating;
    for (const timer of timers.sort((a, b) => a.ms - b.ms)) if (!timer.cancelled) timer.fn();
    check('清理超时保留跟踪，拒绝再发', !(await cleanup) && chat.proc === child
      && signals.join(',') === 'SIGTERM,SIGKILL' && !submitMessage(chat, { text: '拒绝' }).ok);
    check('未确认退出时显示错误，不提前通知成功', frames.some(f => f.k === 'error' && f.text.includes('尚未确认'))
      && frames.some(f => f.status === 'error' && f.procAlive) && !frames.some(f => f.text?.includes('已强制结束')));
    child.emit('exit', null, 'SIGKILL');
    check('迟到的退出通知解除清理锁', !chat.proc && !chat.terminating && chat.status === 'idle');
  }

  /* 转录元信息增量解析 + 缓存失效回收测试 */
  {
    const projRoot = path.join(TMP, 'transcript-unit');
    const projSub = path.join(projRoot, 'proj-a');
    fs.mkdirSync(projSub, { recursive: true });
    const reads = [];
    const spyFs = {
      ...fs,
      readSync(fd, buf, offset, length, position) {
        reads.push({ length, position });
        return fs.readSync(fd, buf, offset, length, position);
      },
    };
    const trSrc = fs.readFileSync(path.join(ROOT, 'server/transcripts.js'), 'utf8');
    const trCtx = {
      module: { exports: {} }, Buffer,
      require: (name) => {
        if (name === 'fs') return spyFs;
        if (name === './config') return { PROJECTS_DIR: projRoot };
        if (name === './channel') return { broadcastSessionsChanged() {} };
        return require(name);
      },
    };
    vm.runInNewContext(trSrc + '\nmodule.exports._cache = scanCache;', trCtx);
    const { scanSessions, _cache } = trCtx.module.exports;

    const file = path.join(projSub, 's-inc.jsonl');
    const line1 = JSON.stringify({ type: 'user', sessionId: 's-inc', cwd: '/proj/a', message: { role: 'user', content: '你好中文测试' } }) + '\n';
    const line2 = JSON.stringify({ type: 'assistant', message: { model: 'claude-1', content: [{ type: 'text', text: 'A'.repeat(2000) }] } }) + '\n';
    fs.writeFileSync(file, line1 + line2);

    const s1 = scanSessions();
    check('转录首扫解析元信息正确', s1.length === 1 && s1[0].msgs === 1 && s1[0].title === '你好中文测试' && s1[0].model === 'claude-1');

    // 尾部追加新行：允许校验旧内容的两个小片段，不重读整个历史
    reads.length = 0;
    const line3 = JSON.stringify({ type: 'assistant', message: { model: 'claude-2', content: [{ type: 'text', text: '新回复' }] } }) + '\n';
    const line4 = JSON.stringify({ type: 'ai-title', aiTitle: '增量标题' }) + '\n';
    const appendedBytes = Buffer.byteLength(line3 + line4, 'utf8');
    fs.appendFileSync(file, line3 + line4);
    const s2 = scanSessions();
    check('尾部追加仅多读首尾校验片段', reads.some(r => r.position > 2000 && r.length === appendedBytes)
      && reads.reduce((sum, r) => sum + r.length, 0) <= appendedBytes + 512, JSON.stringify(reads));
    check('增量续读正确累加 msgs 并更新 title/model', s2[0].msgs === 2 && s2[0].title === '增量标题' && s2[0].model === 'claude-2');

    // 半行写入（无换行）→ 稍后补齐换行：不丢行也不重复计数
    const line5 = JSON.stringify({ type: 'assistant', message: { model: 'claude-3', content: [{ type: 'text', text: '分段写入中文' }] } }) + '\n';
    const half = Math.floor(line5.length / 2);
    fs.appendFileSync(file, line5.slice(0, half));
    const sHalf = scanSessions();
    fs.appendFileSync(file, line5.slice(half));
    const sFull = scanSessions();
    check('半行写入补齐后不丢行不重算', sHalf[0].msgs === 2 && sFull[0].msgs === 3 && sFull[0].model === 'claude-3', `${sHalf[0].msgs} → ${sFull[0].msgs}`);

    // 文件截断重写：自动回退全量解析
    reads.length = 0;
    const rewritten = JSON.stringify({ type: 'user', sessionId: 's-inc', cwd: '/proj/a', message: { role: 'user', content: '重写后' } }) + '\n'
      + JSON.stringify({ type: 'assistant', message: { model: 'claude-new', content: [{ type: 'text', text: 'ok' }] } }) + '\n';
    fs.writeFileSync(file, rewritten);
    const sRewrite = scanSessions();
    check('文件截断重写自动回退全量解析', reads.length === 1 && reads[0].position === 0 && sRewrite[0].msgs === 1 && sRewrite[0].title === '重写后');

    // 同 inode 下的原地重写也可能让文件变大，不能保留旧标题和回复计数。
    fs.writeFileSync(file, line1 + line2);
    const larger = scanSessions()[0];
    check('原地重写成更大文件时重新统计', larger.title === '你好中文测试' && larger.msgs === 1 && larger.model === 'claude-1');
    fs.writeFileSync(file, line1.replace('你好中文测试', '重写中文测试') + line2 + line3);
    const changedHead = scanSessions()[0];
    check('旧末尾不变但开头改变时也能识别重写', changedHead.title === '重写中文测试' && changedHead.msgs === 2);

    // 文件删除后 scanCache 回收
    fs.unlinkSync(file);
    const sDeleted = scanSessions();
    check('删除会话文件后 scanCache 回收失效条目', sDeleted.length === 0 && _cache.size === 0, `cache=${_cache.size}`);
  }
  fs.mkdirSync(path.join(FAKE_CLAUDE_HOME, 'projects'), { recursive: true });
  const env = {
    ...TEST_ENV,
    CLAUDE_EXE: path.join(__dirname, 'mock-claude.js'),
    CLAUDE_CONFIG_DIR: FAKE_CLAUDE_HOME,
    MOCK_LOG,
  };
  const srv = spawn(process.execPath, [
    path.join(ROOT, 'server', 'index.js'),
    '--port', String(PORT), '--open', 'false',
    '--token', TOKEN, '--idle-timeout', String(IDLE_SEC / 60), '--trust-proxy', 'cloudflare',
  ], { env, stdio: ['ignore', 'pipe', 'pipe'] });

  let ready = false;
  srv.stdout.on('data', (d) => { if (String(d).includes('ready')) ready = true; });
  srv.stderr.on('data', (d) => process.stderr.write('[server-stderr] ' + d));
  if (!(await waitFor(() => ready, 10000, '服务器启动'))) {
    srv.kill(); process.exit(1);
  }
  check('服务器启动', true);

  try {
    /* ================= 基础 ================= */
    {
      const empty = openChatStream('empty-' + Date.now());
      await waitFor(() => empty.states.length > 0, 5000, '未启动会话首帧');
      check('未启动会话不广播占位权限', empty.states.length > 0 && empty.perms[0] === null);
      empty.close();
    }
    const noAuth = await get('/api/sessions', false);
    check('无 token 被拒（401）', noAuth.status === 401, `HTTP ${noAuth.status}`);
    const withAuth = await get('/api/sessions');
    check('带 token 正常访问', withAuth.status === 200, `HTTP ${withAuth.status}`);
    const index = await get('/');
    check('GET / 返回页面', index.status === 200 && index.body.includes('<'), `HTTP ${index.status}`);

    /* ---- 安全响应头 ---- */
    {
      const res = await fetch(BASE + '/');
      check('安全响应头（X-Frame-Options / Referrer-Policy）',
        res.headers.get('x-frame-options') === 'DENY' && res.headers.get('referrer-policy') === 'no-referrer',
        `${res.headers.get('x-frame-options')} / ${res.headers.get('referrer-policy')}`);
    }

    /* ---- 登录与会话 ---- */
    {
      const bad = await fetch(`${BASE}/api/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'wrong-password' }),
      });
      check('错误密码登录被拒（401）', bad.status === 401, `HTTP ${bad.status}`);

      const good = await fetch(`${BASE}/api/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: TOKEN }), // 未设 --password 时密码=token
      });
      const cookie = (good.headers.get('set-cookie') || '').split(';')[0];
      check('正确密码登录成功并签发 Cookie', good.status === 200 && cookie.startsWith('cw_sid='), cookie.slice(0, 20) + '…');

      const withCookie = await fetch(`${BASE}/api/sessions`, { headers: { Cookie: cookie } });
      check('会话 Cookie 可访问 API（无需 token）', withCookie.status === 200, `HTTP ${withCookie.status}`);

      const bootWithCookie = await (await fetch(`${BASE}/api/bootstrap`, { headers: { Cookie: cookie } })).json();
      check('Cookie 登录态 bootstrap 标记 cookieAuth=true', bootWithCookie.cookieAuth === true && bootWithCookie.remoteCap === false);

      const logout = await fetch(`${BASE}/api/logout`, { method: 'POST', headers: { Cookie: cookie } });
      const clearCookie = logout.headers.get('set-cookie') || '';
      const afterLogout = await fetch(`${BASE}/api/sessions`, { headers: { Cookie: cookie } });
      check('登出清除 Cookie 且会话失效',
        logout.status === 200 && clearCookie.includes('cw_sid=;') && clearCookie.includes('Max-Age=0') && afterLogout.status === 401,
        `${logout.status} → ${afterLogout.status}`);
    }

    /* ---- 登录限流（5 次失败锁 60s） ---- */
    {
      let last = 0;
      for (let i = 0; i < 6; i++) {
        const r = await fetch(`${BASE}/api/login`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: 'brute-force-' + i }),
        });
        last = r.status;
      }
      check('连续失败后被锁定（429）', last === 429, `第 6 次 HTTP ${last}`);
      const duringLock = await fetch(`${BASE}/api/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: TOKEN }), // 锁定期间正确密码也进不去
      });
      check('锁定期间正确密码也被拒（429）', duringLock.status === 429, `HTTP ${duringLock.status}`);
    }

    /* ---- 畸形 Cookie 不令服务崩溃 ---- */
    {
      const evil = await fetch(`${BASE}/api/sessions`, { headers: { Cookie: 'cw_sid=%zz%notreal; other=%' } });
      check('畸形 Cookie 返回 401 而非崩溃', evil.status === 401, `HTTP ${evil.status}`);
      const after = await fetch(`${BASE}/api/sessions`, { headers: { Authorization: 'Bearer ' + TOKEN } });
      check('服务仍正常响应', after.status === 200, `HTTP ${after.status}`);
    }

    /* ---- 限流按真实客户端 IP（XFF）隔离 ---- */
    {
      const login = (pw, ip) => fetch(`${BASE}/api/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
        body: JSON.stringify({ password: pw }),
      });
      let last = 0;
      for (let i = 0; i < 6; i++) last = (await login('wrong-' + i, '9.9.9.1')).status;
      check('XFF 同一 IP 被锁定（429）', last === 429, `HTTP ${last}`);
      const otherIp = await login('wrong-x', '9.9.9.2');
      check('不同 XFF IP 不受牵连（401 而非 429）', otherIp.status === 401, `HTTP ${otherIp.status}`);
      const goodOther = await login(TOKEN, '9.9.9.2');
      check('不同 XFF IP 可正常登录', goodOther.status === 200, `HTTP ${goodOther.status}`);
    }

    /* ---- 攻击者轮换 XFF 前缀不能绕过限流，CF 头优先于 XFF ---- */
    {
      const login = (headers, password = 'wrong') => fetch(`${BASE}/api/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ password }),
      });
      const xffStatuses = [];
      for (let i = 1; i <= 6; i++) {
        xffStatuses.push((await login({ 'X-Forwarded-For': `192.0.2.${i}, 198.51.100.40` })).status);
      }
      check('伪造 XFF 前缀轮换仍在第六次被锁定', xffStatuses.join(',') === '401,401,401,401,401,429', xffStatuses.join(','));
      const cfStatuses = [];
      for (let i = 1; i <= 6; i++) {
        cfStatuses.push((await login({ 'CF-Connecting-IP': '203.0.113.40', 'X-Forwarded-For': `192.0.2.${i}` })).status);
      }
      check('Cloudflare 客户端 IP 不随伪造 XFF 改变', cfStatuses.join(',') === '401,401,401,401,401,429', cfStatuses.join(','));
      const other = await login({ 'CF-Connecting-IP': '203.0.113.41', 'X-Forwarded-For': '198.51.100.40' }, TOKEN);
      check('Cloudflare 另一客户端仍可登录', other.status === 200);
    }

    /* ---- 成功及被拒的聊天审计使用与登录相同的客户端 IP ---- */
    {
      const chatId = 'audit-' + Date.now();
      const stream = openChatStream(chatId);
      const accepted = await postChat(chatId, 'AUDIT-FIRST', { permissionMode: 'plan' }, BASE,
        { 'CF-Connecting-IP': '203.0.113.60', 'X-Forwarded-For': '1.1.1.1, 198.51.100.60' });
      const rejected = await postChat(chatId, 'AUDIT-REJECTED', { permissionMode: 'plan' }, BASE,
        { 'X-Forwarded-For': '2.2.2.2, 198.51.100.60' });
      const records = fs.readFileSync(AUDIT_LOG, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
      check('成功消息审计记录 Cloudflare 客户端 IP', accepted.status === 200
        && records.some((r) => r.event === 'chat' && r.chatId === chatId && r.ip === '203.0.113.60'));
      check('被拒消息审计记录 XFF 最右客户端 IP', rejected.status === 409
        && records.some((r) => r.event === 'chat-rejected' && r.chatId === chatId && r.ip === '198.51.100.60'));
      await waitFor(() => stream.results >= 1, 15000, '审计测试消息完成');
      stream.close();
    }

    /* ---- 登出撤销已建立的 WebSocket ---- */
    {
      // 用独立 XFF IP 登录，避开前面限流测试对 127.0.0.1 的锁定
      const login = await fetch(`${BASE}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '7.7.7.7' },
        body: JSON.stringify({ password: TOKEN }),
      });
      const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
      const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/api/sessions/events', { headers: { Cookie: cookie } });
      const opened = await Promise.race([
        new Promise((r) => { ws.onopen = () => r(true); }),
        sleep(5000).then(() => false),
      ]);
      check('Cookie 会话可建立 WebSocket', opened, '');
      let closed = false;
      ws.onclose = () => { closed = true; };
      await fetch(`${BASE}/api/logout`, { method: 'POST', headers: { Cookie: cookie, 'X-Forwarded-For': '7.7.7.7' } });
      await waitFor(() => closed, 5000, 'WS 被登出关闭');
      check('登出后 WebSocket 被撤销', closed, '');
    }

    /* ---- WebSocket Origin 校验（防 CSWSH） ---- */
    {
      const wsBad = new WebSocket(BASE.replace(/^http/, 'ws') + `/api/sessions/events?token=${TOKEN}`, {
        headers: { Origin: 'https://evil.example' },
      });
      const badRejected = await Promise.race([
        new Promise((r) => {
          wsBad.onopen = () => { try { wsBad.close(); } catch { /* ignore */ } r(false); };
          wsBad.onerror = () => r(true);
        }),
        sleep(5000).then(() => false),
      ]);
      check('跨站 Origin 的 WebSocket 被拒绝', badRejected, '');

      const wsGood = new WebSocket(BASE.replace(/^http/, 'ws') + `/api/sessions/events?token=${TOKEN}`, {
        headers: { Origin: BASE },
      });
      const goodAllowed = await Promise.race([
        new Promise((r) => {
          wsGood.onopen = () => { try { wsGood.close(); } catch { /* ignore */ } r(true); };
          wsGood.onerror = () => r(false);
        }),
        sleep(5000).then(() => false),
      ]);
      check('同源 Origin 的 WebSocket 正常放行', goodAllowed, '');
    }

    /* ---- /api/sessions 返回运行中会话的 activeStatus ---- */
    {
      const sid = 'sess-active-' + Date.now();
      const projDir = path.join(FAKE_CLAUDE_HOME, 'projects', 'p-active');
      fs.mkdirSync(projDir, { recursive: true });
      fs.writeFileSync(
        path.join(projDir, `${sid}.jsonl`),
        JSON.stringify({ type: 'user', sessionId: sid, cwd: ROOT, message: { role: 'user', content: 'hi' } }) + '\n',
      );
      const chatId = 's:' + sid;
      const sAct = openChatStream(chatId);
      await postChat(chatId, 'ACTIVE-1', { sessionId: sid, permissionMode: 'bypassPermissions', extraArgs: '--mock-delay=1500' });
      await waitFor(() => sAct.states.includes('running'), 5000, '会话进入 running');
      const during = JSON.parse((await get('/api/sessions')).body).sessions.find((x) => x.id === sid);
      check('运行中会话在 /api/sessions 标记 activeStatus=running', during?.activeStatus === 'running', String(during?.activeStatus));
      await waitFor(() => sAct.results >= 1, 15000, 'activeStatus 测试完成');
      const after = JSON.parse((await get('/api/sessions')).body).sessions.find((x) => x.id === sid);
      check('回合结束后 /api/sessions 清除 activeStatus', !after?.activeStatus, String(after?.activeStatus));
      sAct.close();
    }

    const checkApprovals = (base) => require('./approval-checks')({
      base, remote: base !== BASE, TOKEN, FAKE_CLAUDE_HOME, AUDIT_LOG,
      check, get, openChatStream, postChat, waitFor, argvHas, readMockLog,
    });
    await checkApprovals(BASE);

    /* ---- 远程加固：默认人工审批，兼容旧客户端选择「全自动」 ---- */
    {
      const tmp3 = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-test-cap-'));
      fs.mkdirSync(path.join(tmp3, 'claude-home', 'projects'), { recursive: true });
      const roots = ['工作区 一', '工作区 二'].map(name => path.join(fs.realpathSync(tmp3), name));
      for (const root of roots) fs.mkdirSync(root);
      const port3 = PORT + 2;
      const base3 = `http://127.0.0.1:${port3}`;
      const srv3 = spawn(process.execPath, [
        path.join(ROOT, 'server', 'index.js'),
        '--port', String(port3), '--open', 'false', '--token', TOKEN, '--tunnel', 'none',
        '--browse-root', roots[0], '--browse-root=' + roots[1], '--browse-root', roots[0],
      ], {
        env: { ...TEST_ENV, CLAUDE_EXE: path.join(__dirname, 'mock-claude.js'), CLAUDE_CONFIG_DIR: path.join(tmp3, 'claude-home'), MOCK_LOG },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let ready3 = false;
      srv3.stdout.on('data', (d) => { if (String(d).includes('ready')) ready3 = true; });
      await waitFor(() => ready3, 10000, '降级测试服务启动');

      const boot3 = await (await fetch(`${base3}/api/bootstrap`, { headers: { Authorization: 'Bearer ' + TOKEN } })).json();
      check('远程模式 bootstrap 标记 remoteCap=true', boot3.remoteCap === true);
      check('远程模式可选人工审批且不提供全自动',
        boot3.permissionModes.includes('manual') && !boot3.permissionModes.includes('bypassPermissions'));
      const pick3 = await fetch(`${base3}/api/pick-folder`, { method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN } });
      check('远程模式禁用本机 pick-folder（403）', pick3.status === 403, `HTTP ${pick3.status}`);

      const c9 = 'cap-' + Date.now();
      const s9 = openChatStream(c9, base3);
      await waitFor(() => s9.states.length, 5000, '远程会话连接');
      await postChat(c9, 'CAP0', {}, base3);
      await waitFor(() => s9.results >= 1, 15000, '远程新建默认权限');
      check('远程新会话不传权限时默认为人工审批',
        argvHas(s9.inits[0]?.argv || [], '--permission-mode', 'manual') && s9.perms.at(-1) === 'manual');
      await postChat(c9, 'CAP1', { permissionMode: 'bypassPermissions' }, base3);
      await waitFor(() => s9.results >= 2, 15000, '降级场景完成');
      const argv1 = s9.inits.at(-1)?.argv || [];
      check('远程模式「全自动」降级为「人工审批」', argvHas(argv1, '--permission-mode', 'manual')
        && argvHas(argv1, '--permission-prompt-tool', 'stdio'), argv1.join(' '));
      check('降级有明确提示', s9.notices.some((n) => n.includes('降级')), s9.notices.join(' | '));

      // extraArgs 注入逃逸尝试：降级模式下必须被整体忽略
      await postChat(c9, 'CAP2', { permissionMode: 'acceptEdits', extraArgs: '--mock-marker-xyz --dangerously-skip-permissions' }, base3);
      await waitFor(() => s9.results >= 3, 15000, 'CAP2 完成');
      const argv2 = s9.inits[s9.inits.length - 1].argv;
      check('明确选择「自动改文件」仍然生效', argvHas(argv2, '--permission-mode', 'acceptEdits'));
      check('降级模式 extraArgs 被整体忽略', !argv2.includes('--mock-marker-xyz') && !argv2.includes('--dangerously-skip-permissions'), argv2.join(' '));
      check('extraArgs 被忽略有明确提示', s9.notices.some((n) => n.includes('忽略')), s9.notices.join(' | '));
      s9.close();
      try {
        const { checkRoots, checkFolders } = require('./folder-checks');
        checkRoots(tmp3, roots[0], roots[1], check);
        await checkFolders({ local: BASE, remote: base3, TOKEN, roots, check });
        await checkApprovals(base3);
      } finally {
        srv3.kill();
        await waitFor(() => !pidAlive(srv3.pid), 8000, 'srv3 退出');
        fs.rmSync(tmp3, { recursive: true, force: true });
      }
    }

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

    /* ================= 投递回执：同一编号只受理、执行和广播一次 ================= */
    const { deliveryEpoch } = JSON.parse((await get('/api/bootstrap')).body);
    {
      const c = 'n:delivery-test';
      const key = { deliveryEpoch, requestId: '1-2-3-4' };
      const stale = { ...key, deliveryEpoch: 'expired' };
      const unknown = await getDelivery(c, stale);
      const blocked = await postChat(c, 'D-过期', stale);
      check('过期编号查询为未知，发送被拒并返回新代号', !!deliveryEpoch
        && unknown.status === 'unknown' && unknown.deliveryEpoch === deliveryEpoch
        && blocked.status === 409 && blocked.body.deliveryEpoch === deliveryEpoch);
      check('只传编号不能降级成旧版请求',
        (await postChat(c, 'D-字段不完整', { requestId: key.requestId })).status === 400);

      const otherChat = 'n:delivery-other';
      const sealed = await getDelivery(otherChat, key);
      const late = await postChat(otherChat, 'D-迟到', key);
      check('查询先到后，迟到的原消息不再受理', sealed.status === 'rejected' && late.status === 409);

      const s = openChatStream(c);
      await waitFor(() => s.states.length > 0, 5000, '回执测试建立连接');
      const payload = { ...key, images: [{ mediaType: 'image/png', data: 'YWJj' }] };
      const pair = await Promise.all([postChat(c, 'D-图文', payload), postChat(c, 'D-图文', payload)]);
      check('另一会话可用同一编号，并发重复均回放成功', pair.every(r => r.status === 200 && r.body.ok));
      await waitFor(() => s.results === 1 && s.states.at(-1) === 'idle', 15000, '回执原消息完成');
      const accepted = await getDelivery(c, key);
      const repeat = await postChat(c, 'D-图文', payload);
      check('首轮 init 后回执可找回正式会话，空闲重放不再执行',
        accepted.status === 'accepted' && accepted.sessionId && accepted.sessionId === s.inits[0]?.session_id
        && repeat.body.ok && repeat.body.sessionId === accepted.sessionId);
      check('另一会话的拒绝状态不变', (await getDelivery(otherChat, key)).status === 'rejected');
      const next = await postChat(c, 'D-下一条', { ...key, requestId: '5-6-7-8' });
      await waitFor(() => s.results >= 2, 15000, '新编号发送完成');
      const delivered = readMockLog().filter(r => r.event === 'msg' && r.text.startsWith('D-'));
      check('新编号正常执行，原消息只写入一次、只广播一次', next.status === 200
        && delivered.map(r => r.text).join('|') === 'D-图文|D-下一条'
        && delivered[0].images?.length === 1 && s.userMessages.length === 2);
      s.close();
    }

    /* ================= 场景 1：权限变更（空闲）→ 新进程 + 新权限 + resume ================= */
    {
      const c1 = 'perm-' + Date.now();
      const s = openChatStream(c1);
      await postChat(c1, 'P1-第一轮', { permissionMode: 'bypassPermissions' });
      await waitFor(() => s.results >= 1, 15000, 'S1 第一轮');
      await postChat(c1, 'P1-第二轮', { permissionMode: 'plan' });
      await waitFor(() => s.results >= 2, 15000, 'S1 第二轮');

      const [i1, i2] = s.inits;
      check('S1 第二轮换了新进程', s.inits.length === 2 && i1.pid !== i2.pid, `${i1?.pid} → ${i2?.pid}`);
      check('S1 第二轮实际 argv 含 plan', !!i2 && argvHas(i2.argv, '--permission-mode', 'plan'), i2 ? i2.argv.join(' ') : '');
      check('S1 --resume 保持 sessionId', !!i2 && argvHas(i2.argv, '--resume', i1.session_id), i2 ? i2.session_id : '');

      const log = logSince('P1-第一轮');
      const order = ['msg:P1-第一轮', 'exit', 'start', 'msg:P1-第二轮'].map((want) => {
        if (want.startsWith('msg:')) return log.findIndex((r) => r.event === 'msg' && r.text === want.slice(4));
        return log.findIndex((r) => r.event === want);
      });
      check('S1 mock 记录顺序：msg1 < exit1 < start2 < msg2', order.every((x) => x >= 0) && order[0] < order[1] && order[1] < order[2] && order[2] < order[3], JSON.stringify(order));
      s.close();
    }

    /* ================= 场景 2：模型/额外参数变更 & 配置不变复用 ================= */
    {
      const c2 = 'model-' + Date.now();
      const list = auth => fetch(BASE + '/api/cli/models', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth && { Authorization: 'Bearer ' + TOKEN }) },
        body: JSON.stringify({ provider: 'claude', model: 'sonnet' }),
      });
      check('S2 未登录不能探测模型', (await list(false)).status === 401);
      const quota = auth => fetch(BASE + '/api/cli/quota', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth && { Authorization: 'Bearer ' + TOKEN }) },
        body: JSON.stringify({ provider: 'claude' }),
      });
      check('S2 未登录不能查询额度', (await quota(false)).status === 401);
      const limits = await quota(true);
      check('S2 Claude 额度只返回剩余值且不缓存到浏览器', limits.headers.get('cache-control') === 'no-store'
        && (await limits.json()).windows.map(w => w.remainingPercent).join() === '77,25');
      const catalog = await (await list(true)).json();
      check('S2 按 Claude 模型返回支持的档位', catalog.efforts.map(e => e.id).join() === 'low,high'
        && catalog.models.find(m => m.id === 'haiku')?.efforts.length === 0);
      check('S2 拒绝无效思考强度', (await postChat(c2, 'invalid', { effort: 'bad' })).status === 400);
      const duplicate = await postChat(c2, 'duplicate', { permissionMode: 'plan', effort: 'low', extraArgs: '--effort=high' });
      check('S2 额外参数不能覆盖所选强度', duplicate.status === 409 && duplicate.body.error.includes('重复设置'));
      const s = openChatStream(c2);
      await postChat(c2, 'M1', { permissionMode: 'bypassPermissions' });
      await waitFor(() => s.results >= 1, 15000, 'S2 M1');

      // 模型变更
      await postChat(c2, 'M2', { permissionMode: 'bypassPermissions', model: 'sonnet' });
      await waitFor(() => s.results >= 2, 15000, 'S2 M2');
      const iM2 = s.inits[s.inits.length - 1];
      check('S2 模型变更后 argv 含 --model sonnet', argvHas(iM2.argv, '--model', 'sonnet'), iM2.argv.join(' '));
      check('S2 模型变更换了新进程', iM2.pid !== s.inits[0].pid, `${s.inits[0].pid} → ${iM2.pid}`);

      // 额外参数变更（无害标记，mock 忽略但 argv 可见）
      await postChat(c2, 'M3', { permissionMode: 'bypassPermissions', model: 'sonnet', extraArgs: '--mock-marker-xyz' });
      await waitFor(() => s.results >= 3, 15000, 'S2 M3');
      const iM3 = s.inits[s.inits.length - 1];
      check('S2 额外参数变更后 argv 含标记', iM3.argv.includes('--mock-marker-xyz'), iM3.argv.join(' '));

      // 配置不变 → 复用同一进程
      await postChat(c2, 'M4', { permissionMode: 'bypassPermissions', model: 'sonnet', extraArgs: '--mock-marker-xyz' });
      await waitFor(() => s.results >= 4, 15000, 'S2 M4');
      const iM4 = s.inits[s.inits.length - 1];
      check('S2 配置不变复用同一进程（pid 相同）', iM4.pid === iM3.pid, `${iM3.pid} vs ${iM4.pid}`);
      await postChat(c2, 'M5', { permissionMode: 'bypassPermissions', model: 'sonnet', extraArgs: '--mock-marker-xyz', effort: 'high' });
      await waitFor(() => s.results >= 5, 15000, 'S2 M5');
      const iM5 = s.inits.at(-1);
      check('S2 只变更思考强度时重启并传入 --effort high', iM5.pid !== iM4.pid && argvHas(iM5.argv, '--effort', 'high'));
      s.close();
    }

    /* ================= 场景 2b：重启等待期间追加请求 → 拒绝，B 用自己的配置只执行一次 ================= */
    {
      const c = 'rw-' + Date.now();
      const s = openChatStream(c);
      await postChat(c, 'RW-A', { permissionMode: 'bypassPermissions', extraArgs: '--mock-hang-exit' });
      await waitFor(() => s.results >= 1, 15000, 'S2b 第一轮');

      const pending = { permissionMode: 'plan', extraArgs: '--mock-hang-exit', deliveryEpoch, requestId: 'rw-b' };
      await postChat(c, 'RW-B', pending); // 触发重启（旧进程挂住）
      check('S2b 重启排队中的消息已受理，同编号不会再次入队',
        (await getDelivery(c, pending)).status === 'accepted' && (await postChat(c, 'RW-B', pending)).body.ok);
      await sleep(400);
      const rej = await postChat(c, 'RW-C', { permissionMode: 'bypassPermissions' });      // 重启等待中追加
      check('S2b 重启等待中追加请求被拒（409）', rej.status === 409, `HTTP ${rej.status}`);

      await waitFor(() => s.results >= 2, 20000, 'S2b 第二轮完成');
      const log = readMockLog().filter((r) => r.event === 'msg' && String(r.text).startsWith('RW-'));
      check('S2b B 只执行一次，C 从未执行', log.filter((r) => r.text === 'RW-B').length === 1 && !log.some((r) => r.text === 'RW-C'),
        JSON.stringify(log.map((r) => r.text)));
      const iLast = s.inits[s.inits.length - 1];
      check('S2b 被拒的 C 没有覆盖 B 的配置（B 用 plan 跑）', argvHas(iLast.argv, '--permission-mode', 'plan'), iLast.argv.join(' '));
      s.close();
    }

    /* ================= 场景 3：生成中改配置 → 明确拒绝，不偷跑 ================= */
    {
      const c3 = 'busy-' + Date.now();
      const s = openChatStream(c3);
      await postChat(c3, 'B1-慢消息', { permissionMode: 'bypassPermissions' });
      await waitFor(() => s.text.length > 0, 10000, 'S3 开始流式');

      const rejected = { permissionMode: 'plan', deliveryEpoch, requestId: 'b2' };
      const rej = await postChat(c3, 'B2-应被拒', rejected);
      check('S3 忙时改配置返回 409', rej.status === 409, `HTTP ${rej.status}`);
      check('S3 拒绝原因明确', /稍后重发|未执行/.test(rej.body.error || ''), rej.body.error || '');

      await waitFor(() => s.results >= 1, 15000, 'S3 第一轮完成');
      check('S3 拒绝回执在空闲后保留，迟到重放仍不执行', (await getDelivery(c3, rejected)).status === 'rejected'
        && (await postChat(c3, 'B2-应被拒', rejected)).status === 409);
      await sleep(1500); // 等一拍，确认被拒消息没有被偷偷执行
      const log = logSince(null).filter((r) => r.event === 'msg');
      check('S3 被拒消息从未进入任何进程', !log.some((r) => r.text === 'B2-应被拒'), `msg 记录 ${log.length} 条`);
      check('S3 原消息正常完成', s.results === 1 && s.resultTexts[0].length > 0, `results=${s.results}`);

      // 空闲后重发 → 正常走重启路径
      await postChat(c3, 'B3-重发', { ...rejected, requestId: 'b3' });
      await waitFor(() => s.results >= 2, 15000, 'S3 重发完成');
      const iLast = s.inits[s.inits.length - 1];
      check('S3 重发后新进程带 plan', argvHas(iLast.argv, '--permission-mode', 'plan'), iLast.argv.join(' '));
      s.close();
    }

    /* ================= 场景 3b：生成中配置相同 → 同样明确拒绝（统一准入） ================= */
    {
      const c3b = 'busy-same-' + Date.now();
      const s = openChatStream(c3b);
      await postChat(c3b, 'BS1', { permissionMode: 'bypassPermissions' });
      await waitFor(() => s.text.length > 0, 10000, 'S3b 开始流式');
      const rej = await postChat(c3b, 'BS2', { permissionMode: 'bypassPermissions' });
      check('S3b 忙时同配置也被拒（409）', rej.status === 409, `HTTP ${rej.status}`);
      await waitFor(() => s.results >= 1, 15000, 'S3b 第一轮完成');
      await sleep(1500);
      check('S3b 被拒消息从未进入进程', !readMockLog().some((r) => r.event === 'msg' && r.text === 'BS2'), '');
      check('S3b 原消息正常完成且无重启', s.results === 1 && s.exits.length === 0, `results=${s.results} exits=${s.exits.length}`);
      s.close();
    }

    /* ================= 场景 4：重启失败 → 明确错误原因 ================= */
    {
      const c4 = 'fail-' + Date.now();
      const s = openChatStream(c4);
      await postChat(c4, 'F1', { permissionMode: 'bypassPermissions' });
      await waitFor(() => s.results >= 1, 15000, 'S4 第一轮');
      await postChat(c4, 'F2', { permissionMode: 'bypassPermissions', extraArgs: '--mock-fail' });
      await waitFor(() => s.errors.length > 0, 10000, 'S4 错误事件');
      check('S4 错误事件带具体原因（stderr 尾部）', s.errors.some((e) => e.includes('故意启动失败')), s.errors.join(' | '));
      check('S4 明确本次消息未完成', s.errors.some((e) => e.includes('未能完成')), s.errors.join(' | '));
      check('S4 状态进入 error 不卡死', s.states.includes('error'), s.states.join(' → '));
      await sleep(2500); // 等一拍：确认失败的待发送请求不会被稍后偷偷执行
      check('S4 没有产生第二轮 result（失败消息不偷跑）', s.results === 1, `results=${s.results}`);
      s.close();
    }

    /* ================= 场景 5：旧进程延迟退出 → 不双开 + 迟到输出隔离 ================= */
    {
      const c5 = 'hang-' + Date.now();
      const s = openChatStream(c5);
      await postChat(c5, 'H1', { permissionMode: 'bypassPermissions', extraArgs: '--mock-hang-exit --mock-late-result' });
      await waitFor(() => s.results >= 1, 15000, 'S5 第一轮');

      // 让第一轮的 3s 空闲期限落在随后等待旧进程退出的 2s 窗口内。
      await sleep((IDLE_SEC - 1) * 1000);
      const startsBefore = readMockLog().filter((r) => r.event === 'start').length;
      await postChat(c5, 'H2', { permissionMode: 'plan', extraArgs: '--mock-hang-exit --mock-late-result' });
      await sleep(1000); // SIGTERM 被忽略期间（< 2s SIGKILL 兜底）
      const startsMid = readMockLog().filter((r) => r.event === 'start').length;
      check('S5 旧进程未退出前不起第二个进程', startsMid === startsBefore, `starts ${startsBefore} → ${startsMid}`);
      check('S5 旧进程迟到的 result 被隔离', !s.resultTexts.includes('迟到输出'), `resultTexts=${s.resultTexts.length} 条`);

      await waitFor(() => s.results >= 2, 20000, 'S5 第二轮完成（SIGKILL 后重启）');
      check('S5 旧空闲计时器不取消新回合，新消息只执行一次', s.results === 2
        && readMockLog().filter(r => r.event === 'msg' && r.text === 'H2').length === 1);
      const iLast = s.inits[s.inits.length - 1];
      check('S5 SIGKILL 兜底后重启成功且用新配置', argvHas(iLast.argv, '--permission-mode', 'plan'), iLast.argv.join(' '));
      // 时序证据：SIGTERM 旧进程 →（等待约 2s 终止失败 → SIGKILL → exit）→ 才启动新进程
      const sig1 = readMockLog().find((r) => r.event === RETIRE_EVENT && r.pid === s.inits[0].pid);
      const start2 = readMockLog().find((r) => r.event === 'start' && r.pid === iLast.pid);
      check('S5 顺序：请求退出 →(等旧进程终止)→ start2', !!sig1 && !!start2 && start2.t - sig1.t >= 1500, `Δt=${sig1 && start2 ? start2.t - sig1.t : '?'}ms`);
      s.close();
    }

    /* ================= 场景 6：重启等待期间停止 → 不会随后自动启动 ================= */
    {
      const c6 = 'stop-' + Date.now();
      const s = openChatStream(c6);
      await postChat(c6, 'S61', { permissionMode: 'bypassPermissions', extraArgs: '--mock-hang-exit' });
      await waitFor(() => s.results >= 1, 15000, 'S6 第一轮');

      const startsBefore = readMockLog().filter((r) => r.event === 'start').length;
      await postChat(c6, 'S62', { permissionMode: 'plan', extraArgs: '--mock-hang-exit' }); // 触发重启（旧进程挂住）
      await sleep(500);
      await fetch(`${BASE}/api/stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
        body: JSON.stringify({ chatId: c6 }),
      });
      check('S6 停止有明确提示', await waitFor(() => s.notices.some((n) => n.includes('取消')), 5000, 'S6 取消提示'), s.notices.join(' | '));

      await sleep(5000); // 远超 2s SIGKILL 兜底定时器
      const starts = readMockLog().filter((r) => r.event === 'start').length;
      check('S6 停止后不再自动启动新进程', starts === startsBefore, `starts ${startsBefore} → ${starts}`);
      check('S6 排队消息未执行', !readMockLog().some((r) => r.event === 'msg' && r.text === 'S62'), '');
      check('S6 状态回到 idle', s.states[s.states.length - 1] === 'idle', s.states.join(' → '));
      // 旧进程确实被清理（SIGKILL 的进程写不出 exit 记录，直接探活）
      const pid1 = s.inits[0].pid;
      check('S6 旧进程已退出（探活失败）', !pidAlive(pid1), `pid=${pid1}`);
      // 清理完成后可以正常下一次发送
      await postChat(c6, 'S63', { permissionMode: 'plan', extraArgs: '--mock-hang-exit' });
      await waitFor(() => s.results >= 2, 15000, 'S6 清理后重发完成');
      check('S6 清理完成后下一次发送正常完成', s.results === 2, `results=${s.results}`);
      s.close();
    }

    /* ================= 场景 6b：手动 /api/close 释放进程 → procAlive=false 且同连接下次发送自动 --resume ================= */
    {
      const c6b = 'close-' + Date.now();
      const s = openChatStream(c6b);
      await postChat(c6b, 'CL1', { permissionMode: 'bypassPermissions' });
      await waitFor(() => s.results >= 1, 15000, 'S6b 第一轮');
      const pid1 = s.inits[0].pid;
      check('S6b 启动后 state 报告 procAlive=true', s.procAlives[s.procAlives.length - 1] === true && pidAlive(pid1));

      await fetch(`${BASE}/api/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
        body: JSON.stringify({ chatId: c6b }),
      });
      await waitFor(() => !pidAlive(pid1), 5000, 'S6b 子进程退出');
      await waitFor(() => s.procAlives[s.procAlives.length - 1] === false, 5000, 'S6b procAlive=false');
      check('S6b /api/close 终止进程并广播 procAlive=false', !pidAlive(pid1) && s.procAlives[s.procAlives.length - 1] === false);

      await postChat(c6b, 'CL2', { permissionMode: 'bypassPermissions' });
      await waitFor(() => s.results >= 2, 15000, 'S6b 释放后重发完成');
      const i2 = s.inits[s.inits.length - 1];
      check('S6b 释放后同 WS 连接可自动 --resume 恢复', s.inits.length === 2 && i2.pid !== pid1 && argvHas(i2.argv, '--resume', s.inits[0].session_id));
      s.close();
    }

    /* ================= 场景 6c：新建后切走，从侧栏按正式 ID 重开仍是原进程 ================= */
    {
      const tempId = 'n:reopen-' + Date.now();
      const first = openChatStream(tempId);
      await waitFor(() => first.states.length > 0, 5000, 'S6c 首次连接');
      await postChat(tempId, 'REOPEN-1', { permissionMode: 'plan' });
      await waitFor(() => first.inits.length > 0, 5000, 'S6c 获得正式 ID');
      const { session_id: sessionId, pid } = first.inits[0];
      first.close();

      const chatId = 's:' + sessionId;
      const reopened = openChatStream(chatId);
      await waitFor(() => reopened.states.length > 0, 5000, 'S6c 重开首帧');
      check('S6c 重开首帧沿用原进程状态和权限',
        reopened.states[0] === 'running' && reopened.procAlives[0] && reopened.perms[0] === 'plan');
      const extra = await postChat(chatId, 'REOPEN-2', { sessionId, permissionMode: 'plan' });
      check('S6c 按正式 ID 追加消息仍被拒绝（409）', extra.status === 409, `HTTP ${extra.status}`);
      await waitFor(() => reopened.results > 0, 10000, 'S6c 原回合完成');
      check('S6c 新连接接到原回合增量及结果，未双开也未执行追加消息',
        reopened.text.length > 0 && reopened.results === 1 && pidAlive(pid)
        && !logSince('REOPEN-1').some((r) => r.event === 'start' || r.text === 'REOPEN-2'));
      // 模拟另一端在同一正式会话里发图文，临时 ID 所在页和观察者都应同步。
      const desktop = openChatStream(tempId, BASE, 'desktop');
      const phone = openChatStream(chatId, BASE, 'phone');
      await waitFor(() => desktop.states.length && phone.states.length, 5000, 'S6c 两端已订阅');
      const images = [{ mediaType: 'image/png', data: 'YWJj' }];
      const next = await postChat(chatId, 'PHONE-NEXT', { sessionId, pageId: 'phone', permissionMode: 'plan', images });
      const refused = await postChat(tempId, 'DESKTOP-BUSY', { sessionId, pageId: 'desktop', permissionMode: 'plan' });
      await waitFor(() => desktop.results === 1 && phone.results === 1, 10000, 'S6c 多端同步完成');
      const blocks = desktop.userMessages[0] || [];
      check('S6c 另一页只收到一次已发送图文，发送页不重复显示',
        next.status === 200 && desktop.userMessages.length === 1 && phone.userMessages.length === 0
        && blocks[0]?.type === 'image' && blocks[0]?.data === images[0].data && blocks[1]?.text === 'PHONE-NEXT');
      check('S6c 被拒绝的消息未同步，两个页面仍由同一进程回复',
        refused.status === 409 && reopened.userMessages.length === 1 && desktop.inits[0]?.pid === pid
        && phone.inits[0]?.pid === pid && desktop.results === 1 && phone.results === 1);
      desktop.close();
      phone.close();
      reopened.close();
    }

    /* ================= 场景 6d：手动释放或删除时，在旧进程退出前禁止另一标签页发送 ================= */
    for (const deleting of [false, true]) {
      const label = deleting ? 'S6d 删除' : 'S6d 释放';
      const sessionId = (deleting ? 'deleting-' : 'closing-') + Date.now();
      const chatId = 's:' + sessionId;
      const dir = path.join(FAKE_CLAUDE_HOME, 'projects', 'p-cleanup');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, sessionId + '.jsonl');
      fs.writeFileSync(file, JSON.stringify({ type: 'user', sessionId, cwd: ROOT, message: { content: label } }) + '\n');

      const s = openChatStream(chatId);
      await waitFor(() => s.states.length > 0, 5000, label + '首帧');
      await postChat(chatId, label, { sessionId, extraArgs: '--mock-hang-exit' });
      await waitFor(() => s.results === 1 && s.states.at(-1) === 'idle', 15000, label + '前空闲');
      const pid = s.inits[0].pid;
      const cleanup = fetch(BASE + (deleting ? '/api/session/delete' : '/api/close'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
        body: JSON.stringify(deleting ? { id: sessionId } : { chatId }),
      });

      // 等待旧进程收到终止信号，确保检查的是清理窗口，不是生成中或清理完成后。
      const retiring = await waitFor(() => readMockLog().some((r) => r.event === RETIRE_EVENT && r.pid === pid),
        5000, label + '收到退出请求');
      const blocked = await postChat(chatId, label + '中追加', { sessionId, extraArgs: '' });
      check(label + '过程中拒绝并发消息（409）', retiring && pidAlive(pid) && blocked.status === 409,
        `HTTP ${blocked.status}`);
      const response = await cleanup;
      check(label + '成功时旧进程已退出，转录文件状态正确',
        response.status === 200 && !pidAlive(pid) && fs.existsSync(file) === !deleting);
      // 即使接口过早返回，也等到清理窗口结束再核对 mock 的 start/msg 记录。
      await waitFor(() => !pidAlive(pid), 5000, label + '旧进程退出');
      check(label + '期间未启动第二个进程、未投送追加消息',
        !logSince(label).some((r) => r.event === 'start' || r.text === label + '中追加'));

      if (!deleting) {
        const resumed = await postChat(chatId, label + '后重发', { sessionId, extraArgs: '' });
        await waitFor(() => s.results >= 2, 15000, label + '后恢复');
        check(label + '后可在原连接恢复同一会话', resumed.status === 200 && s.results === 2
          && s.inits.length === 2 && s.inits[1].pid !== pid && argvHas(s.inits[1].argv, '--resume', sessionId));
      }
      s.close();
    }

    /* ================= 场景 7：SSE 首帧与后续状态一致报告实际运行配置 ================= */
    {
      const c9 = 'frame-' + Date.now();
      const s = openChatStream(c9);
      await postChat(c9, 'FR1', { permissionMode: 'bypassPermissions', extraArgs: '--mock-hang-exit' });
      await waitFor(() => s.results >= 1, 15000, 'S7 第一轮');
      s.close();

      await postChat(c9, 'FR2', { permissionMode: 'plan', extraArgs: '--mock-hang-exit' }); // 触发重启（旧进程挂住）
      await sleep(400);
      const s2 = openChatStream(c9); // 重启等待中的新连接
      await sleep(700);
      check('S7 新连接首帧报告进程实际配置（旧进程 bypass）', s2.perms[0] === 'bypassPermissions', s2.perms.join(','));
      await waitFor(() => s2.results >= 1, 20000, 'S7 重启完成');
      check('S7 重启后状态帧报告新配置 plan', s2.perms[s2.perms.length - 1] === 'plan', s2.perms.join(','));
      s2.close();
    }

    /* ================= 空闲回收 & resume ================= */
    {
      const c7 = 'reap-' + Date.now();
      const s = openChatStream(c7);
      await postChat(c7, 'R1', { permissionMode: 'bypassPermissions' });
      await waitFor(() => s.results >= 1, 15000, 'reap 第一轮');
      check('流式增量有内容', s.text.length > 20, `${s.text.length} 字符`);
      await waitFor(() => s.exits.length >= 1, (IDLE_SEC + 6) * 1000, '空闲回收');
      check('空闲超时后进程被回收', s.exits.length >= 1, `exits=${s.exits.length}`);
      await postChat(c7, 'R2', { permissionMode: 'bypassPermissions' });
      await waitFor(() => s.results >= 2, 15000, 'reap 第二轮');
      check('回收后自动 --resume 恢复', s.inits.length === 2 && s.results === 2, `inits=${s.inits.length} results=${s.results}`);
      check('会话 ID 保持一致', s.inits[0].session_id === s.inits[1].session_id, String(s.inits[1]?.session_id).slice(0, 8));
      s.close();
    }

    /* ================= 场景 8：服务退出等待子进程清理 ================= */
    {
      // 独立的第二个服务实例（自己的临时配置目录），mock 忽略 SIGTERM 且保持静默
      const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-test-shutdown-'));
      const fakeHome2 = path.join(tmp2, 'claude-home');
      fs.mkdirSync(path.join(fakeHome2, 'projects'), { recursive: true });
      const port2 = PORT + 1;
      const base2 = `http://127.0.0.1:${port2}`;
      const srv2 = spawn(process.execPath, [
        path.join(ROOT, 'server', 'index.js'),
        '--port', String(port2), '--open', 'false', '--token', TOKEN,
      ], {
        env: { ...TEST_ENV, CLAUDE_EXE: path.join(__dirname, 'mock-claude.js'), CLAUDE_CONFIG_DIR: fakeHome2, MOCK_LOG },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let ready2 = false;
      srv2.stdout.on('data', (d) => { if (String(d).includes('ready')) ready2 = true; });
      await waitFor(() => ready2, 10000, 'S8 第二服务启动');

      const c8 = 'shutdown-' + Date.now();
      const s8 = openChatStream(c8, base2);
      await postChat(c8, 'D1', { permissionMode: 'bypassPermissions', extraArgs: '--mock-hang-exit' }, base2);
      await waitFor(() => s8.results >= 1, 15000, 'S8 消息完成');
      const childPid = s8.inits[0].pid;
      check('S8 子进程在运行中', pidAlive(childPid), `pid=${childPid}`);

      srv2.kill('SIGTERM'); // 服务退出：应等待子进程清理（SIGTERM 被忽略 → 2s SIGKILL 兜底）
      await waitFor(() => !pidAlive(childPid), 8000, 'S8 子进程清理');
      check('S8 服务退出后子进程已被清理', !pidAlive(childPid), `pid=${childPid}`);
      await waitFor(() => !pidAlive(srv2.pid), 8000, 'S8 服务进程退出');
      check('S8 服务进程已退出', !pidAlive(srv2.pid), `pid=${srv2.pid}`);
      s8.close();
      fs.rmSync(tmp2, { recursive: true, force: true });
    }

    /* ================= 列表变化推送 ================= */
    {
      let sessionsChanged = 0;
      const lws = new WebSocket(BASE.replace(/^http/, 'ws') + `/api/sessions/events?token=${TOKEN}`);
      lws.onmessage = (ev) => {
        try {
          if (JSON.parse(String(ev.data)).k === 'sessions-changed') sessionsChanged++;
        } catch { /* ignore */ }
      };
      await sleep(300);
      const c8 = 'push-' + Date.now();
      const s = openChatStream(c8);
      await postChat(c8, 'PU1', { permissionMode: 'bypassPermissions' });
      await waitFor(() => s.results >= 1, 15000, 'push result');
      await waitFor(() => sessionsChanged >= 1, 5000, 'sessions-changed');
      check('会话列表变化推送', sessionsChanged >= 1, `收到 ${sessionsChanged} 次`);
      s.close();
      try { lws.close(); } catch { /* ignore */ }
    }

    /* ================= 多模态图片发送 & 历史图片回放 ================= */
    {
      const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

      // 校验拒绝：空消息、危险 SVG、超上限数量
      const emptyReq = await postChat('img-bad', '   ', { images: [] });
      check('空文本且无图片被拒绝（400）', emptyReq.status === 400, `HTTP ${emptyReq.status}`);
      const svgReq = await postChat('img-bad', 'svg', { images: [{ mediaType: 'image/svg+xml', data: png1x1 }] });
      check('SVG 图片格式被拒绝防 XSS（400）', svgReq.status === 400, `HTTP ${svgReq.status}`);
      const tooMany = await postChat('img-bad', 'many', {
        images: Array.from({ length: 7 }, () => ({ mediaType: 'image/png', data: png1x1 })),
      });
      check('超过 6 张图片被拒绝（400）', tooMany.status === 400, `HTTP ${tooMany.status}`);

      // 图文混发 + 纯图片发送 → 真实写入子进程 stdin
      const cImg = 'img-' + Date.now();
      const sImg = openChatStream(cImg);
      const r1 = await postChat(cImg, 'IMG-图文混发', {
        permissionMode: 'bypassPermissions',
        images: [{ mediaType: 'image/png', data: png1x1 }],
      });
      await waitFor(() => sImg.results >= 1, 15000, '图文混发完成');
      const r2 = await postChat(cImg, '', {
        permissionMode: 'bypassPermissions',
        images: [{ mediaType: 'image/webp', data: png1x1 }],
      });
      await waitFor(() => sImg.results >= 2, 15000, '纯图发送完成');
      const imgLogs = readMockLog().filter((r) => r.event === 'msg' && Array.isArray(r.images));
      check('图文混发进入子进程（含 image/png 与文本）',
        r1.status === 200 && imgLogs.some((r) => r.text === 'IMG-图文混发' && r.images[0] === 'image/png'));
      check('纯图片发送进入子进程（空文本不报错）',
        r2.status === 200 && imgLogs.some((r) => r.text === '' && r.images[0] === 'image/webp'));
      sImg.close();

      // 历史 .jsonl 图片回放 + 纯图首条标题兜底 + 过滤非法格式
      const sid = 'sess-img-' + Date.now();
      const projDir = path.join(FAKE_CLAUDE_HOME, 'projects', 'p-img');
      fs.mkdirSync(projDir, { recursive: true });
      const transcriptLines = [
        JSON.stringify({
          type: 'user',
          sessionId: sid,
          cwd: ROOT,
          message: {
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png1x1 } },
              { type: 'image', source: { type: 'base64', media_type: 'image/svg+xml', data: png1x1 } },
            ],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          message: { id: 'm1', model: 'mock-model', content: [{ type: 'text', text: '这是一张 1x1 图片' }] },
        }),
      ];
      fs.writeFileSync(path.join(projDir, `${sid}.jsonl`), transcriptLines.join('\n') + '\n');

      const listItem = JSON.parse((await get('/api/sessions')).body).sessions.find((x) => x.id === sid);
      check('纯图首条会话列表标题回退为 [图片]', listItem?.title === '[图片]', String(listItem?.title));

      const detail = JSON.parse((await get('/api/session?id=' + sid)).body);
      const userBlocks = detail?.items?.[0]?.blocks || [];
      check('历史回放还原合法图片块并剥离 SVG',
        userBlocks.length === 1 && userBlocks[0].type === 'image'
        && userBlocks[0].mediaType === 'image/png' && userBlocks[0].data === png1x1,
        JSON.stringify(userBlocks.map((b) => b.type + ':' + b.mediaType)));
    }

    /* 复制的记录、文件名和内容不一致、旧页面引用已替换的文件都不能误操作 */
    {
      const base = path.join(FAKE_CLAUDE_HOME, 'projects');
      const write = (dir, name, id) => {
        fs.mkdirSync(path.join(base, dir), { recursive: true });
        const file = path.join(base, dir, name + '.jsonl');
        fs.writeFileSync(file, JSON.stringify({ type: 'user', sessionId: id, cwd: dir, message: { content: dir } }) + '\n');
        return file;
      };
      const edit = (action, id, recordKey) => fetch(BASE + '/api/session/' + action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
        body: JSON.stringify({ id, recordKey, title: '不能误改' }),
      });
      const id = 'duplicate';
      const a = write('copy-a', id, id);
      const b = write('copy-b', id, id);
      const rows = JSON.parse((await get('/api/sessions')).body).sessions.filter(x => x.id === id);
      const keyB = rows.find(x => x.cwd === 'copy-b')?.recordKey;
      check('同 ID 的两个记录拥有不同的文件标识', !!keyB && new Set(rows.map(x => x.recordKey)).size === 2);
      check('打开和重命名遇到同名副本时拒绝猜测目标',
        (await get('/api/session?id=' + id)).status === 409 && (await edit('rename', id, keyB)).status === 409);
      check('删除有歧义的会话时两份记录均保留',
        (await edit('delete', id)).status === 409 && (await edit('delete', id, keyB)).status === 409
        && fs.existsSync(a) && fs.existsSync(b));
      fs.renameSync(b, b + '.bak');
      check('原记录已移走时旧列表不能误删另一份记录', (await edit('delete', id, keyB)).status === 409 && fs.existsSync(a));
      const mismatch = write('copy-b', 'mismatch', 'other-id');
      check('文件名与会话 ID 不符时拒绝删除', (await edit('delete', 'mismatch')).status === 409 && fs.existsSync(mismatch));
    }

    await checkSessionFlags();
    await require('./search-checks')({ BASE, TOKEN, FAKE_CLAUDE_HOME, AUDIT_LOG, check, get });
    await require('./export-checks')({ BASE, TOKEN, FAKE_CLAUDE_HOME, AUDIT_LOG, check, get });

    /* ================= 会话重命名 / 删除（含杀活进程） & 上下文 Token 水位 ================= */
    {
      const sid = 'sess-mgmt-' + Date.now();
      const projDir = path.join(FAKE_CLAUDE_HOME, 'projects', 'p-mgmt');
      fs.mkdirSync(projDir, { recursive: true });
      const file = path.join(projDir, `${sid}.jsonl`);
      fs.writeFileSync(file, [
        JSON.stringify({ type: 'user', sessionId: sid, cwd: ROOT, message: { role: 'user', content: '初始自动标题' } }),
        JSON.stringify({
          type: 'assistant',
          message: { id: 'a1', model: 'claude-sonnet', content: [{ type: 'text', text: 'r1' }], usage: { input_tokens: 10000, output_tokens: 200 } },
        }),
        JSON.stringify({
          type: 'assistant',
          message: {
            id: 'a2',
            model: 'claude-sonnet',
            content: [{ type: 'text', text: 'r2' }],
            usage: { input_tokens: 500, cache_creation_input_tokens: 4500, cache_read_input_tokens: 40000, output_tokens: 1000 },
          },
        }),
      ].join('\n') + '\n');

      // 上下文水位取最新一轮 assistant 的含缓存总和（500+4500+40000+1000=46000），不与上一轮累加
      const det = JSON.parse((await get('/api/session?id=' + sid)).body);
      check('历史回放计算最新一轮含缓存上下文 Token', det.contextTokens === 46000, `contextTokens=${det.contextTokens}`);

      // 非法 ID 防路径穿越
      const badId = await fetch(`${BASE}/api/session/rename`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
        body: JSON.stringify({ id: '../evil', title: 'x' }),
      });
      check('重命名非法会话 ID 被拒（400）', badId.status === 400, `HTTP ${badId.status}`);

      // 自定义重命名 & 清空恢复默认标题
      const ren1 = await fetch(`${BASE}/api/session/rename`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
        body: JSON.stringify({ id: sid, title: '  我的自定义标题  ' }),
      });
      const afterRen1 = JSON.parse((await get('/api/sessions')).body).sessions.find((x) => x.id === sid);
      check('自定义重命名覆盖列表标题', ren1.status === 200 && afterRen1?.title === '我的自定义标题' && afterRen1?.customTitle === '我的自定义标题');

      await fetch(`${BASE}/api/session/rename`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
        body: JSON.stringify({ id: sid, title: '   ' }),
      });
      const afterClear = JSON.parse((await get('/api/sessions')).body).sessions.find((x) => x.id === sid);
      check('清空自定义标题后恢复原自动标题', afterClear?.title === '初始自动标题' && !afterClear?.customTitle);

      // 给该会话挂一个活跃子进程，再执行删除：必须先杀进程再删文件
      const chatKey = 's:' + sid;
      const sDel = openChatStream(chatKey);
      await postChat(chatKey, 'DEL-ALIVE', { sessionId: sid, permissionMode: 'bypassPermissions' });
      await waitFor(() => sDel.results >= 1, 15000, '删除前启动常驻子进程');
      const livePid = sDel.inits[0].pid;
      check('删除前会话关联子进程存活', pidAlive(livePid), `pid=${livePid}`);

      const delRes = await fetch(`${BASE}/api/session/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
        body: JSON.stringify({ id: sid }),
      });
      const afterDel = JSON.parse((await get('/api/sessions')).body).sessions.find((x) => x.id === sid);
      check('删除会话同时终止关联子进程并移除转录文件',
        delRes.status === 200 && !pidAlive(livePid) && !fs.existsSync(file) && !afterDel);
      sDel.close();
    }
  } finally {
    srv.kill();
    await waitFor(() => !pidAlive(srv.pid), 8000, '测试服务清理');
    // 仅清理本次测试日志记录的子进程，不能杀掉其他并行测试的 mock。
    const exited = new Set(readMockLog().filter((r) => r.event === 'exit').map((r) => r.pid));
    for (const pid of new Set(readMockLog().filter((r) => r.event === 'start').map((r) => r.pid))) {
      if (!exited.has(pid) && pidAlive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ } }
    }
    await sleep(500);
    for (let i = 0; i < 5; i++) {
      try { fs.rmSync(TMP, { recursive: true, force: true }); break; } catch { await sleep(300); }
    }
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} 通过`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('测试异常：', e); process.exit(1); });
