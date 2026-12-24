/* 协议 mock：不调用 API，按 claude stream-json 的形状输出事件，用于本地联调
 *
 * 测试增强：
 *  - MOCK_LOG 环境变量：追加 JSONL 进程记录 {t,pid,event,argv?/text?}，
 *    供测试断言进程启动/退出/收到消息的顺序与次数
 *  - --mock-fail：启动即 stderr + 退出码 1（重启失败场景）
 *  - --mock-hang-exit：忽略 SIGTERM 并输出一条迟到的 result（延迟退出 + 迟到输出隔离场景）
 *  - 人工审批模式下发送「审批命令」「审批编辑」「审批并行」模拟工具请求，不执行工具
 */
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const readline = require('readline');

// 让 `--version` 探针也能正常返回（否则自检/界面会显示“未检测到”）
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  console.log('mock-1.0.0 (Claude Code)');
  process.exit(0);
}

if (process.argv.includes('--safe-mode') && process.argv.includes('--no-session-persistence')) {
  readline.createInterface({ input: process.stdin }).once('line', line => {
    const frame = JSON.parse(line);
    if (frame.type !== 'control_request' || frame.request?.subtype !== 'get_usage' || !frame.request.skip_behaviors) process.exit(1);
    process.stdout.write(JSON.stringify({ type: 'control_response', response: {
      subtype: 'success', request_id: frame.request_id, response: { rate_limits_available: true, rate_limits: {
        five_hour: { utilization: 23, resets_at: '2037-01-01T05:00:00Z' },
        seven_day: { utilization: 75, resets_at: '2037-01-07T00:00:00Z' },
        ...(process.env.MOCK_MODEL_LIMITS && {
          seven_day_sonnet: { utilization: 91 },
          limits: [{ kind: 'weekly_scoped', group: 'weekly', scope: { model: { display_name: 'Opus' } }, percent: 100 }],
        }),
      } },
    } }) + '\n', () => process.exit(0));
  });
  return;
}

if (process.argv.includes('--bare')) {
  readline.createInterface({ input: process.stdin }).once('line', line => {
    const frame = JSON.parse(line);
    const models = [
      { value: 'default', displayName: 'Default', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
      { value: 'sonnet', displayName: 'Sonnet', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
      { value: 'haiku', displayName: 'Haiku' },
    ];
    process.stdout.write(JSON.stringify({ type: 'control_response', response: {
      subtype: 'success', request_id: frame.request_id, response: { models },
    } }) + '\n', () => process.exit(0));
  });
  return;
}

// 故意启动失败模式：供测试「重启失败」场景（stderr + 非零退出）
if (process.argv.includes('--mock-fail')) {
  process.stderr.write('mock: 故意启动失败\n');
  process.exit(1);
}

const HANG_EXIT = process.argv.includes('--mock-hang-exit');
// 与 hang 分开：只有显式要求才在 SIGTERM 时输出迟到 result——
 // 服务退出测试中 mock 必须保持静默，否则写已关闭的管道触发 EPIPE，掩盖清理问题
const LATE_RESULT = process.argv.includes('--mock-late-result');

// --mock-delay=NNNN：每轮回复前额外等待 N 毫秒（可控时序，供忙时/竞态测试用）
const DELAY_ARG = process.argv.find((a) => a.startsWith('--mock-delay='));
const TURN_DELAY = DELAY_ARG ? Number(DELAY_ARG.split('=')[1]) || 0 : 0;

const LOG = process.env.MOCK_LOG;
function logRec(o) {
  if (!LOG) return;
  try { fs.appendFileSync(LOG, JSON.stringify({ t: Date.now(), pid: process.pid, ...o }) + '\n'); } catch { /* ignore */ }
}
logRec({ event: 'start', argv: process.argv.slice(2) });
process.on('exit', () => logRec({ event: 'exit' }));

if (HANG_EXIT) {
  // 挂住事件循环：stdin 关闭也不会自然退出，只能等 SIGKILL
  setInterval(() => { /* keep alive */ }, 60000);
  const onRetire = event => {
    logRec({ event });
    if (LATE_RESULT) {
      // 迟到输出：已被服务端标记退役的进程，其 stdout 必须被隔离，不能影响当前状态
      emit({ type: 'result', subtype: 'success', is_error: false, duration_ms: 1, num_turns: 1, result: '迟到输出', session_id: SESSION, total_cost_usd: 0 });
      logRec({ event: 'late-result' });
    }
  };
  if (process.platform === 'win32') process.stdin.on('end', () => onRetire('eof'));
  else process.on('SIGTERM', () => onRetire('sigterm'));
} else {
  // 记录信号并优雅退出（保证 exit 记录一定写入，供时序断言）
  process.on('SIGTERM', () => { logRec({ event: 'sigterm' }); process.exit(0); });
}

const SESSION = process.argv.includes('--resume')
  ? process.argv[process.argv.indexOf('--resume') + 1]
  : crypto.randomUUID();
const MODE = process.argv.includes('--permission-mode')
  ? process.argv[process.argv.indexOf('--permission-mode') + 1]
  : 'bypassPermissions';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function emit(o) { process.stdout.write(JSON.stringify(o) + '\n'); }

function init() {
  emit({
    type: 'system', subtype: 'init', cwd: process.cwd(), session_id: SESSION,
    tools: ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Task', 'WebFetch'],
    mcp_servers: [], model: 'mock-model', permissionMode: MODE,
    apiKeySource: 'none', claude_code_version: 'mock-1.0', uuid: crypto.randomUUID(),
    // mock 附加字段：供测试断言实际启动参数与进程身份
    argv: process.argv.slice(2), pid: process.pid,
  });
}

function delta(index, d) {
  emit({
    type: 'stream_event', session_id: SESSION, parent_tool_use_id: null,
    event: { type: 'content_block_delta', index, delta: d },
  });
}

function startBlock(index, block) {
  emit({
    type: 'stream_event', session_id: SESSION, parent_tool_use_id: null,
    event: { type: 'content_block_start', index, content_block: block },
  });
}

function stopBlock(index) {
  emit({
    type: 'stream_event', session_id: SESSION, parent_tool_use_id: null,
    event: { type: 'content_block_stop', index },
  });
}

function assistantMsg(id, blocks) {
  emit({
    type: 'assistant', parent_tool_use_id: null, session_id: SESSION,
    uuid: crypto.randomUUID(),
    message: { id, type: 'message', role: 'assistant', model: 'mock-model', content: blocks, stop_reason: null, stop_sequence: null, usage: { input_tokens: 120, output_tokens: 30 } },
  });
}

/* 人工审批只模拟协议。先报告工具调用，再等待每项 control_response，绝不执行输入内容。 */
const bash = { name: 'Bash', input: { command: "echo '人工审批测试'", description: '显示中文测试文字' } };
const edit = { name: 'Edit', input: { file_path: 'src/问候.ts', old_string: '你好', new_string: '你好，世界' } };
const approvalCases = new Map([
  ['审批命令', [bash]], ['审批编辑', [edit]], ['审批并行', [bash, edit]],
  ['审批取消', [bash, edit]], ['审批退出', [bash, edit]],
]);
let approvals = [];
let exitOnReply = false;

function requestApprovals(text) {
  exitOnReply = text === '审批退出';
  approvals = approvalCases.get(text).map(({ name, input }) => ({
    id: crypto.randomUUID(), tool: { type: 'tool_use', id: 'tool_' + crypto.randomUUID(), name, input },
  }));
  assistantMsg('msg_' + crypto.randomUUID(), approvals.map(a => a.tool));
  for (const { id, tool } of approvals) {
    logRec({ event: 'approval-request', id, tool: tool.name });
    emit({
      type: 'control_request', request_id: id,
      request: { subtype: 'can_use_tool', tool_use_id: tool.id, tool_name: tool.name, input: tool.input },
    });
  }
  if (text === '审批取消') {
    const cancelled = approvals.shift();
    emit({ type: 'control_cancel_request', request_id: cancelled.id });
  }
}

function receiveApproval(response) {
  logRec({ event: 'approval-response', response });
  const item = approvals.find(a => a.id === response?.request_id);
  if (!item || item.answer || response.subtype !== 'success') return;
  if (exitOnReply) process.exit(1); // 另一个请求仍未决时退出，验证状态清理
  const decision = response.response?.behavior;
  if (decision !== 'allow' && decision !== 'deny') return;
  item.answer = (decision === 'allow' ? '已允许 ' : '已拒绝 ') + item.tool.name;
  emit({
    type: 'user', session_id: SESSION, uuid: crypto.randomUUID(),
    message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: item.tool.id, content: item.answer, is_error: decision === 'deny' },
    ] },
  });
  if (approvals.some(a => !a.answer)) return;
  const result = '审批结果：' + approvals.map(a => a.answer).join('、');
  approvals = [];
  assistantMsg('msg_' + crypto.randomUUID(), [{ type: 'text', text: result }]);
  emit({ type: 'result', subtype: 'success', is_error: false, result, session_id: SESSION, total_cost_usd: 0 });
}

const REPLY = `好的，我看了下这个目录。

## 结论

- 这是一个 **测试** 项目，入口在 \`index.js\`
- 依赖不多，可以直接跑

\`\`\`js
const x = 1 + 1;
console.log(x); // 2
\`\`\`

| 文件 | 作用 |
| --- | --- |
| index.js | 入口 |
| package.json | 配置 |

> 提示：以上都是 mock 数据。

需要我继续做点什么吗？`;

async function turn(text) {
  if (TURN_DELAY) await sleep(TURN_DELAY);
  init();
  if (MODE === 'manual' && approvalCases.has(text)) return requestApprovals(text);
  const msgId = 'msg_' + crypto.randomUUID().slice(0, 8);
  emit({ type: 'stream_event', session_id: SESSION, event: { type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: 'mock-model', content: [] } } });

  /* 思考块 */
  startBlock(0, { type: 'thinking', thinking: '' });
  for (const t of ['用户想让我看看目录。', '先列一下文件，再总结。']) {
    await sleep(120);
    delta(0, { type: 'thinking_delta', thinking: t + '\n' });
  }
  stopBlock(0);
  assistantMsg(msgId, [{ type: 'thinking', thinking: '用户想让我看看目录。\n先列一下文件，再总结。\n' }]);

  /* 文本 */
  startBlock(1, { type: 'text', text: '' });
  const head = '好的，我先看看这个目录里有什么。\n\n';
  for (const ch of head) { await sleep(8); delta(1, { type: 'text_delta', text: ch }); }
  stopBlock(1);

  /* 工具调用 */
  const toolId = 'tool_' + crypto.randomUUID().slice(0, 8);
  const input = { command: 'ls -la', description: '列出目录内容' };
  const json = JSON.stringify(input);
  startBlock(2, { type: 'tool_use', id: toolId, name: 'Bash', input: {} });
  for (let i = 0; i < json.length; i += 7) { await sleep(15); delta(2, { type: 'input_json_delta', partial_json: json.slice(i, i + 7) }); }
  stopBlock(2);
  assistantMsg(msgId, [{ type: 'text', text: head }, { type: 'tool_use', id: toolId, name: 'Bash', input }]);

  await sleep(400);

  /* 工具结果 */
  emit({
    type: 'user', session_id: SESSION, uuid: crypto.randomUUID(),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'total 12\ndrwxr-xr-x 1 user 197121 0 Dec 3 15:00 .\n-rw-r--r-- 1 user 197121 42 Dec 3 15:00 index.js\ndrwxr-xr-x 1 user 197121 0 Dec 3 15:00 node_modules', is_error: false }] },
  });

  /* 第二段文本（流式） */
  const msg2 = 'msg_' + crypto.randomUUID().slice(0, 8);
  emit({ type: 'stream_event', session_id: SESSION, event: { type: 'message_start', message: { id: msg2, type: 'message', role: 'assistant', model: 'mock-model', content: [] } } });
  startBlock(0, { type: 'text', text: '' });
  for (const ch of REPLY) { await sleep(6); delta(0, { type: 'text_delta', text: ch }); }
  stopBlock(0);
  assistantMsg(msg2, [{ type: 'text', text: REPLY }]);

  emit({
    type: 'result', subtype: 'success', is_error: false, duration_ms: 4200, num_turns: 2,
    result: REPLY, session_id: SESSION, total_cost_usd: 0.0123,
    usage: { input_tokens: 1200, output_tokens: 210 },
  });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let o;
  try { o = JSON.parse(line); } catch { return; }
  if (o.type === 'control_response') return receiveApproval(o.response);
  if (o.type === 'control_request') {
    approvals = [];
    emit({ type: 'control_response', response: { subtype: 'success', request_id: o.request_id } });
    emit({ type: 'result', subtype: 'success', is_error: false, duration_ms: 10, num_turns: 1, result: 'interrupted', session_id: SESSION, total_cost_usd: 0.0123 });
    return;
  }
  if (o.type === 'user') {
    const blocks = (o.message && Array.isArray(o.message.content)) ? o.message.content : [];
    const textBlk = blocks.find((b) => b && b.type === 'text');
    const images = blocks.filter((b) => b && b.type === 'image').map((b) => b.source && b.source.media_type);
    const text = (textBlk && textBlk.text) || '';
    logRec({ event: 'msg', text, ...(images.length ? { images } : {}) });
    turn(text).catch((e) => { process.stderr.write('mock error: ' + e.message + '\n'); });
  }
});
