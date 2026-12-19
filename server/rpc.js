'use strict';
/* stdio JSON-RPC。Codex 省略 jsonrpc 字段，ACP 要求带上。每个子进程有独立的请求表。 */
function createRpc(acp, write) {
  let sequence = 0;
  let closed = false;
  const pending = new Map();
  const send = frame => !closed && write(acp ? { jsonrpc: '2.0', ...frame } : frame);

  function call(method, params, timeout = 60000) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = timeout && setTimeout(() => {
        pending.delete(id);
        reject(new Error(method + ' 等待 CLI 响应超时'));
      }, timeout);
      pending.set(id, { resolve, reject, timer });
      if (!send({ method, params, id })) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error('无法写入 CLI 管道'));
      }
    });
  }

  function receive(frame, handler) {
    if (closed || !frame || typeof frame !== 'object') return;
    const { id, method, params, result, error } = frame;
    if (method) {
      if (id == null) return handler.notify(method, params || {});
      const respond = value => send({ id, result: value });
      if (!handler.request(method, params || {}, id, respond)) {
        send({ id, error: { code: -32601, message: 'Unsupported client request: ' + method } });
      }
      return;
    }
    const job = pending.get(id);
    if (!job) return;
    pending.delete(id);
    clearTimeout(job.timer);
    if (error) job.reject(new Error(error.message || 'CLI 请求失败'));
    else job.resolve(result);
  }

  function close() {
    closed = true;
    for (const { timer, reject } of pending.values()) {
      clearTimeout(timer);
      reject(new Error('CLI 连接已关闭'));
    }
    pending.clear();
  }

  async function initialize() {
    const clientInfo = { name: 'claude_web', version: '2.0.0' };
    if (acp) return call('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo });
    await call('initialize', { clientInfo: { ...clientInfo, title: 'Claude Web' } });
    send({ method: 'initialized', params: {} });
  }

  return { initialize, call, receive, close, notify: (method, params) => send({ method, params }) };
}

module.exports = { createRpc };
