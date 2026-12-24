'use strict';
/* 聊天进程管理：常驻 CLI 子进程、stream-json 和 RPC 协议、空闲回收、interrupt 停止。 */
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { StringDecoder } = require('string_decoder');
const { IDLE_TIMEOUT_MIN, PERMISSION_MODES, REMOTE_CAP, ALLOW_REMOTE_BYPASS } = require('./config');
const { sseSend, broadcastSessionsChanged } = require('./channel');
const { createApprovals } = require('./approvals');
const { shutdownHelpers } = require('./cli-helpers');

const { providers, buildEnv, command } = require('./providers');
const { createAgent } = require('./agent');
const { observeClaudeQuota } = require('./quota');
const { sessionProvider, resolveTranscript } = require('./transcripts');

function log(...args) { console.log('[claude-web]', ...args); }

function splitArgs(str) {
  if (!str) return [];
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(str))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

const ALLOWED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const MAX_IMAGES = 6;
const MAX_IMAGE_BASE64_LEN = 7 * 1024 * 1024; // 单张约 5.25MB 原始体积

/** 校验并规整前端上传的图片列表：仅允许四种安全光栅格式（拒绝 SVG 防 XSS）与合法 base64 */
function normalizeImages(raw) {
  if (raw == null) return { ok: true, images: [] };
  if (!Array.isArray(raw)) return { ok: false, error: 'images 格式无效' };
  if (raw.length > MAX_IMAGES) return { ok: false, error: `单条消息最多附加 ${MAX_IMAGES} 张图片` };
  const images = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return { ok: false, error: '图片条目格式无效' };
    const mediaType = String(item.mediaType || '').toLowerCase();
    if (!ALLOWED_IMAGE_TYPES.includes(mediaType)) {
      return { ok: false, error: '不支持的图片格式（仅支持 PNG / JPEG / GIF / WebP）' };
    }
    const data = typeof item.data === 'string' ? item.data.replace(/[\r\n\s]+/g, '') : '';
    if (!data || data.length > MAX_IMAGE_BASE64_LEN || !/^[A-Za-z0-9+/=]+$/.test(data)) {
      return { ok: false, error: data.length > MAX_IMAGE_BASE64_LEN ? '单张图片不能超过 5MB' : '图片数据无效' };
    }
    images.push({ mediaType, data });
  }
  return { ok: true, images };
}


/* ------------------------------------------------------------------ */
/* chat 管理                                                            */
/* ------------------------------------------------------------------ */

/** @typedef {object} Chat
 * @property {string} id          chatId（前端给的 key，'n:'/'s:' 前缀）
 * @property {string} cwd
 * @property {string|null} sessionId  网页会话 id（init 事件拿到）
 * @property {import('child_process').ChildProcess|null} proc
 * @property {boolean} ready
 * @property {'idle'|'starting'|'running'|'error'} status
 * @property {Set} clients        SSE 响应对象集合
 * @property {string} buffer      stdout 行缓冲
 * @property {string[]} pending   init 前积压的用户消息
 * @property {string} permissionMode
 * @property {string} model
 * @property {string} effort
 * @property {string} extraArgs
 * @property {number} cost
 * @property {object|null} modelInfo
 * @property {object|null} stopTimer
 * @property {object|null} idleTimer
 * @property {number} startedAt
 */

/** chatId -> chat */
const chats = new Map();
// 主表按创建时的 chatId 保存，每个进程只遍历一次。正式 ID 只是同一对象的索引。
const bySession = new Map();

function findChat(id) {
  return (typeof id === 'string' && id.startsWith('s:') && bySession.get(id.slice(2))) || chats.get(id);
}

function forgetChat(chat) {
  if (chats.get(chat.id) === chat) chats.delete(chat.id);
  if (bySession.get(chat.sessionId) === chat) bySession.delete(chat.sessionId);
}

function bindSession(chat, sessionId) {
  const existing = findChat('s:' + sessionId);
  if (existing && existing !== chat) {
    if (existing.proc || existing.restarting || existing.terminating) return false;
    // 转录先于 init 出现在列表中时，历史页可能已经订阅了一个空对象。
    for (const ws of existing.clients) {
      chat.clients.add(ws);
      ws.once('close', () => chat.clients.delete(ws));
    }
    existing.clients.clear();
    forgetChat(existing);
  }
  if (bySession.get(chat.sessionId) === chat) bySession.delete(chat.sessionId);
  chat.sessionId = sessionId;
  bySession.set(sessionId, chat);
  return true;
}

function getChat(id, cwd) {
  let c = findChat(id);
  if (!c) {
    c = {
      id,
      provider: id.startsWith('s:') ? sessionProvider(id.slice(2)) : null,
      recordKey: null,
      cwd: cwd || os.homedir(),
      sessionId: null,
      proc: null,
      ready: false,
      status: 'idle',          // idle | starting | running | error
      clients: new Set(),
      buffer: '',
      pending: [],             // 进程还没 init 时积压的用户消息
      permissionMode: REMOTE_CAP ? 'manual' : 'bypassPermissions',
      model: '',
      effort: '',
      extraArgs: '',
      cost: 0,
      modelInfo: null,
      stopTimer: null,
      idleTimer: null,
      spawnedConfig: null,  // 本次进程启动时写入命令行的配置快照
      restarting: false,    // 重启期间拒绝新消息
      terminating: null,    // 释放、删除与服务退出共享同一次进程清理
      restartGen: 0,        // 重启代际：取消/取代旧重启的令牌
      restartKillTimer: null,
      restartFailTimer: null,
      startedAt: 0,
    };
    chats.set(id, c);
  } else if (cwd && !c.proc && !c.sessionId) {
    c.cwd = cwd;
  }
  return c;
}

function broadcastState(chat) {
  sseSend(chat, 'state', {
    status: chat.status,
    provider: chat.provider,
    sessionId: chat.sessionId,
    cwd: chat.cwd,
    cost: chat.cost,
    procAlive: !!(chat.proc && (!chat.proc._retired || chat.terminating)),
    approvals: chat.proc?.approvals?.snapshot() ?? [],
    // 只有活进程才有实际运行权限；空会话不能用服务端占位值覆盖浏览器的默认选择。
    permissionMode: chat.proc && chat.spawnedConfig ? chat.spawnedConfig.permissionMode : null,
    model: chat.modelInfo ? chat.modelInfo.id : chat.model,
    effort: chat.proc ? (chat.modelInfo?.effort ?? chat.effort) : null,
  });
}

/** 远程旧客户端仍可能传全自动。人工审批模式下本机也不允许附加参数覆盖审批策略。 */
function applyRemotePolicy(chat, cfg) {
  const restricted = REMOTE_CAP && !ALLOW_REMOTE_BYPASS;
  if (restricted && cfg.permissionMode === 'bypassPermissions') {
    cfg.permissionMode = 'manual';
    if (!chat._capNotified) {
      chat._capNotified = true;
      sseSend(chat, 'notice', { text: '远程访问时「全自动」已降级为「人工审批」。' });
    }
  }
  /* extraArgs 可注入 --permission-mode / --dangerously-skip-permissions 或加载任意 MCP server，
   * 远程降级模式下整体禁用，否则权限降级形同虚设 */
  if (cfg.extraArgs && (restricted || cfg.permissionMode === 'manual')) {
    cfg.extraArgs = '';
    if (!chat._argsNotified) {
      chat._argsNotified = true;
      sseSend(chat, 'notice', { text: '当前权限模式已忽略额外启动参数。' });
    }
  }
  return cfg;
}

function buildArgs(chat) {
  const effective = applyRemotePolicy(chat, {
    permissionMode: chat.permissionMode,
    extraArgs: chat.extraArgs,
  });
  if (chat.provider === 'codex') return ['app-server'];
  if (chat.provider === 'antigravity') {
    return effective.permissionMode === 'bypassPermissions' ? ['acp', '--dangerously-skip-permissions'] : ['acp'];
  }
  const a = [
    '-p',
    '--verbose',
    '--output-format', 'stream-json',
    '--input-format', 'stream-json',
    '--include-partial-messages',
  ];
  if (chat.sessionId) a.push('--resume', chat.sessionId);
  const mode = PERMISSION_MODES.includes(effective.permissionMode) ? effective.permissionMode : 'manual';
  a.push('--permission-mode', mode);
  if (mode === 'manual') a.push('--permission-prompt-tool', 'stdio');
  if (chat.model) a.push('--model', chat.model);
  if (chat.effort) a.push('--effort', chat.effort);
  a.push(...splitArgs(effective.extraArgs));
  return a;
}

/** 启动配置（权限/模型/额外参数）只在 spawn 时写入命令行。
 * 与当前进程的实际启动参数比较，不一致就必须重启进程才能生效。 */
function configMatches(chat) {
  const s = chat.spawnedConfig;
  return !!s
    && s.permissionMode === chat.permissionMode
    && s.model === chat.model
    && s.effort === chat.effort
    && s.extraArgs === chat.extraArgs;
}

/** 取消待执行的重启 respawn（代际失效）；旧进程的终止定时器不受影响，
 * 仍会把旧进程可靠清理掉（SIGTERM → SIGKILL 兜底）。停止/关闭会话/服务退出时调用。
 * 注意：不重置 restarting——旧进程退出前的清理期内，发送仍被准入层拒绝。 */
function cancelRestart(chat) {
  chat.restartGen++; // 代际失效：restartChat 的 done() 检查到后只清理、不 respawn
}

function applyConfig(chat, req) {
  chat.provider = req.provider;
  chat.permissionMode = req.permissionMode;
  chat.model = req.model;
  chat.effort = req.effort || '';
  chat.extraArgs = req.extraArgs;
}

/* 重启时只保留触发本次重启的那条已接受请求，respawn 前把它的配置快照重新应用，
 * 防止任何路径下被其他配置污染（准入层已拒绝并发请求，这里是双保险）。 */
function applyPendingConfig(chat) {
  const req = chat.pending[0];
  if (req) applyConfig(chat, req);
}

function dropPending(chat) {
  for (const req of chat.pending.splice(0)) {
    req.confirm?.({ ok: false, reason: '启动已取消，图片未发送。' });
  }
}

/** 重启 CLI 进程应用新配置。
 * 串行保证：restarting 期间 chat.proc 仍指向旧进程（新请求被准入层拒绝）、
 * 旧进程 exit 后才 respawn；SIGTERM 2s 不退则 SIGKILL，再 2s 仍不退则明确失败——
 * 丢弃待发送请求、代际作废（迟到的 exit 不能再自动执行），绝不绕过未终止的旧进程。 */
function restartChat(chat) {
  if (chat.restarting) return; // 串行：已有重启在进行
  clearIdleTimer(chat); // 已接受新的消息，上一轮的回收期限不再有效
  const old = chat.proc;
  if (!old) {
    applyPendingConfig(chat);
    if (spawnChat(chat)) flushPending(chat);
    else dropPending(chat);
    return;
  }

  const gen = chat.restartGen + 1;
  chat.restartGen = gen;
  chat.restarting = true;
  chat.ready = false;
  old._retired = true; // 旧进程的 stdout/stderr/exit/error 全部隔离，也不能再接受消息
  closeAgent(chat, old);
  old.approvals?.clear();
  log('restart（启动配置变更）', chat.id, chat.sessionId || '');

  const done = (spawnNext) => {
    if (chat.restartKillTimer) { clearTimeout(chat.restartKillTimer); chat.restartKillTimer = null; }
    if (chat.restartFailTimer) { clearTimeout(chat.restartFailTimer); chat.restartFailTimer = null; }
    if (chat.proc === old) chat.proc = null;
    chat.restarting = false;
    if (!spawnNext || gen !== chat.restartGen) return; // 已取消/取代：只清理，不 respawn
    applyPendingConfig(chat);
    if (spawnChat(chat)) flushPending(chat);
    else dropPending(chat);
  };

  old.once('exit', () => done(true));

  // 终止定时器以进程身份为准，与重启代际无关——取消重启不取消清理
  chat.restartKillTimer = setTimeout(() => {
    if (chat.proc !== old) return; // 已退出（done 处理过）
    log('restart: 旧进程未及时退出，SIGKILL', chat.id);
    try { old.kill('SIGKILL'); } catch { /* ignore */ }
    chat.restartFailTimer = setTimeout(() => {
      if (chat.proc !== old) return; // done 已处理
      // SIGKILL 都等不到退出（POSIX 上不可能，防御性兜底）：
      // 明确失败、丢弃待发送请求、代际作废，迟到的 exit 不再自动执行。
      // 关键：不清空 chat.proc——进程未确认死亡前保持跟踪，发送继续被准入层拒绝，绝不双开。
      chat.restartGen++;
      chat.restarting = false;
      const dropped = chat.pending.length;
      dropPending(chat);
      chat.status = 'error';
      sseSend(chat, 'error', {
        text: '重启失败：旧 CLI 进程无法终止（已尝试 SIGKILL）。'
          + (dropped ? '待发送消息未执行。' : '') + '请关闭会话后重试。',
      });
      broadcastState(chat);
    }, 2000);
    if (chat.restartFailTimer.unref) chat.restartFailTimer.unref();
  }, 2000);
  if (chat.restartKillTimer.unref) chat.restartKillTimer.unref();

  requestExit(old, true);
}

// Windows 的 kill() 会立即强制终止进程。空闲时先让 CLI 通过 EOF 刷盘退出，
// 仍由调用方的 2 秒定时器兜底。正在执行的操作不能留在后台继续跑。
function requestExit(proc, idle) {
  try {
    const graceful = idle && proc.stdin.writable && (proc.agent || process.platform === 'win32');
    proc.stdin.end();
    if (graceful) return;
  } catch { /* 管道已关闭 */ }
  try { proc.kill(); } catch { /* ignore */ }
}

/** 只有收到 exit 才释放进程引用。超时返回 false，继续跟踪并拒绝新消息。 */
function terminateChat(chat, error) {
  if (chat.terminating) return chat.terminating;
  cancelRestart(chat);
  clearIdleTimer(chat);
  if (chat.stopTimer) { clearTimeout(chat.stopTimer); chat.stopTimer = null; }
  dropPending(chat);
  const p = chat.proc;
  if (!p) return Promise.resolve(true);
  p._retired = true;
  closeAgent(chat, p, error);
  p.approvals?.clear();
  const cleanup = new Promise((resolve) => {
    const force = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* ignore */ } }, 2000);
    const timeout = setTimeout(() => {
      chat.status = 'error';
      broadcastState(chat);
      resolve(false);
    }, 2600);
    p.once('exit', (code, signal) => {
      clearTimeout(force);
      clearTimeout(timeout);
      chat.terminating = null;
      if (chat.proc === p) chat.proc = null;
      chat.restarting = false;
      chat.ready = false;
      chat.spawnedConfig = null;
      chat.status = 'idle';
      sseSend(chat, 'exit', { code, signal });
      broadcastState(chat);
      resolve(true);
    });
  });
  chat.terminating = cleanup;
  requestExit(p, chat.status === 'idle');
  return cleanup;
}

function spawnChat(chat) {
  if (chat.proc) return chat.proc;
  clearIdleTimer(chat);

  chat.status = 'starting';
  chat.ready = false;
  chat.modelInfo = null;
  chat.buffer = '';
  broadcastState(chat);

  const name = providers[chat.provider].name;

  let proc;
  try {
    const { cmd, args: cmdArgs } = command(chat.provider, buildArgs(chat));
    log('spawn', JSON.stringify([cmd, ...cmdArgs]), 'cwd=', chat.cwd);
    proc = spawn(cmd, cmdArgs, {
      cwd: chat.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: buildEnv(),
    });
  } catch (err) {
    chat.status = 'error';
    sseSend(chat, 'error', { text: '无法启动 ' + name + '：' + err.message });
    broadcastState(chat);
    return null;
  }

  chat.proc = proc;
  chat.spawnedConfig = {
    permissionMode: chat.permissionMode,
    model: chat.model,
    effort: chat.effort,
    extraArgs: chat.extraArgs,
  };
  chat.startedAt = Date.now();

  const fail = (err) => {
    if (proc._retired || chat.proc !== proc) return;
    const text = name + '：' + err.message;
    sseSend(chat, 'error', { text });
    void terminateChat(chat, text);
  };
  const write = frame => {
    if (proc._retired || chat.proc !== proc) return false;
    try {
      if (proc.stdin.writable) {
        // write 返回 false 仅表示管道正在缓冲，不能再次发送。
        const line = chat.provider === 'claude' ? asciiJson(frame) : JSON.stringify(frame);
        proc.stdin.write(line + '\n', err => { if (err) fail(err); });
        return true;
      }
    } catch (err) { fail(err); return false; }
    fail(new Error('无法写入 CLI 管道，本轮已中断，请检查操作结果。'));
    return false;
  };
  proc.approvals = createApprovals({
    canPrompt: () => chat.proc === proc && !proc._retired && !chat.stopTimer
      && chat.status === 'running' && chat.spawnedConfig?.permissionMode === 'manual',
    write,
    changed: () => {
      broadcastState(chat);
      broadcastSessionsChanged({ listOnly: true });
    },
  });
  if (chat.provider !== 'claude') {
    proc.agent = createAgent({ chat, approvals: proc.approvals, write, fail,
      notice: text => sseSend(chat, 'notice', { text }),
      emit: evt => { if (!proc._retired && chat.proc === proc) onEvent(chat, evt); },
    });
  }

  const dec = new StringDecoder('utf8');
  const errDec = new StringDecoder('utf8');
  let stderrTail = ''; // 尾部 2KB，进程异常退出时随错误事件带出原因

  proc.stdout.on('data', (chunk) => {
    if (proc._retired || chat.proc !== proc) return; // 旧进程的迟到输出直接丢弃
    chat.buffer += dec.write(chunk);
    let i;
    while (!proc._retired && (i = chat.buffer.indexOf('\n')) >= 0) {
      const line = chat.buffer.slice(0, i);
      chat.buffer = chat.buffer.slice(i + 1);
      if (!line.trim()) continue;
      let evt;
      try { evt = JSON.parse(line); } catch {
        sseSend(chat, 'stderr', { text: line + '\n' });
        continue;
      }
      try {
        if (proc.agent) proc.agent.receive(evt);
        else onEvent(chat, evt);
      } catch (err) { fail(err); }
    }
  });

  proc.stderr.on('data', (chunk) => {
    if (proc._retired) return;
    const text = errDec.write(chunk);
    stderrTail = (stderrTail + text).slice(-2000);
    if (!proc.agent && text.trim()) sseSend(chat, 'stderr', { text });
  });

  proc.on('error', (err) => {
    if (proc._retired || chat.proc !== proc) return; // 旧进程的错误不影响当前状态
    chat.proc = null;
    chat.ready = false;
    chat.status = 'error';
    proc.approvals.clear();
    closeAgent(chat, proc, err.message);
    sseSend(chat, 'error', { text: name + ' 进程错误：' + err.message + '。本次消息未能完成，请重试。' });
    broadcastState(chat);
  });

  if (proc.stdin) {
    proc.stdin.on('error', (err) => log('stdin error', chat.id, err.message));
  }

  proc.on('exit', (code, signal) => {
    if (proc._retired) return; // restart 路径由 restartChat 的 done() 接管
    if (chat.proc !== proc) return;
    const wasActive = chat.status === 'running' || chat.status === 'starting';
    const failed = code !== 0 || (wasActive && !!proc.agent);
    closeAgent(chat, proc, failed ? name + ' 进程意外退出，本次消息未完成。' : undefined);
    chat.proc = null;
    chat.ready = false;
    clearIdleTimer(chat);
    if (chat.stopTimer) { clearTimeout(chat.stopTimer); chat.stopTimer = null; }
    if (wasActive) chat.status = failed ? 'error' : 'idle';
    proc.approvals.clear();
    sseSend(chat, 'exit', { code, signal });
    // 非预期失败：把退出信息和 stderr 尾部带给前端，明确本次消息没有完成
    if (failed) {
      const tail = stderrTail.trim().split('\n').slice(-3).join('\n');
      sseSend(chat, 'error', {
        text: `${name} 进程退出（code=${code ?? 'null'}${signal ? ', signal=' + signal : ''}）${tail ? '：' + tail : ''}。本次消息未能完成，请重试。`,
      });
      if (chat.pending.length) {
        sseSend(chat, 'notice', { text: `${chat.pending.length} 条排队消息未执行` });
        dropPending(chat);
      }
    }
    broadcastState(chat);
    if (wasActive && (chat.sessionId || chat.id.startsWith('s:'))) broadcastSessionsChanged();
    log('exit', chat.id, code, signal);
  });

  return proc;
}

function closeAgent(chat, proc, error) {
  try { proc.agent?.close(error); } catch (err) {
    sseSend(chat, 'error', { text: '保存会话失败：' + err.message });
  }
}

function onEvent(chat, evt) {
  if (chat.provider === 'claude' && (evt.type === 'rate_limit_event' || evt.usage_report)) observeClaudeQuota(evt);
  if (evt.type === 'control_request' || evt.type === 'control_cancel_request') {
    chat.proc.approvals.handle(evt);
    return;
  }
  const init = evt.type === 'system' && evt.subtype === 'init';
  if (init && evt.session_id && evt.session_id !== chat.sessionId) {
    if (!bindSession(chat, evt.session_id)) {
      sseSend(chat, 'error', { text: '此会话已在其他进程运行，请重新打开原会话。' });
      void terminateChat(chat);
      return;
    }
    broadcastSessionsChanged();
  }
  if (init && evt.effort == null) evt.effort = chat.effort;
  sseSend(chat, 'ev', { d: evt });
  if (init) {
    chat.modelInfo = { id: evt.model, effort: evt.effort, tools: (evt.tools || []).length };
    chat.ready = true;
    const queued = chat.pending.splice(0);
    for (const q of queued) writeUserMessage(chat, q);
    if (!queued.length && chat.status === 'starting') chat.status = 'idle';
    broadcastState(chat);
    scheduleIdleReap(chat);
  } else if (evt.type === 'result') {
    chat.status = 'idle';
    chat.proc.approvals.clear();
    if (typeof evt.total_cost_usd === 'number') chat.cost = evt.total_cost_usd;
    if (chat.stopTimer) { clearTimeout(chat.stopTimer); chat.stopTimer = null; }
    broadcastState(chat);
    broadcastSessionsChanged(); // 转录文件已更新
    scheduleIdleReap(chat);
  } else if (evt.type === 'assistant') {
    chat.status = 'running';
  }
}

/**
 * Windows 上 claude 的 stdin 会按控制台代码页（中文系统为 GBK）解码，
 * 直接写 UTF-8 会导致中文乱码。JSON 允许 \uXXXX 转义，
 * 所以把非 ASCII 全部转义成纯 ASCII 安全发送。
 */
function asciiJson(obj) {
  return JSON.stringify(obj).replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

function writeUserMessage(chat, req) {
  const { text, images = [], pageId } = req;
  if (!chat.proc) return false;
  clearIdleTimer(chat);
  const content = [];
  if (Array.isArray(images)) {
    for (const img of images) {
      content.push({
        type: 'image',
        source: { type: 'base64', media_type: img.mediaType, data: img.data },
      });
    }
  }
  // Anthropic API 要求 text 块非空；纯图片消息只发 image 块即可
  if (text && text.trim()) {
    content.push({ type: 'text', text });
  }
  if (!content.length) return false;
  const payload = { type: 'user', message: { role: 'user', content } };
  try {
    if (!chat.proc.agent) chat.proc.stdin.write(asciiJson(payload) + '\n');
    log('send', chat.id, chat.provider, `imgs=${images.length}`, 'ready=' + chat.ready);
    chat.status = 'running';
    broadcastState(chat);
    // RPC 进程在能力检查和落盘后、首条回复前通知其他页面。
    const publish = () => {
      req.confirm?.({ ok: true });
      const blocks = images.map(({ mediaType, data }) => ({ type: 'image', mediaType, data }));
      if (text && text.trim()) blocks.push({ type: 'text', text });
      sseSend(chat, 'user-message', { blocks }, pageId);
      if (chat.sessionId || chat.id.startsWith('s:')) broadcastSessionsChanged();
    };
    if (chat.proc.agent) void chat.proc.agent.send(req, payload.message, publish);
    else publish();
    return true;
  } catch (err) {
    req.confirm?.({ ok: false, reason: '图片写入失败。' });
    sseSend(chat, 'error', { text: '写入失败：' + err.message });
    return false;
  }
}

/**
 * 统一发送准入。req = { text, cwd, sessionId, permissionMode, model, effort, extraArgs }。
 * 规则：先检查可接受，接受后才更新共享状态；拒绝的请求不改动 chat 的任何配置。
 * 正在生成 / 正在重启 / 正在清理旧进程 → 一律明确拒绝（包括配置相同的请求）。
 * 被接受的发送绑定不可变的 cwd / 文本 / 权限 / 模型 / 额外参数（pending 里带快照）。
 * @returns {{ok: true, admission?: Promise} | {ok: false, reason: string}}
 */
function submitMessage(chat, req) {
  const sessionId = chat.id.startsWith('s:') ? chat.id.slice(2) : (chat.sessionId || req.sessionId);
  if (req.sessionId && req.sessionId !== sessionId) {
    return { ok: false, reason: '会话已切换，请重新打开后发送。' };
  }
  if (chat.restarting) {
    return { ok: false, reason: '正在重启进程应用新配置，本条消息未执行，请稍后重发。' };
  }
  if (chat.terminating || chat.proc?._retired) {
    return { ok: false, reason: '正在清理旧进程，本条消息未执行，请稍后重试。' };
  }
  if (chat.status === 'running') {
    return { ok: false, reason: '正在生成中，本条消息未执行，请稍后重发。' };
  }
  if (req.provider === 'claude' && req.extraArgs) {
    for (const arg of splitArgs(req.extraArgs)) {
      if ((req.model && /^--model(?:=|$)/.test(arg)) || (req.effort && /^--effort(?:=|$)/.test(arg))) {
        return { ok: false, reason: '模型或思考强度重复设置，请移除额外参数中对应的选项。' };
      }
    }
  }
  if ((chat.id.startsWith('s:') && !sessionId) || (chat.provider && chat.provider !== req.provider)
      || (sessionId && sessionProvider(sessionId) !== req.provider)) {
    return { ok: false, reason: '此会话与所选 CLI 不匹配，请新建对话。' };
  }
  let record;
  if (sessionId && req.provider !== 'claude') {
    record = resolveTranscript(sessionId, req.recordKey || chat.recordKey);
    if (record.error) return { ok: false, reason: record.error };
    if (chat.recordKey && record.recordKey !== chat.recordKey) return { ok: false, reason: '会话记录已变更，请重新打开。' };
    if (record.cwd !== req.cwd) return { ok: false, reason: '工作目录已变化，请从历史列表重新打开。' };
  }

  // —— 通过准入，以下才允许变更 chat ——
  if (sessionId && !chat.sessionId && !bindSession(chat, sessionId)) {
    return { ok: false, reason: '此会话已在其他进程运行，请从列表重新打开。' };
  }
  if (record) chat.recordKey = record.recordKey;
  applyConfig(chat, req);
  if (req.cwd && !chat.proc) chat.cwd = req.cwd;

  // ACP 初始化才知道能否接收图片。准入锁仍同步取得，HTTP 回执等到检查完成。
  const accepted = { ok: true };
  if (req.provider === 'antigravity' && req.images?.length) {
    accepted.admission = new Promise(resolve => {
      req.confirm = result => { delete req.confirm; resolve(result); };
    });
  }
  if (!chat.proc) {
    const p = spawnChat(chat);
    if (!p) return { ok: false, reason: providers[chat.provider].name + ' 进程启动失败' };
    // 注意：claude 在收到第一条输入前不会输出 init 事件，
    // 所以这里必须立刻把消息写进 stdin（管道负责缓冲），不能等 init。
    chat.pending.push(req);
    flushPending(chat);
    return accepted;
  }
  if (!configMatches(chat)) {
    chat.pending.push(req); // 触发重启的请求：唯一保留的排队项
    restartChat(chat);
    return accepted;
  }
  writeUserMessage(chat, req);
  return accepted;
}

function flushPending(chat) {
  if (!chat.proc) return;
  const queued = chat.pending.splice(0);
  for (const q of queued) writeUserMessage(chat, q);
}

async function forceStop(chat) {
  const exited = await terminateChat(chat);
  if (exited) {
    sseSend(chat, 'notice', { text: '已强制结束本轮（下次发消息自动恢复会话）' });
  } else {
    sseSend(chat, 'error', { text: '尚未确认 CLI 进程退出，操作可能仍在运行。退出前无法发送新消息。' });
  }
}

/** 停止：重启等待中 → 取消 respawn（旧进程清理继续）；旧进程退役中 → 无可中断；
 * 否则走 control_request interrupt，2.5s 内没结果再杀进程 */
function stopChat(chat) {
  if (chat.terminating || chat.stopTimer) return;
  if (chat.restarting) {
    cancelRestart(chat);
    const dropped = chat.pending.length;
    dropPending(chat); // 排队消息不补发，由用户决定重发
    chat.status = 'idle';
    sseSend(chat, 'notice', { text: '已取消待执行的重启' + (dropped ? `，丢弃 ${dropped} 条排队消息` : '') });
    broadcastState(chat);
    return;
  }
  if (!chat.proc || chat.proc._retired) {
    // 旧进程正在清理，没有可中断的回合
    chat.status = 'idle';
    broadcastState(chat);
    return;
  }
  clearIdleTimer(chat);
  if (chat.proc.agent) {
    if (chat.status !== 'running') return;
    if (!chat.proc.agent.interrupt()) {
      void forceStop(chat);
      return;
    }
  } else {
    chat.proc.approvals.clear();
    const req = {
      type: 'control_request',
      request_id: crypto.randomUUID(),
      request: { subtype: 'interrupt' },
    };
    try { chat.proc.stdin.write(JSON.stringify(req) + '\n'); } catch { /* ignore */ }
  }
  sseSend(chat, 'notice', { text: '已发送中断请求…' });

  const proc = chat.proc;
  chat.stopTimer = setTimeout(() => {
    chat.stopTimer = null;
    if (chat.proc === proc && !proc._retired) {
      log('force kill', chat.id);
      void forceStop(chat);
    }
  }, 2500);
}

/* 空闲回收：长时间没用的会话杀掉 CLI 子进程，只留 sessionId；
 * 下次发消息时 sendToChat 会用 --resume 重新起进程，上下文不丢。 */
function clearIdleTimer(chat) {
  if (chat.idleTimer) { clearTimeout(chat.idleTimer); chat.idleTimer = null; }
}

function scheduleIdleReap(chat) {
  clearIdleTimer(chat);
  if (!IDLE_TIMEOUT_MIN || !chat.proc || chat.status !== 'idle') return;
  chat.idleTimer = setTimeout(() => {
    chat.idleTimer = null;
    if (!chat.proc || chat.status !== 'idle' || chat.restarting || chat.terminating) return;
    log('idle reap', chat.id, chat.sessionId || '');
    void terminateChat(chat);
    sseSend(chat, 'notice', { text: '空闲超时，已挂起 CLI 进程（下次发消息自动恢复会话）' });
  }, IDLE_TIMEOUT_MIN * 60e3);
  if (chat.idleTimer.unref) chat.idleTimer.unref();
}

/** 终止所有 chat 的子进程，返回等待全部清理完成（或各自到达上限）的 Promise */
function shutdownAll() {
  const tasks = Array.from(chats.values(), chat => terminateChat(chat));
  return Promise.allSettled([shutdownHelpers(), ...tasks]);
}

module.exports = {
  ALLOWED_IMAGE_TYPES, normalizeImages,
  chats, getChat, findChat, forgetChat, applyRemotePolicy, submitMessage, stopChat, cancelRestart, terminateChat, broadcastState, shutdownAll, log,
};
