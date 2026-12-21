'use strict';
/* 用户明确选择后才通过 CLI 读取指定项目的终端会话。不扫描其他配置目录，
 * 不读取历史里的本地附件路径，不执行回放中的工具，也不向模型发送提示词。 */
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { buildEnv, command } = require('./providers');
const { createRpc } = require('./rpc');
const { validNativeId, appendWebRecords, resolveTranscript } = require('./transcripts');
const { broadcastSessionsChanged } = require('./channel');

function matchesCwd(dir, expected) {
  return typeof dir === 'string' && path.isAbsolute(dir) && path.relative(expected, dir) === '';
}

async function list(rpc, acp, cwd, cursor) {
  const result = await rpc.call(acp ? 'session/list' : 'thread/list', {
    cwd, ...(cursor && { cursor }),
    ...(!acp && { limit: 40, modelProviders: [], currentAccountOnly: true,
      sourceKinds: ['cli', 'vscode', 'appServer', 'exec'], sortKey: 'updated_at' }),
  });
  const sessions = [];
  for (const item of (acp ? result.sessions : result.data)) {
    const id = acp ? item.sessionId : item.id;
    if (!validNativeId(id) || !matchesCwd(item.cwd, cwd)) continue;
    const title = (acp ? item.title : item.name || item.preview) || id;
    sessions.push({ id, title: title.slice(0, 120), mtime: acp ? Date.parse(item.updatedAt) : item.updatedAt * 1000 });
  }
  return { sessions, nextCursor: result.nextCursor || null };
}

function replay(cwd) {
  const rows = [];
  function add(type, block, timestamp, separator = '') {
    const text = block?.type === 'text' ? block.text : ['image', 'localImage'].includes(block?.type) ? '[图片已省略]' : '';
    if (typeof text !== 'string' || !text) return;
    const last = rows.at(-1);
    if (last?.type === type) last.message.content[0].text += separator + text;
    else rows.push({ type, cwd, ...(timestamp && { timestamp }), message: { content: [{ type: 'text', text }] } });
  }
  function update(u) {
    if (u?.sessionUpdate === 'user_message_chunk') add('user', u.content);
    if (u?.sessionUpdate === 'agent_message_chunk') add('assistant', u.content);
  }
  function thread(data) {
    for (const turn of data.turns) {
      for (const item of turn.items) {
        const ts = item.startedAtMs ? new Date(item.startedAtMs).toISOString() : null;
        if (item.type === 'userMessage') for (const block of item.content) add('user', block, ts, '\n');
        if (item.type === 'agentMessage') add('assistant', { type: 'text', text: item.text }, ts, '\n\n');
      }
    }
  }
  return { rows, update, thread };
}

async function readNativeSessions({ provider, cwd, cursor, sessionId }, signal) {
  const acp = provider === 'antigravity';
  const { cmd, args } = command(provider, [acp ? 'acp' : 'app-server']);
  const proc = spawn(cmd, args, { cwd, env: buildEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const rpc = createRpc(acp, frame => {
    if (!proc.stdin.writable) return false;
    proc.stdin.write(JSON.stringify(frame) + '\n');
    return true;
  });
  const history = replay(cwd);
  const handler = {
    notify(method, p) {
      if (sessionId && p.sessionId === sessionId && method === 'session/update') history.update(p.update);
    },
    request(method, params, id, respond) {
      if (method !== 'session/request_permission') return false;
      respond({ outcome: { outcome: 'cancelled' } });
      return true;
    },
  };
  const reader = createInterface({ input: proc.stdout });
  reader.on('line', line => {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    rpc.receive(frame, handler);
  });
  proc.on('error', rpc.close);
  proc.stdin.on('error', rpc.close);
  proc.on('close', rpc.close);
  signal.addEventListener('abort', rpc.close, { once: true });
  try {
    await rpc.initialize();
    const page = await list(rpc, acp, cwd, cursor);
    if (!sessionId) return page;
    // 不信任浏览器提供的原生 ID，导入前再次核对目录和列表。
    const entry = page.sessions.find(s => s.id === sessionId);
    if (!entry) throw new Error('当前目录的会话列表已变化，请重新选择');
    const id = provider + ':' + sessionId;
    const existing = resolveTranscript(id);
    if (!existing.error && matchesCwd(existing.cwd, cwd)) return { id, recordKey: existing.recordKey };
    if (existing.status !== 404) throw new Error('网页中存在冲突记录，请检查会话目录');
    if (acp) {
      await rpc.call('session/load', { sessionId, cwd, mcpServers: [] });
    } else {
      const { thread } = await rpc.call('thread/read', { threadId: sessionId, includeTurns: true });
      if (thread.id !== sessionId || !matchesCwd(thread.cwd, cwd)) throw new Error('Codex 会话信息已变化');
      history.thread(thread);
    }
    if (!history.rows.length) throw new Error('此会话没有可导入的消息');
    signal.throwIfAborted();
    const recordKey = appendWebRecords(id, null, [{ type: 'ai-title', aiTitle: entry.title, cwd }, ...history.rows]);
    broadcastSessionsChanged();
    return { id, recordKey };
  } finally {
    signal.removeEventListener('abort', rpc.close);
    rpc.close();
    reader.close();
    proc.stdin.end();
    const force = setTimeout(() => proc.kill('SIGKILL'), 2000);
    force.unref();
    proc.once('close', () => clearTimeout(force));
  }
}

module.exports = { readNativeSessions };
