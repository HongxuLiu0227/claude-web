'use strict';
/* 聊天进程管理：常驻 claude 子进程、stream-json 协议、空闲回收、interrupt 停止。 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { StringDecoder } = require('string_decoder');
const { argv, IDLE_TIMEOUT_MIN, PERMISSION_MODES } = require('./config');
const { sseSend, broadcastSessionsChanged } = require('./sse');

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

function getChat(id, cwd) {
  let c = chats.get(id);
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
      permissionMode: 'bypassPermissions',
      model: '',
      extraArgs: '',
      cost: 0,
      modelInfo: null,
      stopTimer: null,
      idleTimer: null,
      spawnedConfig: null,  // 本次进程启动时写入命令行的配置快照
      needsRestart: false,  // 生成中收到配置变更：本轮结束后重启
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
    permissionMode: chat.permissionMode,
    model: chat.modelInfo ? chat.modelInfo.id : chat.model,
  });
}

function buildArgs(chat) {
  const a = [
    '-p',
    '--verbose',
    '--output-format', 'stream-json',
    '--input-format', 'stream-json',
    '--include-partial-messages',
  ];
  if (chat.sessionId) a.push('--resume', chat.sessionId);
  a.push('--permission-mode', PERMISSION_MODES.includes(chat.permissionMode) ? chat.permissionMode : 'bypassPermissions');
  if (chat.model) a.push('--model', chat.model);
  a.push(...splitArgs(chat.extraArgs));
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

/** 重启 claude 进程应用新配置：杀旧进程，退出后 respawn（带 --resume 保持会话）。
 * pending 队列里的消息由新进程的 init 处理逻辑统一 flush。 */
function restartClaude(chat) {
  const old = chat.proc;
  if (!old) return spawnClaude(chat);
  chat.proc = null;
  chat.ready = false;
  log('restart（启动配置变更）', chat.id, chat.sessionId || '');
  let respawned = false;
  const respawn = () => {
    if (respawned) return;
    respawned = true;
    // 排队的消息立即写入新进程 stdin（管道缓冲，等 init 后 claude 才会处理），不能等 init
    if (spawnClaude(chat)) flushPending(chat);
  };
  old.once('exit', respawn);
  setTimeout(respawn, 2000); // 兜底：老进程迟迟不退也强制推进（spawnClaude 有 chat.proc 去重）
  try { old.stdin.end(); } catch { /* ignore */ }
  try { old.kill(); } catch { /* ignore */ }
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
  chat.startedAt = Date.now();

  const dec = new StringDecoder('utf8');
  const errDec = new StringDecoder('utf8');

  proc.stdout.on('data', (chunk) => {
    chat.buffer += dec.write(chunk);
    let i;
    while ((i = chat.buffer.indexOf('\n')) >= 0) {
      const line = chat.buffer.slice(0, i);
      chat.buffer = chat.buffer.slice(i + 1);
      if (line.trim()) onClaudeLine(chat, line);
    }
  });

  proc.stderr.on('data', (chunk) => {
    const text = errDec.write(chunk);
    if (text.trim()) sseSend(chat, 'stderr', { text });
  });

  proc.on('error', (err) => {
    if (chat.proc !== proc) return; // 旧进程（restart 后）的错误不影响当前状态
    chat.proc = null;
    chat.ready = false;
    chat.status = 'error';
    sseSend(chat, 'error', { text: 'claude 进程错误：' + err.message });
    broadcastState(chat);
  });

  if (proc.stdin) {
    proc.stdin.on('error', (err) => log('stdin error', chat.id, err.message));
  }

  proc.on('exit', (code, signal) => {
    if (chat.proc !== proc) return; // 旧进程（restart 后）的退出不覆盖新进程状态
    chat.proc = null;
    chat.ready = false;
    clearIdleTimer(chat);
    if (chat.stopTimer) { clearTimeout(chat.stopTimer); chat.stopTimer = null; }
    if (chat.status === 'running' || chat.status === 'starting') {
      chat.status = code === 0 ? 'idle' : 'error';
    }
    sseSend(chat, 'exit', { code, signal });
    broadcastState(chat);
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

  sseSend(chat, 'ev', { d: evt });

  if (evt.type === 'system' && evt.subtype === 'init') {
    if (evt.session_id && evt.session_id !== chat.sessionId) {
      chat.sessionId = evt.session_id;
      broadcastSessionsChanged(); // 新会话诞生，通知所有页面刷新列表
    }
    chat.modelInfo = { id: evt.model, tools: (evt.tools || []).length };
    chat.ready = true;
    const queued = chat.pending.splice(0);
    for (const q of queued) writeUserMessage(chat, q);
    if (!queued.length && chat.status === 'starting') chat.status = 'idle';
    broadcastState(chat);
    scheduleIdleReap(chat);
  } else if (evt.type === 'result') {
    chat.status = 'idle';
    if (typeof evt.total_cost_usd === 'number') chat.cost = evt.total_cost_usd;
    if (chat.stopTimer) { clearTimeout(chat.stopTimer); chat.stopTimer = null; }
    broadcastState(chat);
    broadcastSessionsChanged(); // 转录文件已更新
    if (chat.needsRestart && chat.proc) {
      // 生成中收到的配置变更：本轮已结束，现在重启进程应用新配置
      chat.needsRestart = false;
      restartClaude(chat);
    } else {
      scheduleIdleReap(chat);
    }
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

function writeUserMessage(chat, text) {
  if (!chat.proc) return false;
  clearIdleTimer(chat);
  const payload = { type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } };
  try {
    const line = asciiJson(payload) + '\n';
    chat.proc.stdin.write(line);
    log('send', chat.id, line.length + 'B', 'ready=' + chat.ready);
    chat.status = 'running';
    broadcastState(chat);
    return true;
  } catch (err) {
    sseSend(chat, 'error', { text: '写入失败：' + err.message });
    return false;
  }
}

function sendToChat(chat, text) {
  if (!chat.proc) {
    const p = spawnClaude(chat);
    if (!p) return false;
    // 注意：claude 在收到第一条输入前不会输出 init 事件，
    // 所以这里必须立刻把消息写进 stdin（管道负责缓冲），不能等 init。
    if (chat.ready) writeUserMessage(chat, text);
    else chat.pending.push(text);
    flushPending(chat);
    return true;
  }
  if (!configMatches(chat)) {
    // 配置变了：这条消息必须用新配置跑，重启进程才能生效
    chat.pending.push(text);
    if (chat.status === 'running') {
      // 正在生成：不重启、不重复发送、不提前应用；本轮结束后由 result 处理逻辑重启
      chat.needsRestart = true;
      sseSend(chat, 'notice', { text: '启动配置已变更，本轮结束后将重启 claude 进程应用新配置…' });
    } else {
      restartClaude(chat);
    }
    return true;
  }
  return writeUserMessage(chat, text);
}

function flushPending(chat) {
  if (!chat.proc) return;
  const queued = chat.pending.splice(0);
  for (const q of queued) writeUserMessage(chat, q);
}

/** 停止：优先走 control_request interrupt，2.5s 内没结果再杀进程 */
function stopChat(chat) {
  if (!chat.proc) return;
  clearIdleTimer(chat);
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
    if (!chat.proc || chat.status !== 'idle') return;
    log('idle reap', chat.id, chat.sessionId || '');
    try { chat.proc.stdin.end(); } catch { /* ignore */ }
    try { chat.proc.kill(); } catch { /* ignore */ }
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

function shutdownAll() {
  for (const chat of chats.values()) {
    try { chat.proc && chat.proc.kill(); } catch { /* ignore */ }
  }
}

module.exports = {
  CLAUDE_BIN, buildEnv, claudeCommand, probeVersion,
  chats, getChat, sendToChat, stopChat, shutdownAll, log,
};
