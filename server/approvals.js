'use strict';
/* CLI 的 request_id 只用于原进程。网页持有一次性编号，决策不能替换输入或写入权限规则。 */
const { randomUUID } = require('node:crypto');

function validDecision(body) {
  return body && typeof body.chatId === 'string' && !!body.chatId
    && typeof body.approvalId === 'string' && !!body.approvalId
    && (body.decision === 'allow' || body.decision === 'deny')
    && Object.keys(body).length === 3;
}

// 每个进程独立持有请求。跨页面、断线重连都读取这份快照，不依赖聊天记录重建授权。
function createApprovals({ canPrompt, write, changed }) {
  const pending = new Map();

  function reply(requestId, response) {
    return write({
      type: 'control_response',
      response: { subtype: 'success', request_id: requestId, response },
    });
  }

  // 协议层只保留本次操作的回调。浏览器拿不到 RPC 编号，也不能选择永久授权。
  function requestOnce(requestId, details, respond) {
    if (pending.has(requestId)) return;
    if (!canPrompt()) return respond(false);
    pending.set(requestId, { item: { id: randomUUID(), ...details }, respond });
    changed();
  }

  function cancel(requestId) {
    if (pending.delete(requestId)) changed();
  }

  function handle(event) {
    const { request_id: requestId, request } = event;
    if (typeof requestId !== 'string' || !requestId) return;
    if (event.type === 'control_cancel_request') {
      cancel(requestId);
      return;
    }
    if (pending.has(requestId)) return;
    if (request?.subtype !== 'can_use_tool') {
      write({ type: 'control_response', response: {
        subtype: 'error', request_id: requestId, error: '当前网页不支持此类交互请求',
      } });
      return;
    }
    const { tool_name: toolName, tool_use_id: toolUseId, input, description } = request;
    if (!canPrompt() || typeof toolName !== 'string' || !toolName
        || !input || typeof input !== 'object' || Array.isArray(input)) {
      reply(requestId, { behavior: 'deny', message: '当前操作无法请求人工审批。' });
      return;
    }
    // 回答问题需要用户填写内容，不能把「允许」当作用户的答案。
    if (toolName === 'AskUserQuestion') {
      reply(requestId, { behavior: 'deny', message: '请在聊天中直接向用户提问并等待下一条消息。' });
      return;
    }
    requestOnce(requestId, {
      toolName, input,
      ...(typeof toolUseId === 'string' && { toolUseId }),
      ...(typeof description === 'string' && { description }),
    }, allow => reply(requestId, allow
      ? { behavior: 'allow', updatedInput: input }
      : { behavior: 'deny', message: '用户拒绝了本次操作。' }));
  }

  function decide(id, decision) {
    if (!canPrompt()) return null;
    for (const [requestId, { item, respond }] of pending) {
      if (item.id !== id) continue;
      // 在写入前同步消费，两个设备同时操作也只写一次。失败时绝不自动重试。
      pending.delete(requestId);
      const ok = respond(decision === 'allow');
      changed();
      return { ok, toolName: item.toolName };
    }
    return null;
  }

  function clear(reject = false) {
    if (!pending.size) return;
    if (reject) for (const { respond } of pending.values()) respond(false);
    pending.clear();
    changed();
  }

  return {
    handle, requestOnce, cancel, decide, clear,
    snapshot: () => [...pending.values()].map(p => p.item),
    get size() { return pending.size; },
  };
}

module.exports = { createApprovals, validDecision };
