'use strict';
const { validNativeId, nativeId, appendWebRecords } = require('./transcripts');
const { createRpc } = require('./rpc');
const { createTurn } = require('./agent-turn');
const { codex } = require('./codex');
const { antigravity } = require('./antigravity');

// 进程与一次初始化绑定。重启、停止和回收后，旧进程的异步回调不能再发起新一轮。
function createAgent({ chat, approvals, write, emit, fail, notice }) {
  const rpc = createRpc(chat.provider === 'antigravity', write);
  const ctx = { rpc, approvals, finish, notice, turn: null, stopping: false };
  const client = chat.provider === 'codex' ? codex(ctx) : antigravity(ctx);
  let closed = false;
  let session;

  async function send(req, message, publish) {
    try {
      if (!session) {
        const resume = chat.sessionId && nativeId(chat.sessionId);
        session = await client.open(chat, resume, req);
        if (closed || ctx.stopping) return;
        if (!validNativeId(session.id) || (resume && resume !== session.id)) throw new Error('CLI 返回了不匹配的会话 ID');
      } else client.validate?.(req);
      const id = chat.provider + ':' + session.id;
      chat.recordKey = appendWebRecords(id, chat.recordKey, [{ type: 'user', cwd: chat.cwd, message }]);
      publish();
      if (!chat.ready) emit({ type: 'system', subtype: 'init', session_id: id, model: session.model, effort: session.effort });
      if (closed || ctx.stopping) return;
      ctx.turn = createTurn(session.model, emit, session.effort);
      await client.prompt(req);
    } catch (err) {
      req.confirm?.({ ok: false, reason: err.code === 'UNSUPPORTED_IMAGES' ? err.message : '图片未发送，请检查 CLI 状态。' });
      if (!closed && !ctx.stopping) fail(err);
    } finally {
      req.confirm?.({ ok: false, reason: '投递前已停止，图片未发送。' });
    }
  }

  function save(error) {
    const turn = ctx.turn;
    if (!turn) return;
    ctx.turn = null;
    const rows = turn.records(error);
    if (rows.length) appendWebRecords(chat.sessionId, chat.recordKey, rows);
  }

  function finish(error) {
    if (closed || !ctx.turn) return;
    const modelUsage = ctx.turn.modelUsage();
    save(error ? '出错了：' + error : '');
    ctx.stopping = false;
    emit({ type: 'result', session_id: chat.sessionId, modelUsage, is_error: !!error, result: error || '' });
  }

  function interrupt() {
    ctx.stopping = true;
    approvals.clear(true);
    return client.interrupt();
  }

  function close(error) {
    if (closed) return;
    closed = true;
    rpc.close();
    save(error);
  }

  return { send, receive: frame => rpc.receive(frame, client), interrupt, close };
}

module.exports = { createAgent };
