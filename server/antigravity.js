'use strict';
/* Antigravity CLI 的 Agent Client Protocol (ACP v1)。CLI 自己负责文件和终端操作。 */
const modes = { manual: 'default', acceptEdits: 'accept-edits', plan: 'plan' };

function antigravity(ctx) {
  const { rpc, approvals } = ctx;
  let sessionId;
  let imagesSupported;
  let part = 0;
  let previous;

  async function open({ cwd, model, permissionMode }, resume) {
    const init = await rpc.initialize();
    const caps = init.agentCapabilities || {};
    imagesSupported = caps.promptCapabilities?.image;
    // 旧版本只实现 load，回放阶段没有活动 turn，避免把旧消息再次追加到页面。
    const method = !resume ? 'session/new' : caps.sessionCapabilities?.resume ? 'session/resume' : 'session/load';
    const session = await rpc.call(method, { cwd, mcpServers: [], ...(resume && { sessionId: resume }) });
    sessionId = session.sessionId || resume;
    if (!sessionId || (resume && resume !== sessionId)) throw new Error('Antigravity 返回的会话 ID 无效');

    const modeId = modes[permissionMode];
    if (modeId && session.modes?.currentModeId !== modeId) {
      await rpc.call('session/set_mode', { sessionId, modeId });
    }
    const config = session.configOptions?.find(c => c.category === 'model');
    if (model && model !== session.models?.currentModelId && model !== config?.currentValue) {
      // 新版 agy 的 configOptions 提供模型名，旧版的 modelId 还可能包含推理等级。
      if (config?.options?.some(o => o.value === model)) {
        await rpc.call('session/set_config_option', { sessionId, configId: config.id, value: model });
      } else {
        await rpc.call('session/set_model', { sessionId, modelId: model });
      }
    }
    return { id: sessionId, model: model || session.models?.currentModelId || config?.currentValue || '' };
  }

  async function prompt({ text, images }) {
    if (images.length && !imagesSupported) throw new Error('当前 agy 版本不支持图片，请更新后重试');
    previous = null;
    const prompt = images.map(img => ({ type: 'image', mimeType: img.mediaType, data: img.data }));
    if (text.trim()) prompt.push({ type: 'text', text });
    // ACP 在整轮结束时才应答。审批、流式输出和取消都在等待期间处理。
    const result = await rpc.call('session/prompt', { sessionId, prompt }, 0);
    if (result.stopReason === 'max_tokens' || result.stopReason === 'max_turn_requests') {
      ctx.finish('已达到本轮生成上限');
    } else if (result.stopReason === 'refusal') ctx.finish('Antigravity 拒绝了本次请求');
    else ctx.finish();
  }

  function notify(method, p) {
    const turn = ctx.turn;
    if (!turn || method !== 'session/update' || p.sessionId !== sessionId) return;
    const u = p.update;
    switch (u?.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        if (u.content?.type !== 'text') break;
        const key = u.sessionUpdate + ':' + (u.messageId || '');
        if (key !== previous) part++;
        previous = key;
        turn.text(part, u.content.text, u.sessionUpdate === 'agent_thought_chunk');
        break;
      }
      case 'tool_call':
      case 'tool_call_update': {
        previous = null;
        const id = u.toolCallId;
        const input = u.rawInput ?? turn.toolInput(id) ?? { description: u.title };
        turn.tool(id, u.name || u.title, input);
        if (u.status === 'completed' || u.status === 'failed') {
          const output = u.content?.map(c => c.content?.text || c).filter(Boolean);
          turn.result(id, u.rawOutput ?? output ?? u.status, u.status === 'failed');
        }
        break;
      }
      case 'usage_update': turn.usage(u.used, u.size); break;
    }
  }

  function request(method, p, id, respond) {
    if (method !== 'session/request_permission') return false;
    const call = p.toolCall;
    const once = kind => p.options?.find(o => o.kind === kind)?.optionId;
    const yes = once('allow_once');
    const no = once('reject_once');
    const answer = optionId => respond({ outcome: optionId
      ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } });
    if (p.sessionId !== sessionId || !ctx.turn || !call?.toolCallId || !yes || ctx.stopping) {
      answer(null);
      return true;
    }
    const raw = call.rawInput ?? ctx.turn.toolInput(call.toolCallId);
    if (!call.title && !call.locations?.length && !call.content?.length && !Object.keys(raw || {}).length) {
      answer(null);
      return true;
    }
    approvals.requestOnce(id, {
      toolUseId: call.toolCallId, toolName: call.name || call.kind || 'Antigravity', description: call.title,
      input: { ...((raw && typeof raw === 'object') ? raw : { input: raw }),
        ...(call.locations?.length && { locations: call.locations }), ...(call.content?.length && { content: call.content }) },
    }, allow => answer(ctx.stopping ? null : allow ? yes : no));
    return true;
  }

  function interrupt() {
    if (!ctx.turn) return false;
    return rpc.notify('session/cancel', { sessionId });
  }

  return { open, prompt, notify, request, interrupt };
}

module.exports = { antigravity };
