'use strict';
/* 测试用 Codex / Antigravity stdio 对端。不发起网络请求，不执行工具。 */
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');
const args = process.argv.slice(2);
if (process.env.CLAUDE_WEB_TOKEN || process.env.CLAUDE_WEB_PASSWORD) throw new Error('web credentials in CLI environment');
if (args[0] === '--version') {
  console.log('mock-cli 1.0');
  process.exit(0);
}
if (args[0] === 'usage') {
  if (args[1] !== '--json') throw new Error('expected --json');
  console.log(JSON.stringify({ command: { data: { groups: [{ buckets: [
    { id: 'gemini-5h', window: '5h', remaining_fraction: 0.62, reset_time: '2037-01-01T04:00:00Z' },
    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.4 },
    { id: '3p-5h', window: '5h', remaining_fraction: 0 },
    { id: '3p-weekly', window: 'weekly', remaining_count: 8, total_count: 10 },
  ] }] } } }));
  return;
}
const acp = args[0] === 'acp';
if (!acp && args[0] !== 'app-server') throw new Error('unexpected subcommand');
const provider = acp ? 'antigravity' : 'codex';
const separateTurns = process.env.MOCK_HISTORY === 'turns';
const levels = ['low', 'high'];
let model = 'mock-agy';
let effort = 'low';
const agyModels = ['mock-agy', 'mock-pro', 'mock-basic'];
function configOptions() {
  const options = [{ id: 'model', currentValue: model, options: agyModels.map(value => ({ value })) }];
  if (model !== 'mock-basic') options.push({ id: 'thought_level', currentValue: effort, options: levels.map(value => ({ value })) });
  return options;
}
function log(data) {
  if (process.env.AGENT_LOG) fs.appendFileSync(process.env.AGENT_LOG,
    JSON.stringify({ pid: process.pid, provider, ...data }) + '\n');
}
log({ args, cwd: process.cwd() });
const send = frame => console.log(JSON.stringify(acp ? { jsonrpc: '2.0', ...frame } : frame));
const respond = (id, result) => send({ id, result });
let sid = process.env.MOCK_NATIVE_ID || randomUUID();
let promptId, turnId, text;
const update = update => send({ method: 'session/update', params: { sessionId: sid, update } });
const notify = (method, params) => send({ method, params: { threadId: sid, turnId, ...params } });
const command = { command: 'echo 测试', cwd: process.cwd() };
const item = { type: 'commandExecution', id: 'tool', ...command };

function finish(answer, cancelled = false) {
  if (acp) {
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'completed', rawOutput: '测试输出' });
    for (const chunk of ['收到：', answer]) {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } });
    }
    update({ sessionUpdate: 'usage_update', used: 64, size: 8192 });
    respond(promptId, { stopReason: cancelled ? 'cancelled' : 'end_turn' });
  } else {
    notify('item/completed', { item: { ...item, status: 'completed', exitCode: 0, aggregatedOutput: '测试输出' } });
    notify('item/agentMessage/delta', { itemId: 'msg', delta: '收到：' });
    notify('item/completed', { item: { id: 'msg', type: 'agentMessage', text: '收到：' + answer } });
    notify('thread/tokenUsage/updated', { tokenUsage: { last: { totalTokens: 64 }, modelContextWindow: 8192 } });
    notify('turn/completed', { turn: { id: turnId, status: cancelled ? 'interrupted' : 'completed' } });
  }
}

function prompt(id, input) {
  promptId = id;
  if (!acp && turnId) notify('item/agentMessage/delta', { itemId: 'old', delta: '上一轮的迟到消息' });
  turnId = randomUUID();
  text = input.find(b => b.type === 'text')?.text || '图片';
  const dirs = !acp && text.startsWith('目录审批');
  const cwd = text.endsWith('未知') ? undefined : text.endsWith('子目录') ? require('node:path').join(process.cwd(), 'child') : process.cwd();
  if (text === '模拟失败') return send({ id, error: { code: -32000, message: '模拟 CLI 失败' } });
  if (acp) {
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '测试摘要' } });
    update({ sessionUpdate: 'tool_call', toolCallId: 'tool', title: '执行', rawInput: command });
  } else {
    respond(id, { turn: { id: turnId, status: 'inProgress' } });
    notify('turn/started', { turn: { id: turnId } });
    notify('item/completed', { item: { id: 'thought', type: 'reasoning', summary: ['测试摘要'] } });
    notify('item/started', { item: dirs ? { ...item, cwd } : item });
  }
  if (!acp && text.startsWith('忽略中断')) {
    if (text.endsWith('SIGTERM')) process.on('SIGTERM', () => {});
    // 即使输入流关闭也继续运行，模拟无响应的客户端。测试异常时自行回收。
    setTimeout(() => process.exit(1), 15000);
    return;
  }
  if (text === '等待审批' || text === '等待停止' || dirs) {
    send(acp ? {
      id: 'permission', method: 'session/request_permission',
      params: { sessionId: sid, toolCall: { toolCallId: 'tool', title: '执行', rawInput: command },
        options: [{ optionId: 'always', kind: 'allow_always' }, { optionId: 'yes', kind: 'allow_once' },
          { optionId: 'no', kind: 'reject_once' }] },
    } : {
      id: 0, method: 'item/commandExecution/requestApproval',
      params: { threadId: sid, turnId, itemId: 'tool', ...command, ...(dirs && { cwd: undefined }) },
    });
    return;
  }
  finish(text);
}

createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  log(frame);
  const { id, method, params: p, result } = frame;
  if (!method) {
    if (text === '等待审批' || text.startsWith('目录审批')) finish(result.decision || result.outcome.optionId);
    return;
  }
  if (acp && frame.jsonrpc !== '2.0') throw new Error('expected ACP v1');
  switch (method) {
    case 'initialize': return respond(id, acp ? {
      protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: process.env.MOCK_NO_IMAGES !== '1' }, sessionCapabilities: { resume: {} } },
    } : { userAgent: 'codex' });
    case 'initialized': return;
    case 'thread/list': return respond(id, { data: [
      ...(separateTurns ? [{ id: 'moved', cwd: process.cwd(), updatedAt: 1700000000 }] : []),
      { id: 'terminal', cwd: process.cwd(), updatedAt: 1700000000, preview: '终端测试' },
      { id: 'foreign', cwd: '/other', updatedAt: 1700000000, preview: '其他项目' },
    ] });
    case 'thread/read':
      if (separateTurns) return respond(id, { thread: {
        id: p.threadId, cwd: p.threadId === 'moved' ? require('node:path').dirname(process.cwd()) : process.cwd(),
        turns: [
          { items: [{ type: 'userMessage', startedAtMs: Date.parse('2026-01-01T00:00Z'),
            content: [{ type: 'text', text: 'A' }, { type: 'text', text: '1' }] }] },
          { items: [{ type: 'userMessage', startedAtMs: Date.parse('2026-01-01T00:01Z'),
            content: [{ type: 'text', text: 'B' }] }, { type: 'agentMessage', text: '回复' }] },
        ],
      } });
      return respond(id, { thread: { id: p.threadId, cwd: process.cwd(), turns: [{ items: [
      { type: 'userMessage', content: [{ type: 'text', text: '来自终端' }, { type: 'localImage', path: '/private/file' }] },
      { type: 'agentMessage', text: '终端回复' },
    ] }] } });
    case 'session/list': return respond(id, { sessions: [
      ...(separateTurns ? [{ sessionId: 'moved', cwd: process.cwd() }] : []),
      { sessionId: 'terminal', cwd: process.cwd(), title: '终端测试', updatedAt: '2026-01-01T13:02:00Z' },
      { sessionId: 'foreign', cwd: '/other', title: '其他项目' },
    ] });
    case 'session/load':
      sid = p.sessionId;
      if (separateTurns) {
        for (const [messageId, text] of [['a', 'A'], ['a', '1'], ['b', 'B']]) {
          update({ sessionUpdate: 'user_message_chunk', messageId, content: { type: 'text', text } });
        }
        update({ sessionUpdate: 'agent_message_chunk', messageId: 'c', content: { type: 'text', text: '回复' } });
        return respond(id, { sessionId: sid, cwd: sid === 'moved' ? require('node:path').dirname(process.cwd()) : process.cwd() });
      }
      update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '来自终端' } });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '终端' } });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '回复' } });
      return respond(id, { sessionId: sid });
    case 'account/rateLimits/read':
      return respond(id, { rateLimits: {
        primary: { usedPercent: 13, windowDurationMins: 300, resetsAt: 2114413200 },
        secondary: { usedPercent: 35, windowDurationMins: 10080 },
        credits: { balance: '19.5' }, extra: 'private-account-info',
      } });
    case 'model/list': return respond(id, { data: [{
      model: 'mock-codex', displayName: 'Mock Codex', isDefault: true, defaultReasoningEffort: 'low',
      supportedReasoningEfforts: levels.map(reasoningEffort => ({ reasoningEffort })),
    }] });
    case 'thread/start':
    case 'thread/resume':
      sid = p.threadId || sid;
      return respond(id, { thread: { id: sid }, model: p.model || 'mock-codex' });
    case 'session/new':
    case 'session/resume':
      sid = p.sessionId || sid;
      return respond(id, { sessionId: sid, configOptions: configOptions(), models: {
        currentModelId: 'mock-agy-low', availableModels: agyModels.flatMap(m => m === 'mock-basic'
          ? [{ modelId: m }] : levels.map(e => ({ modelId: m + '-' + e }))),
      }, modes: { currentModeId: 'default' } });
    case 'session/set_config_option':
      if (p.configId === 'model') model = p.value;
      if (p.configId === 'thought_level') effort = p.value;
      return respond(id, { configOptions: configOptions() });
    case 'session/close':
    case 'session/set_mode':
    case 'session/set_model': return respond(id, {});
    case 'session/prompt': return prompt(id, p.prompt);
    case 'turn/start': return prompt(id, p.input);
    case 'turn/interrupt':
      if (p.turnId !== turnId) throw new Error('wrong turn');
      respond(id, {});
      if (text.startsWith('忽略中断')) return;
      return finish('停止', true);
    case 'session/cancel': return finish('停止', true);
    default: throw new Error('unexpected method ' + method);
  }
});
