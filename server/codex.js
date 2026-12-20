'use strict';
/* Codex CLI 的 app-server v2（stdio），按 thread 和 turn 过滤事件。 */
const policy = {
  manual: { approvalPolicy: 'on-request', sandbox: 'read-only' },
  plan: { approvalPolicy: 'never', sandbox: 'read-only' },
  acceptEdits: { approvalPolicy: 'never', sandbox: 'workspace-write' },
  bypassPermissions: { approvalPolicy: 'never', sandbox: 'danger-full-access' },
};

function codex(ctx) {
  const { rpc, approvals } = ctx;
  let threadId;

  async function open({ cwd, model, effort, permissionMode }, resume) {
    await rpc.initialize();
    const result = await rpc.call(resume ? 'thread/resume' : 'thread/start', {
      ...(resume && { threadId: resume, excludeTurns: true }), cwd, ...(model && { model }),
      ...policy[permissionMode], approvalsReviewer: 'user',
    });
    threadId = result.thread.id;
    return { id: threadId, model: result.model || model, effort: effort || result.reasoningEffort || '' };
  }

  async function prompt({ text, images, effort }) {
    const turn = ctx.turn;
    const input = images.map(img => ({ type: 'image', url: 'data:' + img.mediaType + ';base64,' + img.data }));
    if (text.trim()) input.push({ type: 'text', text, text_elements: [] });
    const response = await rpc.call('turn/start', { threadId, input, ...(effort && { effort }) });
    turn.turnId = response.turn.id;
  }

  function interrupt() {
    const turnId = ctx.turn?.turnId;
    if (!turnId) return false;
    void rpc.call('turn/interrupt', { threadId, turnId }).catch(() => {}); // 进程层有强制停止兜底
    return true;
  }

  function notify(method, p) {
    const turn = ctx.turn;
    if (!turn || p.threadId !== threadId) return;
    if (method === 'serverRequest/resolved') return approvals.cancel(p.requestId);
    // turn/started 可能与 turn/start 的应答在同一批数据中。绑定之前丢弃上一轮的迟到事件。
    if (method === 'turn/started' && !turn.turnId) turn.turnId = p.turn.id;
    if (!turn.turnId || (p.turnId || p.turn?.id) !== turn.turnId) return;
    switch (method) {
      case 'turn/completed':
        ctx.finish(p.turn.status === 'failed' ? p.turn.error?.message || 'Codex 生成失败' : '');
        break;
      case 'thread/tokenUsage/updated':
        turn.usage(p.tokenUsage?.last?.totalTokens, p.tokenUsage?.modelContextWindow);
        break;
      case 'item/agentMessage/delta':
      case 'item/plan/delta': turn.text(p.itemId, p.delta); break;
      case 'item/reasoning/summaryTextDelta':
        turn.text(p.itemId + ':' + p.summaryIndex, p.delta, true);
        break;
      case 'item/fileChange/patchUpdated': turn.tool(p.itemId, '文件修改', { changes: p.changes }); break;
      case 'item/started':
      case 'item/completed': renderItem(turn, p.item, method === 'item/completed'); break;
    }
  }

  function request(method, p, id, respond) {
    if (method === 'item/permissions/requestApproval') {
      // 该接口会授予整轮或整个会话的权限，网页只提供单次操作审批。
      respond({ permissions: {}, scope: 'turn' });
      return true;
    }
    const file = method === 'item/fileChange/requestApproval';
    if (!file && method !== 'item/commandExecution/requestApproval') return false;
    const active = !ctx.stopping && p.threadId === threadId && p.turnId && p.turnId === ctx.turn?.turnId;
    const input = active && ctx.turn.toolInput(p.itemId);
    const network = p.networkApprovalContext;
    const command = p.command || input?.command;
    const supported = file ? input?.changes?.length : network || command;
    const decisions = p.availableDecisions;
    if (!active || !supported || p.grantRoot || (p.kind && p.kind !== 'command')
        || (decisions && !decisions.includes('accept'))) {
      respond({ decision: 'decline' });
      return true;
    }
    approvals.requestOnce(id, {
      toolUseId: p.itemId, description: p.reason,
      toolName: file ? '文件修改' : network ? '网络访问' : 'Bash',
      input: file ? input : network ? { network, command } : { command, cwd: p.cwd || input?.cwd },
    }, allow => respond({ decision: allow ? 'accept' : 'decline' }));
    return true;
  }

  return { open, prompt, interrupt, notify, request };
}

function renderItem(turn, item, done) {
  const { type, id, status } = item;
  const failed = status === 'failed' || status === 'declined';
  switch (type) {
    case 'plan':
    case 'agentMessage':
      if (done) turn.text(id, item.text, false, true);
      break;
    case 'reasoning':
      if (done) item.summary?.forEach((text, i) => turn.text(id + ':' + i, text, true, true));
      break;
    case 'commandExecution':
      turn.tool(id, 'Bash', { command: item.command, cwd: item.cwd });
      if (done) turn.result(id, item.aggregatedOutput ?? status, failed || !!item.exitCode);
      break;
    case 'fileChange':
      turn.tool(id, '文件修改', { changes: item.changes });
      if (done) turn.result(id, status, failed);
      break;
    case 'mcpToolCall':
      turn.tool(id, item.server + '/' + item.tool, item.arguments);
      if (done) turn.result(id, item.error || item.result, failed || !!item.error);
      break;
    case 'webSearch':
      turn.tool(id, 'WebSearch', { query: item.query });
      if (done) turn.result(id, item.action);
      break;
  }
}

module.exports = { codex };
