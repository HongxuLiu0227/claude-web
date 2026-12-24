'use strict';
/* HTTP 层：Express 路由 + 静态服务 + 自检/启动。
 *   GET  /api/bootstrap         启动信息（CLI 路径/版本/支持的权限/默认 cwd）
 *   GET  /api/sessions          历史会话列表
 *   POST /api/cli/models        查询 CLI 可选模型与思考强度
 *   POST /api/cli/quota         查询当前 CLI 账号的剩余额度和重置时间
 *   POST /api/cli/sessions      查看指定目录的终端会话，传 sessionId 则导入该会话的文本记录
 *   POST /api/sessions/search   历史消息全文搜索 {query,favoritesOnly?,offset?}
 *   GET  /api/session?id=       单个会话回放
 *   POST /api/session/export    导出 Markdown {id,recordKey}
 *   POST /api/session/flags     设置置顶或收藏 {id,recordKey,pinned?,favorite?}
 *   WS   /api/events            单个 chat 的事件流（WebSocket）
 *   WS   /api/sessions/events   全局列表变化通知（WebSocket）
 *   POST /api/chat              发消息 {chatId,cwd,text,provider?,sessionId?,permissionMode?,model?,effort?,extraArgs?,requestId?,deliveryEpoch?}
 *   POST /api/delivery          查投递回执并封存未到达的编号 {chatId,requestId,deliveryEpoch}
 *   POST /api/approval          回答当前进程发起的一次工具审批 {chatId,approvalId,decision}
 *   POST /api/stop              interrupt 当前回合
 *   POST /api/close             关闭会话、杀子进程
 *   POST /api/pick-folder       系统目录选择对话框
 *   POST /api/folders           远程工作目录列表与选择
 * 除静态资源外全部需要访问令牌（query.token 或 Authorization: Bearer）。 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const express = require('express');

const {
  argv, ROOT, WEB_DIST, CLAUDE_HOME, PROJECTS_DIR,
  PORT, HOST, TOKEN, PASSWORD,
  REMOTE_CAP, ALLOW_REMOTE_BYPASS,
} = require('./config');
const {
  scanSessions, resolveTranscript, readSession, renameSession, deleteSessionFile, watchTranscripts, validNativeId,
} = require('./transcripts');
const { loadSessionFlags, setSessionFlags } = require('./session-flags');
const { searchMessages } = require('./search');
const { exportSession } = require('./export');
const {
  normalizeImages, chats, getChat, findChat, forgetChat, applyRemotePolicy, submitMessage, stopChat,
  terminateChat, broadcastState, shutdownAll, log,
} = require('./claude');
const { providers, probeProviders } = require('./providers');
const { readNativeSessions } = require('./cli-history');
const { readModelOptions } = require('./model-options');
const { readQuota } = require('./quota');
const { readClaudeOptions } = require('./claude-options');
const { globalClients, attach, broadcastSessionsChanged } = require('./channel');
const { WebSocketServer } = require('ws');
const http = require('http');
const {
  auth, createSession, checkSession, destroySession, trackSessionClient,
  loginAllowed, loginFailed, loginSucceeded, clientIp,
  parseCookies, safeEqual, validToken, allowedWsOrigin, COOKIE_NAME,
} = require('./auth');
const audit = require('./audit');
const { startTunnel } = require('./tunnel');
const { createDeliveryLedger } = require('./delivery');
const { validDecision } = require('./approvals');
const { createFolderBrowser } = require('./folders');
const deliveries = createDeliveryLedger();

function exists(p) { try { fs.accessSync(p); return true; } catch { return false; } }
function isDirectory(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }

/* ------------------------------------------------------------------ */
/* Express app                                                         */
/* ------------------------------------------------------------------ */

const app = express();
app.disable('x-powered-by');

/* 安全响应头：防 token 随外链 Referer 泄漏、防 MIME 嗅探、防被嵌进钓鱼 iframe */
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'no-referrer');
  next();
});

/* --- 登录（在鉴权中间件之前，必须是开放的） --- */
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
app.use(express.json({ limit: MAX_MESSAGE_BYTES }));
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: '消息总大小超限，请减少图片或缩短文字后重试。' });
  }
  next(err);
});

app.post('/api/login', (req, res) => {
  const ip = clientIp(req);
  if (!loginAllowed(ip)) {
    audit('login-locked', { ip });
    return res.status(429).json({ error: '失败次数过多，请 60 秒后再试' });
  }
  const password = String((req.body || {}).password || '');
  if (!safeEqual(password, PASSWORD)) {
    loginFailed(ip);
    audit('login-failed', { ip });
    return res.status(401).json({ error: '密码错误' });
  }
  loginSucceeded(ip);
  const sid = createSession();
  const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted;
  res.set('Set-Cookie', `${COOKIE_NAME}=${encodeURIComponent(sid)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${7 * 24 * 3600}${secure ? '; Secure' : ''}`);
  audit('login-ok', { ip });
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  const sid = parseCookies(req)[COOKIE_NAME];
  destroySession(sid);
  const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted;
  res.set('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`);
  if (sid) audit('logout', { ip: clientIp(req) });
  res.json({ ok: true });
});

app.use('/api', auth); // 除 login/logout 外所有 API 都要令牌或会话

/* WebSocket 与 HTTP 共用同一个 server（升级请求在 handleUpgrade 里单独鉴权） */
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', handleUpgrade);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

/* 静态资源（web/dist）。不用 express.static：保持原有的目录穿越防护语义 */
function serveStatic(req, res) {
  let rel;
  try { rel = decodeURIComponent(req.path); } catch { return res.sendStatus(400); }
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.normalize(path.join(WEB_DIST, rel));
  // 注意要带分隔符比较：裸 startsWith 会放过 dist2/ 这类同前缀的兄弟目录
  if (!file.startsWith(WEB_DIST + path.sep)) return res.sendStatus(403);
  fs.readFile(file, (err, data) => {
    if (err) {
      // 前端还没构建时给个可读的占位页，而不是裸 404
      if (rel === '/index.html' && !exists(WEB_DIST)) {
        res.type('text/html; charset=utf-8').send(
          '<meta charset="utf-8"><p style="font-family:monospace;margin:2em">'
          + '前端尚未构建：在项目根目录运行 <b>npm install && npm run build</b> 后刷新本页。</p>');
        return;
      }
      res.sendStatus(404);
      return;
    }
    res.set('Content-Type', MIME[path.extname(file).toLowerCase()] || 'application/octet-stream');
    res.set('Cache-Control', 'no-cache');
    res.send(data);
  });
}

/* --- 启动信息 --- */
app.get('/api/bootstrap', async (req, res) => {
  const list = await probeProviders();
  const claude = list.find(p => p.id === 'claude');
  res.json({
    providers: list,
    modelOptions: true,
    quota: true,
    // 保留原字段，旧页面仍按 Claude 的能力工作。
    claude: claude.bin,
    claudeVersion: claude.version,
    claudeHome: CLAUDE_HOME,
    defaultCwd: process.cwd(),
    home: os.homedir(),
    permissionModes: claude.permissionModes,
    platform: process.platform,
    remoteCap: REMOTE_CAP,
    remoteFolders: REMOTE_CAP,
    maxMessageBytes: MAX_MESSAGE_BYTES,
    deliveryEpoch: deliveries.epoch,
    cookieAuth: checkSession(parseCookies(req)[COOKIE_NAME]),
  });
});

/* --- 会话列表 --- */
app.get('/api/sessions', (req, res) => {
  let flags = {};
  try { flags = loadSessionFlags(); } catch { /* 标记损坏时仍可打开历史会话，写入时明确报错 */ }
  const activeBySession = new Map();
  for (const chat of chats.values()) {
    if (chat.status !== 'running' && chat.status !== 'starting') continue;
    if (chat.sessionId) activeBySession.set(chat.sessionId, chat);
    if (chat.id.startsWith('s:')) activeBySession.set(chat.id.slice(2), chat);
  }
  const sessions = scanSessions().map((s) => {
    const marks = !s.conflict && flags[s.recordKey];
    if (marks) {
      s.pinnedAt = marks.pinnedAt;
      s.favorite = marks.favorite;
    }
    const active = activeBySession.get(s.id);
    if (active) {
      s.activeStatus = active.status;
      if (active.proc?.approvals?.size) s.pendingApproval = true;
    }
    return s;
  });
  res.json({ sessions, claudeHome: CLAUDE_HOME });
});

/* 搜索词只放请求体，不进入 URL 和审计日志。 */
app.post('/api/sessions/search', searchMessages);

// 每个 CLI 在独立的空目录里探测，模型目录与聊天工作目录无关。并发打开只启动一次。
const catalogs = new Map();
function catalogFor(provider) {
  const last = catalogs.get(provider);
  if (last && last.until > Date.now()) return last.promise;
  const signal = AbortSignal.timeout(20000);
  const promise = provider === 'claude' ? readClaudeOptions(signal) : readModelOptions({ provider }, signal);
  catalogs.set(provider, { promise, until: Date.now() + 60000 });
  promise.catch(() => { if (catalogs.get(provider)?.promise === promise) catalogs.delete(provider); });
  return promise;
}

function validModel(model) {
  return typeof model === 'string' && model.length <= 256 && !/[\x00-\x1f\x7f]/.test(model) && !model.trim().startsWith('-');
}

app.post('/api/cli/models', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { provider, model = '' } = req.body || {};
  if (typeof provider !== 'string' || !Object.hasOwn(providers, provider) || !providers[provider].bin || !validModel(model)) {
    return res.status(400).json({ error: '请检查 CLI 和模型 ID' });
  }
  try {
    const data = await catalogFor(provider);
    const selected = data.models.find(m => m.id === model.trim());
    res.json(model.trim() ? { ...data, efforts: selected?.efforts ?? [], defaultEffort: selected?.defaultEffort } : data);
  } catch (err) {
    res.status(503).json({ error: '无法查询模型列表：' + err.message });
  }
});

app.post('/api/cli/quota', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { provider, refresh = false } = req.body || {};
  if (typeof provider !== 'string' || !Object.hasOwn(providers, provider) || typeof refresh !== 'boolean'
      || !(await probeProviders()).some(p => p.id === provider && p.version)) {
    return res.status(400).json({ error: '请检查所选 CLI 和刷新选项' });
  }
  try {
    res.json({ provider, ...await readQuota(provider, refresh) });
  } catch {
    res.status(503).json({ error: '暂时无法读取额度，请检查主机上的 CLI 版本和登录状态' });
  }
});

app.post('/api/cli/sessions', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { provider, cwd, cursor, sessionId } = req.body || {};
  if (!['codex', 'antigravity'].includes(provider) || typeof cwd !== 'string' || !cwd || !isDirectory(cwd)
      || (cursor != null && (typeof cursor !== 'string' || cursor.length > 4096))
      || (sessionId != null && !validNativeId(sessionId))) {
    return res.status(400).json({ error: '请检查 CLI、工作目录和会话标识' });
  }
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  try {
    const data = await readNativeSessions({ provider, cwd: path.resolve(cwd), cursor, sessionId }, controller.signal);
    if (!res.destroyed) res.json(data);
  } catch (err) {
    if (!res.destroyed) res.status(409).json({ error: '无法读取终端会话：' + err.message });
  }
});

/* --- 单个会话内容 --- */
app.get('/api/session', (req, res) => {
  const target = resolveTranscript(String(req.query.id || ''), req.query.recordKey);
  if (target.error) return res.status(target.status).json({ error: target.error });
  const data = readSession(target);
  if (!data) return res.status(404).json({ error: '找不到该会话记录' });
  res.json(data);
});

/* 仅返回当前记录的 Markdown 快照，由浏览器保存文件。 */
app.post('/api/session/export', exportSession);

/* --- 重命名历史会话（自定义标题落盘 ~/.claude-web/titles.json，不改动原 .jsonl） --- */
app.post('/api/session/rename', (req, res) => {
  const body = req.body || {};
  const id = String(body.id || '');
  const target = resolveTranscript(id, body.recordKey);
  if (target.error) return res.status(target.status).json({ error: target.error });
  const r = renameSession(target, body.title);
  audit('session-rename', { ip: clientIp(req), sessionId: id, title: r.customTitle || '' });
  res.json({ ok: true, ...r });
});

app.post('/api/session/flags', (req, res) => {
  const { id, recordKey, pinned, favorite } = req.body || {};
  if (typeof id !== 'string' || typeof recordKey !== 'string' || !recordKey
      || (pinned === undefined && favorite === undefined)
      || (pinned !== undefined && typeof pinned !== 'boolean')
      || (favorite !== undefined && typeof favorite !== 'boolean')) {
    return res.status(400).json({ error: '请提供会话标识和布尔值类型的置顶或收藏状态' });
  }
  const target = resolveTranscript(id, recordKey);
  if (target.error) return res.status(target.status).json({ error: target.error });
  let flags;
  try {
    flags = setSessionFlags(target.recordKey, { pinned, favorite });
  } catch {
    return res.status(500).json({ error: '无法保存会话标记，请检查 ~/.claude-web/session-flags.json 的格式和读写权限' });
  }
  if (flags.changed) {
    broadcastSessionsChanged({ listOnly: true });
    audit('session-flags', { ip: clientIp(req), sessionId: id, pinned: !!flags.pinnedAt, favorite: flags.favorite });
  }
  res.json({ ok: true, id, recordKey, pinnedAt: flags.pinnedAt, favorite: flags.favorite });
});

/* --- 删除历史会话（先终止关联活跃子进程，再删 .jsonl、标题和标记） --- */
app.post('/api/session/delete', async (req, res) => {
  const id = String((req.body || {}).id || '');
  const target = resolveTranscript(id, req.body?.recordKey);
  if (target.error) return res.status(target.status).json({ error: target.error });
  const chat = findChat('s:' + id);
  if (chat && !(await terminateChat(chat))) {
    return res.status(409).json({ error: '尚未确认后台进程退出，会话记录已保留。' });
  }
  const current = resolveTranscript(id, target.recordKey);
  if (current.error) return res.status(current.status).json({ error: current.error });
  if (!deleteSessionFile(current)) return res.status(500).json({ error: '未能删除会话记录' });
  try {
    setSessionFlags(current.recordKey, { pinned: false, favorite: false });
  } catch {
    // 转录已经删除。损坏的标记文件留给用户处理，残余标记不会被新文件继承。
    console.warn('[claude-web] 未能清理会话标记，请检查 ~/.claude-web/session-flags.json');
  }
  if (chat) {
    for (const ws of chat.clients) { try { ws.close(1000, 'session-deleted'); } catch { /* ignore */ } }
    forgetChat(chat);
  }
  audit('session-delete', { ip: clientIp(req), sessionId: id });
  res.json({ ok: true });
});

/* --- 实时事件通道（WebSocket，见文件头说明） ---
 * 两条逻辑通道共用 upgrade 处理：
 *   /api/events?chatId=xx       单个 chat 的事件流
 *   /api/sessions/events        全局列表变化通知
 * 浏览器 WebSocket 不能自定义请求头，token 走 query（与旧 SSE 一致）。 */
function handleUpgrade(req, socket, head) {
  let url;
  try {
    url = new URL(req.url, 'http://127.0.0.1');
  } catch {
    socket.destroy();
    return;
  }
  if (!allowedWsOrigin(req)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }
  /* WS 鉴权：会话 Cookie（登录后的浏览器）或 query token（脚本/兼容） */
  const sid = parseCookies(req)[COOKIE_NAME];
  const cookieAuthed = checkSession(sid);
  if (!cookieAuthed && !validToken(url.searchParams.get('token') || '')) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  const onUpgrade = (ws, clients) => {
    attach(ws, clients);
    if (cookieAuthed) trackSessionClient(sid, ws); // 登出时撤销该会话的所有 WS
  };

  if (url.pathname === '/api/sessions/events') {
    wss.handleUpgrade(req, socket, head, (ws) => onUpgrade(ws, globalClients));
    return;
  }
  if (url.pathname === '/api/events') {
    const chatId = url.searchParams.get('chatId') || '';
    if (!chatId) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    const chat = getChat(chatId, url.searchParams.get('cwd') || '');
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.pageId = url.searchParams.get('pageId');
      onUpgrade(ws, chat.clients);
      ws.on('close', () => {
        if (!chat.proc && !chat.restarting && !chat.clients.size && !chat.sessionId && chats.get(chat.id) === chat) {
          forgetChat(chat);
        }
      });
      broadcastState(chat); // 首帧与后续广播同一语义：报告进程的实际运行配置
    });
    return;
  }
  socket.destroy();
}

// 新对话的正式会话 ID 在 CLI 的 init 事件到达后才能补全。回执不持有 chat 或进程。
function receiptSession(result, chatId) {
  if (result.status !== 'accepted') return null;
  return result.sessionId ?? findChat(chatId)?.sessionId ?? null;
}

/* 此查询会封存尚未到达的请求，因此使用 POST。服务重启或回执过期时只能返回未知。 */
app.post('/api/delivery', (req, res) => {
  const result = deliveries.reserve(req.body || {});
  if (result.status === 'invalid') return res.status(400).json({ error: '投递编号无效' });
  res.json({
    status: result.status === 'new' ? 'rejected' : result.status,
    deliveryEpoch: deliveries.epoch,
    sessionId: receiptSession(result, req.body.chatId),
  });
});

/* --- 发送消息 ---
 * 准入原则：先构造本次请求并检查是否可接受，通过前不更新 chat 的权限/模型/额外参数。 */
app.post('/api/chat', async (req, res) => {
  const body = req.body || {};
  const chatId = body.chatId;
  if (typeof chatId !== 'string' || !chatId) return res.status(400).json({ error: 'missing chatId' });
  // 兼容旧客户端。新请求在任何会话改动前去重，后续提前返回的 4xx 均保留拒绝回执。
  let receipt;
  if (body.requestId !== undefined || body.deliveryEpoch !== undefined) {
    const result = deliveries.reserve(body);
    if (result.status === 'invalid') return res.status(400).json({ error: '投递编号无效' });
    if (result.status === 'accepted') return res.json({ ok: true, sessionId: receiptSession(result, chatId) });
    if (result.status === 'unknown') {
      return res.status(409).json({ error: '投递编号已过期，请核对会话后重试。', deliveryEpoch: deliveries.epoch });
    }
    if (result.status === 'rejected') return res.status(409).json({ error: '此投递编号已失效，本条消息未执行。' });
    receipt = result.receipt;
  }
  const imgCheck = normalizeImages(body.images);
  if (!imgCheck.ok) return res.status(400).json({ error: imgCheck.error });
  const text = String(body.text || '');
  if (!text.trim() && !imgCheck.images.length) {
    return res.status(400).json({ error: '消息内容不能为空' });
  }
  const provider = body.provider === undefined ? 'claude' : body.provider;
  if (typeof provider !== 'string' || !Object.hasOwn(providers, provider)) {
    return res.status(400).json({ error: '未知的 CLI' });
  }
  const { modes } = providers[provider];
  if (!providers[provider].bin) {
    return res.status(400).json({ error: '主机未检测到 ' + providers[provider].name + '，请运行 npm run doctor' });
  }
  if (provider !== 'claude' && body.permissionMode !== undefined && !modes.includes(body.permissionMode)) {
    return res.status(400).json({ error: '所选 CLI 不支持此权限模式' });
  }
  if (body.model !== undefined && !validModel(body.model)) {
    return res.status(400).json({ error: '模型 ID 无效' });
  }
  const effort = body.effort;
  if (effort !== undefined && effort !== '' && (typeof effort !== 'string'
      || !/^[a-z][a-z0-9_-]{0,31}$/.test(effort)
      || (provider === 'claude' && !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)))) {
    return res.status(400).json({ error: '思考强度无效' });
  }
  const chat = getChat(chatId);

  const msg = {
    provider,
    recordKey: typeof body.recordKey === 'string' ? body.recordKey : '',
    text,
    pageId: typeof body.pageId === 'string' ? body.pageId : '',
    images: imgCheck.images,
    cwd: typeof body.cwd === 'string' ? body.cwd : '',
    sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
    permissionMode: modes.includes(body.permissionMode) ? body.permissionMode :
      (provider === 'claude' ? chat.permissionMode : 'manual'),
    model: typeof body.model === 'string' ? body.model.trim() : chat.model,
    effort: effort ?? '',
    extraArgs: provider === 'claude' ? (typeof body.extraArgs === 'string' ? body.extraArgs : chat.extraArgs) : '',
  };

  /* 远程默认人工审批。全自动和额外参数的限制也在构造 CLI 参数时执行。 */
  applyRemotePolicy(chat, msg);

  // cwd 只在新会话（无进程）时可由请求指定；已有进程/清理中的会话沿用 chat.cwd
  const targetCwd = (msg.cwd && !chat.proc) ? msg.cwd : chat.cwd;
  if (provider !== 'claude' && msg.cwd && chat.proc && path.relative(chat.cwd, msg.cwd)) {
    return res.status(409).json({ error: '工作目录与运行中的会话不一致。' });
  }
  if (!targetCwd || !isDirectory(targetCwd)) {
    return res.status(400).json({ error: '工作目录不存在：' + (targetCwd || '(空)') });
  }
  msg.cwd = provider === 'claude' ? targetCwd : path.resolve(targetCwd);

  // submitMessage 同步执行，若意外抛错，不能把已经可能写入 stdin 的请求当作未发送。
  if (receipt) receipt.status = 'unknown';
  const submitted = submitMessage(chat, msg);
  const r = submitted.admission ? await submitted.admission : submitted;
  if (r && r.ok === false) {
    if (receipt) receipt.status = 'rejected';
    audit('chat-rejected', { ip: clientIp(req), chatId, reason: r.reason });
    return res.status(409).json({ error: r.reason });
  }
  // 受理包含改配置后等待重启的消息，不代表 CLI 已经执行完毕。
  if (receipt) {
    receipt.status = 'accepted';
    receipt.sessionId = chat.sessionId;
  }
  audit('chat', {
    ip: clientIp(req),
    provider,
    chatId,
    cwd: chat.cwd,
    permissionMode: msg.permissionMode,
    ...(msg.images.length ? { images: msg.images.length } : {}),
    text: msg.text.slice(0, 80),
  });
  res.json({ ok: true, provider, sessionId: chat.sessionId, cwd: chat.cwd });
});

/* --- 只回答已经存在的审批请求，不创建会话、不接收任何工具输入 --- */
app.post('/api/approval', (req, res) => {
  if (!validDecision(req.body)) return res.status(400).json({ error: '审批参数无效' });
  const { chatId, approvalId, decision } = req.body;
  const chat = findChat(chatId);
  const result = chat?.proc?.approvals?.decide(approvalId, decision);
  if (!result) return res.status(409).json({ error: '此审批已处理或已失效。' });
  audit('approval', { ip: clientIp(req), chatId, approvalId, decision, tool: result.toolName, sent: result.ok });
  if (!result.ok) return res.status(503).json({ error: '无法提交审批，请检查会话状态。' });
  res.json({ ok: true });
});

/* --- 停止 --- */
app.post('/api/stop', (req, res) => {
  const chat = findChat((req.body || {}).chatId);
  if (chat) stopChat(chat);
  res.json({ ok: true });
});

/* --- 关闭会话（取消待执行重启与定时器，终止进程；若有在线客户端则保留连接以便下次 --resume） --- */
app.post('/api/close', async (req, res) => {
  const chat = findChat((req.body || {}).chatId);
  if (chat) {
    const hadSession = !!(chat.sessionId || chat.id.startsWith('s:'));
    if (!(await terminateChat(chat))) {
      return res.status(409).json({ error: '后台进程仍在退出，暂时无法发送消息。' });
    }
    if (!chat.proc) broadcastState(chat);
    if (!chat.clients.size) forgetChat(chat);
    if (hadSession) broadcastSessionsChanged();
  }
  res.json({ ok: true });
});

/* --- 选择文件夹 --- */
app.post('/api/folders', createFolderBrowser(REMOTE_CAP, argv['browse-root']));

app.post('/api/pick-folder', async (req, res) => {
  if (REMOTE_CAP) {
    return res.status(403).json({ error: '远程访问时请使用网页中的目录选择器、手动输入或选择最近目录' });
  }
  const picked = await pickFolder();
  res.json({ path: picked || null });
});

/* 静态资源兜底（非 /api 路径） */
app.use((req, res) => {
  if (req.method !== 'GET') return res.sendStatus(405);
  serveStatic(req, res);
});

/* ------------------------------------------------------------------ */
/* 系统交互（目录选择 / 打开浏览器）                                       */
/* ------------------------------------------------------------------ */

/** 通用：跑一个命令并把 stdout 收回来（用于系统对话框等） */
function runCapture(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    let p;
    try {
      p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, ...opts });
    } catch { return resolve(null); }
    let out = '';
    p.stdout.on('data', (d) => { out += d.toString('utf8'); });
    p.on('error', () => resolve(null));
    p.on('exit', () => resolve(out.trim() || null));
  });
}

/** 弹出系统的“选择文件夹”对话框，三个平台各用各的方式 */
async function pickFolder() {
  if (process.platform === 'win32') {
    const script = `
Add-Type -AssemblyName System.Windows.Forms | Out-Null
$d = New-Object System.Windows.Forms.FolderBrowserDialog
$d.Description = '选择工作目录'
$d.ShowNewFolderButton = $true
if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }
`;
    return await runCapture('powershell', ['-NoProfile', '-STA', '-Command', script]);
  }
  if (process.platform === 'darwin') {
    const p = await runCapture('osascript', ['-e', 'POSIX path of (choose folder with prompt "选择工作目录")']);
    return p ? p.replace(/\/+$/, '') : null;
  }
  // Linux：优先 zenity，其次 kdialog
  return (await runCapture('zenity', ['--file-selection', '--directory', '--title=选择工作目录']))
    || (await runCapture('kdialog', ['--getexistingdirectory', process.env.HOME || '.']));
}

/** 用系统默认浏览器打开页面 */
function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch { /* 没有桌面环境就算了 */ }
}

/* ------------------------------------------------------------------ */
/* 自检（--doctor）与启动                                                */
/* ------------------------------------------------------------------ */

async function doctor() {
  const line = (k, v) => console.log(`  ${k}：${v}`);
  console.log('\nclaude-web 自检\n');

  line('平台', `${process.platform} ${process.arch}`);
  line('Node', process.version);

  const list = await probeProviders();
  for (const p of list) {
    line(p.name, p.bin + ' · ' + (p.version || '未检测到，请检查安装和执行权限'));
  }

  let count = 0;
  try { count = scanSessions().length; } catch { /* ignore */ }
  line('历史会话', count + ' 个');
  if (exists(CLAUDE_HOME)) line('Claude 配置', CLAUDE_HOME);

  line('监听地址', `http://${HOST}:${PORT}`);

  if (!list.some(p => p.version)) {
    console.log('\n  ❌ 未检测到可用的 CLI。请安装并登录至少一个 CLI，可用 --claude、--codex 或 --agy 指定路径。\n');
    return false;
  }
  console.log('\n  ✅ 环境正常，运行 `npm start` 或双击启动脚本即可。\n');
  return true;
}

let tunnel = null;
let shutdownStarted = false;
function shutdown() {
  if (shutdownStarted) return;
  shutdownStarted = true;
  server.close();
  if (tunnel) tunnel.stop();
  // 等待子进程清理完成（SIGTERM→SIGKILL 上限 2.6s/chat），兜底 5s 全局上限
  shutdownAll().then(() => process.exit(0));
  const t = setTimeout(() => process.exit(0), 5000);
  if (t.unref) t.unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

if (argv.doctor) {
  doctor().then((ok) => process.exit(ok ? 0 : 1));
} else {
  server.listen(PORT, HOST, () => {
    const url = `http://${HOST}:${server.address().port}`;
    for (const [id, p] of Object.entries(providers)) log(id + ':', p.bin || '未检测到');
    log(`transcripts: ${PROJECTS_DIR}`);
    log(`ready → ${url}`);
    log(`token: ${TOKEN}（已自动拼进打开的 URL；也可 --token 或 CLAUDE_WEB_TOKEN 指定）`);

    probeProviders(); // 提前预热，页面打开时 bootstrap 不用等
    watchTranscripts(); // 监听转录目录，终端里的 claude 有更新也推给页面

    if (argv.tunnel && argv.tunnel !== 'none') {
      // 公网访问：--tunnel（cloudflare 默认）/ --tunnel localtunnel
      tunnel = startTunnel(PORT, TOKEN, argv.tunnel);
      if (REMOTE_CAP && !ALLOW_REMOTE_BYPASS) {
        log('远程新对话默认人工审批，已限制全自动模式和额外启动参数。');
      }
      if (PASSWORD === TOKEN) {
        log('🔑 远程登录密码 = 上方 token（公网地址不带令牌，打开后输入此密码登录）');
      }
    }

    if (argv.open !== false && argv.open !== 'false') {
      openBrowser(`${url}/?token=${encodeURIComponent(TOKEN)}`);
    }
  });
}
