'use strict';
/* 聊天进程管理：常驻 claude 子进程、stream-json 协议、空闲回收、interrupt 停止。 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { StringDecoder } = require('string_decoder');
const { argv, IDLE_TIMEOUT_MIN, PERMISSION_MODES, REMOTE_CAP, ALLOW_REMOTE_BYPASS } = require('./config');
const { sseSend, broadcastSessionsChanged } = require('./channel');
const { createApprovals } = require('./approvals');

function exists(p) { try { fs.accessSync(p); return true; } catch { return false; } }

function log(...args) { console.log('[claude-web]', ...args); }

function splitArgs(str) {
  if (!str) return [];
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(str))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/* 找到 claude 可执行文件：原生二进制优先（能用管道直接通信，也好结束进程）
 * Windows: .exe / .cmd       macOS·Linux: ~/.local/bin/claude、Homebrew、/usr/local/bin 等 */
function findClaude() {
  // 显式指定的路径优先，哪怕它不存在：这样错误会直接暴露，而不是悄悄用了别的 claude
  if (argv.claude) return argv.claude;
  if (process.env.CLAUDE_EXE) return process.env.CLAUDE_EXE;

  const home = os.homedir();
  const dirs = [
    // 跨平台：官方安装脚本 / npm 自定义前缀
    path.join(home, '.local', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.npm-global', 'node_modules', '@anthropic-ai', 'claude-code', 'bin'),
    // macOS / Linux 常见系统位置
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ];
  if (process.platform === 'win32') {
    const appdata = process.env.APPDATA || '';
    const localappdata = process.env.LOCALAPPDATA || '';
    dirs.push(
      path.join(appdata, 'npm'),
      path.join(appdata, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin'),
      path.join(localappdata, 'Programs', 'claude'),
    );
  }

  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of ['claude', 'claude.exe', 'claude.cmd']) {
      const p = path.join(dir, name);
      if (exists(p)) return p;
    }
  }
  return 'claude'; // 交给 PATH
}

/** 子进程环境：补上常见 bin 目录，避免从 Finder / .command 启动时 PATH 太短找不到 claude */
function buildEnv() {
  const env = { ...process.env, FORCE_COLOR: '0' };
  if (process.platform !== 'win32') {
    const home = os.homedir();
    const extra = [path.join(home, '.local', 'bin'), path.join(home, '.npm-global', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
    env.PATH = [...extra, env.PATH || ''].filter(Boolean).join(':');
  }
  return env;
}

/** 拼出实际要 spawn 的命令：CLAUDE_EXE 指向 .js 入口时用当前 node 跑 */
function claudeCommand(extraArgs) {
  const isJs = /\.(cjs|mjs|js)$/i.test(CLAUDE_BIN);
  return isJs
    ? { cmd: process.execPath, args: [CLAUDE_BIN, ...extraArgs] }
    : { cmd: CLAUDE_BIN, args: extraArgs };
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

const CLAUDE_BIN = findClaude();

/* ------------------------------------------------------------------ */
/* chat 管理                                                            */
/* ------------------------------------------------------------------ */

/** @typedef {object} Chat
 * @property {string} id          chatId（前端给的 key，'n:'/'s:' 前缀）
 * @property {string} cwd
 * @property {string|null} sessionId  claude 会话 id（init 事件拿到）
 * @property {import('child_process').ChildProcess|null} proc
 * @property {boolean} ready
 * @property {'idle'|'starting'|'running'|'error'} status
 * @property {Set} clients        SSE 响应对象集合
 * @property {string} buffer      stdout 行缓冲
 * @property {string[]} pending   init 前积压的用户消息
 * @property {string} permissionMode
 * @property {string} model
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
      expectExit: false,    // 用户主动停止/空闲回收导致的退出，不报错误
      startedAt: 0,
    };
    chats.set(id, c);
  } else if (cwd && !c.proc) {
    c.cwd = cwd;
  }
  return c;
}

function broadcastState(chat) {
  sseSend(chat, 'state', {
    status: chat.status,
    sessionId: chat.sessionId,
    cwd: chat.cwd,
    cost: chat.cost,
    procAlive: !!(chat.proc && !chat.proc._retired),
    approvals: chat.proc?.approvals?.snapshot() ?? [],
    // 只有活进程才有实际运行权限；空会话不能用服务端占位值覆盖浏览器的默认选择。
    permissionMode: chat.proc && chat.spawnedConfig ? chat.spawnedConfig.permissionMode : null,
    model: chat.modelInfo ? chat.modelInfo.id : chat.model,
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
    && s.extraArgs === chat.extraArgs;
}

/** 取消待执行的重启 respawn（代际失效）；旧进程的终止定时器不受影响，
 * 仍会把旧进程可靠清理掉（SIGTERM → SIGKILL 兜底）。停止/关闭会话/服务退出时调用。
 * 注意：不重置 restarting——旧进程退出前的清理期内，发送仍被准入层拒绝。 */
function cancelRestart(chat) {
  chat.restartGen++; // 代际失效：restartClaude 的 done() 检查到后只清理、不 respawn
}

function applyConfig(chat, req) {
  chat.permissionMode = req.permissionMode;
  chat.model = req.model;
  chat.extraArgs = req.extraArgs;
}

/* 重启时只保留触发本次重启的那条已接受请求，respawn 前把它的配置快照重新应用，
 * 防止任何路径下被其他配置污染（准入层已拒绝并发请求，这里是双保险）。 */
function applyPendingConfig(chat) {
  const req = chat.pending[0];
  if (req) applyConfig(chat, req);
}

/** 重启 claude 进程应用新配置。
 * 串行保证：restarting 期间 chat.proc 仍指向旧进程（新请求被准入层拒绝）、
 * 旧进程 exit 后才 respawn；SIGTERM 2s 不退则 SIGKILL，再 2s 仍不退则明确失败——
 * 丢弃待发送请求、代际作废（迟到的 exit 不能再自动执行），绝不绕过未终止的旧进程。 */
function restartClaude(chat) {
  if (chat.restarting) return; // 串行：已有重启在进行
  clearIdleTimer(chat); // 已接受新的消息，上一轮的回收期限不再有效
  const old = chat.proc;
  if (!old) {
    applyPendingConfig(chat);
    if (spawnClaude(chat)) flushPending(chat);
    return;
  }

  const gen = chat.restartGen + 1;
  chat.restartGen = gen;
  chat.restarting = true;
  chat.ready = false;
  old._retired = true; // 旧进程的 stdout/stderr/exit/error 全部隔离，也不能再接受消息
  old.approvals?.clear();
  log('restart（启动配置变更）', chat.id, chat.sessionId || '');

  const done = (spawnNext) => {
    if (chat.restartKillTimer) { clearTimeout(chat.restartKillTimer); chat.restartKillTimer = null; }
    if (chat.restartFailTimer) { clearTimeout(chat.restartFailTimer); chat.restartFailTimer = null; }
    if (chat.proc === old) chat.proc = null;
    chat.restarting = false;
    if (!spawnNext || gen !== chat.restartGen) return; // 已取消/取代：只清理，不 respawn
    applyPendingConfig(chat);
    if (spawnClaude(chat)) flushPending(chat);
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
      chat.pending.length = 0;
      chat.status = 'error';
      sseSend(chat, 'error', {
        text: '重启失败：旧 claude 进程无法终止（已尝试 SIGKILL）。'
          + (dropped ? '待发送消息未执行。' : '') + '请关闭会话后重试。',
      });
      broadcastState(chat);
    }, 2000);
    if (chat.restartFailTimer.unref) chat.restartFailTimer.unref();
  }, 2000);
  if (chat.restartKillTimer.unref) chat.restartKillTimer.unref();

  try { old.stdin.end(); } catch { /* ignore */ }
  try { old.kill(); } catch { /* ignore */ }
}

/** 只有收到 exit 才释放进程引用。超时返回 false，继续跟踪并拒绝新消息。 */
function terminateChat(chat) {
  if (chat.terminating) return chat.terminating;
  cancelRestart(chat);
  clearIdleTimer(chat);
  if (chat.stopTimer) { clearTimeout(chat.stopTimer); chat.stopTimer = null; }
  chat.pending.length = 0;
  const p = chat.proc;
  if (!p) return Promise.resolve(true);
  p._retired = true;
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
  try { p.stdin.end(); } catch { /* ignore */ }
  try { p.kill(); } catch { /* ignore */ }
  return cleanup;
}

function spawnClaude(chat) {
  if (chat.proc) return chat.proc;
  clearIdleTimer(chat);

  chat.status = 'starting';
  chat.ready = false;
  chat.buffer = '';
  broadcastState(chat);

  const { cmd, args: cmdArgs } = claudeCommand(buildArgs(chat));
  log('spawn', JSON.stringify([cmd, ...cmdArgs]), 'cwd=', chat.cwd);

  let proc;
  try {
    proc = spawn(cmd, cmdArgs, {
      cwd: chat.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: buildEnv(),
    });
  } catch (err) {
    chat.status = 'error';
    sseSend(chat, 'error', { text: '无法启动 claude：' + err.message });
    broadcastState(chat);
    return null;
  }

  chat.proc = proc;
  chat.spawnedConfig = {
    permissionMode: chat.permissionMode,
    model: chat.model,
    extraArgs: chat.extraArgs,
  };
  chat.expectExit = false;
  chat.startedAt = Date.now();

  const approvalWriteFailed = () => {
    if (proc._retired || chat.proc !== proc) return;
    sseSend(chat, 'error', { text: '无法向 Claude Code 传递审批决定，本轮已中断，请检查操作结果。' });
    void terminateChat(chat);
  };
  proc.approvals = createApprovals({
    canPrompt: () => chat.proc === proc && !proc._retired && !chat.stopTimer && !chat.expectExit
      && chat.status === 'running' && chat.spawnedConfig?.permissionMode === 'manual',
    write: (response) => {
      try {
        // write 返回 false 仅表示管道正在缓冲，不能再次发送。
        if (proc.stdin.writable) {
          proc.stdin.write(asciiJson(response) + '\n', err => { if (err) approvalWriteFailed(); });
          return true;
        }
      } catch { /* 与输入管道关闭统一处理 */ }
      approvalWriteFailed();
      return false;
    },
    changed: () => {
      broadcastState(chat);
      broadcastSessionsChanged({ listOnly: true });
    },
  });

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
      if (line.trim()) onClaudeLine(chat, line);
    }
  });

  proc.stderr.on('data', (chunk) => {
    if (proc._retired) return;
    const text = errDec.write(chunk);
    stderrTail = (stderrTail + text).slice(-2000);
    if (text.trim()) sseSend(chat, 'stderr', { text });
  });

  proc.on('error', (err) => {
    if (proc._retired || chat.proc !== proc) return; // 旧进程的错误不影响当前状态
    chat.proc = null;
    chat.ready = false;
    chat.status = 'error';
    proc.approvals.clear();
    sseSend(chat, 'error', { text: 'claude 进程错误：' + err.message + '。本次消息未能完成，请重试。' });
    broadcastState(chat);
  });

  if (proc.stdin) {
    proc.stdin.on('error', (err) => log('stdin error', chat.id, err.message));
  }

  proc.on('exit', (code, signal) => {
    if (proc._retired) return; // restart 路径由 restartClaude 的 done() 接管
    if (chat.proc !== proc) return;
    chat.proc = null;
    chat.ready = false;
    clearIdleTimer(chat);
    if (chat.stopTimer) { clearTimeout(chat.stopTimer); chat.stopTimer = null; }
    const wasActive = chat.status === 'running' || chat.status === 'starting';
    if (wasActive) {
      chat.status = code === 0 ? 'idle' : 'error';
    }
    proc.approvals.clear();
    sseSend(chat, 'exit', { code, signal });
    // 非预期失败：把退出信息和 stderr 尾部带给前端，明确本次消息没有完成
    const failed = code !== 0 && !chat.expectExit;
    if (failed) {
      const tail = stderrTail.trim().split('\n').slice(-3).join('\n');
      sseSend(chat, 'error', {
        text: `claude 进程退出（code=${code ?? 'null'}${signal ? ', signal=' + signal : ''}）${tail ? '：' + tail : ''}。本次消息未能完成，请重试。`,
      });
      if (chat.pending.length) {
        sseSend(chat, 'notice', { text: `${chat.pending.length} 条排队消息未执行` });
        chat.pending.length = 0;
      }
    }
    broadcastState(chat);
    if (wasActive && (chat.sessionId || chat.id.startsWith('s:'))) broadcastSessionsChanged();
    log('exit', chat.id, code, signal);
  });

  return proc;
}

function onClaudeLine(chat, line) {
  let evt;
  try { evt = JSON.parse(line); } catch {
    sseSend(chat, 'stderr', { text: line + '\n' });
    return;
  }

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
  sseSend(chat, 'ev', { d: evt });
  if (init) {
    chat.modelInfo = { id: evt.model, tools: (evt.tools || []).length };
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

function writeUserMessage(chat, { text, images = [], pageId }) {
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
    const line = asciiJson(payload) + '\n';
    chat.proc.stdin.write(line);
    log('send', chat.id, line.length + 'B', `imgs=${images ? images.length : 0}`, 'ready=' + chat.ready);
    chat.status = 'running';
    broadcastState(chat);
    // 只有写入成功的消息才展示给同会话的其他页面，发起页已有本地气泡。
    const blocks = images.map(({ mediaType, data }) => ({ type: 'image', mediaType, data }));
    if (text && text.trim()) blocks.push({ type: 'text', text });
    sseSend(chat, 'user-message', { blocks }, pageId);
    if (chat.sessionId || chat.id.startsWith('s:')) broadcastSessionsChanged();
    return true;
  } catch (err) {
    sseSend(chat, 'error', { text: '写入失败：' + err.message });
    return false;
  }
}

/**
 * 统一发送准入。req = { text, cwd, sessionId, permissionMode, model, extraArgs }。
 * 规则：先检查可接受，接受后才更新共享状态；拒绝的请求不改动 chat 的任何配置。
 * 正在生成 / 正在重启 / 正在清理旧进程 → 一律明确拒绝（包括配置相同的请求）。
 * 被接受的发送绑定不可变的 cwd / 文本 / 权限 / 模型 / 额外参数（pending 里带快照）。
 * @returns {{ok: true} | {ok: false, reason: string}}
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

  // —— 通过准入，以下才允许变更 chat ——
  if (sessionId && !chat.sessionId && !bindSession(chat, sessionId)) {
    return { ok: false, reason: '此会话已在其他进程运行，请从列表重新打开。' };
  }
  applyConfig(chat, req);
  if (req.cwd && !chat.proc) chat.cwd = req.cwd;

  if (!chat.proc) {
    const p = spawnClaude(chat);
    if (!p) return { ok: false, reason: 'claude 进程启动失败' };
    // 注意：claude 在收到第一条输入前不会输出 init 事件，
    // 所以这里必须立刻把消息写进 stdin（管道负责缓冲），不能等 init。
    chat.pending.push(req);
    flushPending(chat);
    return { ok: true };
  }
  if (!configMatches(chat)) {
    chat.pending.push(req); // 触发重启的请求：唯一保留的排队项
    restartClaude(chat);
    return { ok: true };
  }
  writeUserMessage(chat, req);
  return { ok: true };
}

function flushPending(chat) {
  if (!chat.proc) return;
  const queued = chat.pending.splice(0);
  for (const q of queued) writeUserMessage(chat, q);
}

/** 停止：重启等待中 → 取消 respawn（旧进程清理继续）；旧进程退役中 → 无可中断；
 * 否则走 control_request interrupt，2.5s 内没结果再杀进程 */
function stopChat(chat) {
  if (chat.terminating) return;
  if (chat.restarting) {
    cancelRestart(chat);
    const dropped = chat.pending.length;
    chat.pending.length = 0; // 排队消息不补发，由用户决定重发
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
  chat.proc.approvals.clear();
  const req = {
    type: 'control_request',
    request_id: crypto.randomUUID(),
    request: { subtype: 'interrupt' },
  };
  try { chat.proc.stdin.write(JSON.stringify(req) + '\n'); } catch { /* ignore */ }
  sseSend(chat, 'notice', { text: '已发送中断请求…' });

  if (chat.stopTimer) clearTimeout(chat.stopTimer);
  chat.stopTimer = setTimeout(() => {
    chat.stopTimer = null;
    if (chat.proc) {
      log('force kill', chat.id);
      chat.expectExit = true; // 用户主动强杀，退出不报错误
      try { chat.proc.kill(); } catch { /* ignore */ }
      sseSend(chat, 'notice', { text: '已强制结束本轮（下次发消息会用 --resume 续上会话）' });
    }
  }, 2500);
}

/* 空闲回收：长时间没用的会话杀掉 claude 子进程，只留 sessionId；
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
    sseSend(chat, 'notice', { text: '空闲超时，已挂起 claude 进程（下次发消息自动恢复会话）' });
  }, IDLE_TIMEOUT_MIN * 60e3);
  if (chat.idleTimer.unref) chat.idleTimer.unref();
}

/* ------------------------------------------------------------------ */
/* 版本探针（bootstrap 和自检共用，结果缓存）                              */
/* ------------------------------------------------------------------ */

let versionPromise = null;

function probeVersion() {
  if (versionPromise) return versionPromise;
  versionPromise = new Promise((resolve) => {
    let p;
    try {
      const c = claudeCommand(['--version']);
      p = spawn(c.cmd, c.args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env: buildEnv() });
    } catch { return resolve(null); }
    let out = '';
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.on('error', () => resolve(null));
    p.on('exit', () => resolve(out.trim() || null));
    setTimeout(() => { try { p.kill(); } catch { /* ignore */ } resolve(out.trim() || null); }, 10000);
  });
  return versionPromise;
}

/** 终止所有 chat 的子进程，返回等待全部清理完成（或各自到达上限）的 Promise */
function shutdownAll() {
  return Promise.allSettled([...chats.values()].map((chat) => terminateChat(chat)));
}

module.exports = {
  CLAUDE_BIN, ALLOWED_IMAGE_TYPES, normalizeImages, buildEnv, claudeCommand, probeVersion,
  chats, getChat, findChat, forgetChat, applyRemotePolicy, submitMessage, stopChat, cancelRestart, terminateChat, broadcastState, shutdownAll, log,
};
