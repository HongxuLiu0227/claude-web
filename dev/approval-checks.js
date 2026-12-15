'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual: same } = require('node:util');
const { createApprovals } = require('../server/approvals');

function checkProtocol(check) {
  // 模拟协议层拒绝和进程输入管道关闭，无需实际启动模型。
  const writes = [];
  const queue = createApprovals({
    canPrompt: () => true,
    changed() {},
    write(evt) { writes.push(evt.response); return false; },
  });
  const request = (id, tool, input) => queue.handle({
    type: 'control_request', request_id: id,
    request: { subtype: 'can_use_tool', tool_name: tool, input },
  });
  request('question', 'AskUserQuestion', { questions: [] });
  request('invalid', 'Edit', null);
  check('需要填写答案的问题与无效输入不能通过点击允许放行',
    !queue.size && writes.length === 2 && writes.every(r => r.response?.behavior === 'deny'));
  request('one', 'Bash', { command: 'echo one' });
  request('one', 'Bash', { command: 'echo two' });
  const [item] = queue.snapshot();
  check('未决中的重复请求不能替换原始命令', queue.size === 1 && item.input.command === 'echo one' && item.id !== 'one');
  const result = queue.decide(item.id, 'allow');
  check('写入失败只报告失败，不能重放决定', result?.ok === false && !queue.size
    && !queue.decide(item.id, 'allow') && writes.length === 3);
}

/* 使用真实 HTTP / WebSocket 和 mock CLI 管道。审批是否生效还需核对 mock 收到的回复。 */
module.exports = async function checkApprovals({
  base, remote, TOKEN, FAKE_CLAUDE_HOME, AUDIT_LOG,
  check, get, openChatStream, postChat, waitFor, argvHas, readMockLog,
}) {
  const label = remote ? '远程人工审批' : '人工审批';
  if (!remote) checkProtocol(check);
  const chatId = 'n:approval-' + (remote ? 'remote' : 'local');
  const send = (text, extraArgs = '') => postChat(chatId, text, { permissionMode: 'manual', extraArgs }, base);
  const post = async (body, action = 'approval', auth = true) => {
    const headers = { 'Content-Type': 'application/json' };
    if (auth) headers.Authorization = 'Bearer ' + TOKEN;
    const res = await fetch(base + '/api/' + action, { method: 'POST', headers, body: JSON.stringify(body) });
    return { status: res.status, ...await res.json() };
  };
  const desktop = openChatStream(chatId, base, 'desktop');
  const pending = (s = desktop) => s.approvalFrames.at(-1);
  let phone;
  try {
    await waitFor(() => desktop.states.length, 5000, label + '初始连接');
    const first = remote ? '审批命令' : '审批并行';
    const accepted = await send(first, '--permission-mode plan --permission-prompts none');
    if (!await waitFor(() => pending()?.length === (remote ? 1 : 2), 5000, label + '进入等待')) return;
    const { argv, pid, session_id: sessionId } = desktop.inits[0];
    check(label + '进程采用人工模式，额外参数不能覆盖审批设置',
      accepted.status === 200 && desktop.perms.at(-1) === 'manual'
      && argvHas(argv, '--permission-mode', 'manual') && argvHas(argv, '--permission-prompt-tool', 'stdio')
      && argv.filter(a => a === '--permission-mode').length === 1 && !argv.includes('none'), argv.join(' '));
    const [bash, edit] = pending();
    const allow = { chatId, approvalId: bash.id, decision: 'allow' };
    const responses = () => readMockLog().filter(r => r.pid === pid && r.event === 'approval-response');
    check(label + '显示原命令，等待期间保持忙碌且未自动决策',
      bash.toolName === 'Bash' && bash.input?.command === "echo '人工审批测试'"
      && desktop.states.at(-1) === 'running' && !desktop.results && !responses().length
      && (await send('忙时不应发送')).status === 409);
    if (remote) {
      const answer = await post(allow);
      await waitFor(() => desktop.results === 1 && desktop.states.at(-1) === 'idle', 5000, '远程审批完成');
      check('远程模式可人工批准本次操作', answer.ok && desktop.resultTexts[0] === '审批结果：已允许 Bash'
        && responses().length === 1 && pending()?.length === 0);
      return;
    }

    // mock 不写真实转录。补一条隔离的会话条目，验证切走后侧栏的审批标记。
    const dir = path.join(FAKE_CLAUDE_HOME, 'projects', 'approval');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, sessionId + '.jsonl'),
      JSON.stringify({ type: 'user', sessionId, cwd: dir, message: { content: first } }) + '\n');
    const metadata = async () => JSON.parse((await get('/api/sessions')).body).sessions.find(s => s.id === sessionId);
    check('侧栏标记待审批会话', (await metadata())?.pendingApproval === true);
    check('并行请求独立展示，编辑内容完整', !!bash.id && !!edit.id && bash.id !== edit.id
      && edit.toolName === 'Edit' && same(edit.input, { file_path: 'src/问候.ts', old_string: '你好', new_string: '你好，世界' }));
    check('未登录、无效选项、替换参数、错会话均不能决策',
      (await post(allow, 'approval', false)).status === 401
      && (await post({ ...allow, decision: 'always' })).status === 400
      && (await post({ ...allow, input: { command: '另一条命令' } })).status === 400
      && (await post({ ...allow, chatId: 'n:other' })).status === 409
      && !responses().length);

    const formalId = 's:' + sessionId;
    phone = openChatStream(formalId, base, 'phone');
    await waitFor(() => phone.states.length, 5000, '按正式编号重连');
    check('重连首帧恢复同一组待审批请求', phone.states[0] === 'running' && same(phone.approvalFrames[0], [bash, edit]));
    const deny = { chatId: formalId, approvalId: edit.id, decision: 'deny' };
    const pair = await Promise.all([post(deny), post({ ...deny, chatId })]);
    await waitFor(() => pending()?.length === 1 && pending(phone)?.length === 1, 5000, '多端同步审批结果');
    check('两端同时拒绝只受理一次，另一个请求继续等待',
      pair.filter(r => r.status === 200 && r.ok).length === 1 && pair.some(r => r.status === 409)
      && same(pending(), [bash]) && same(pending(phone), [bash]) && !desktop.results);
    phone.close();
    phone = openChatStream(formalId, base, 'phone');
    await waitFor(() => phone.states.length, 5000, '断线重连剩余审批');
    check('断线后只恢复未决项，已拒绝的请求不能改成允许',
      same(phone.approvalFrames[0], [bash]) && (await post({ ...deny, decision: 'allow' })).status === 409);
    const answer = await post(allow);
    const duplicate = await post(allow);
    await waitFor(() => desktop.results === 1 && phone.results === 1 && desktop.states.at(-1) === 'idle'
      && phone.states.at(-1) === 'idle', 5000, '并行审批完成');
    check('允许本次不可重复，完成后两端清空审批',
      answer.ok && duplicate.status === 409 && !pending().length && !pending(phone).length
      && desktop.resultTexts[0] === '审批结果：已允许 Bash、已拒绝 Edit' && same(phone.resultTexts, desktop.resultTexts));
    check('回合结束后侧栏取消待审批标记', !(await metadata()).pendingApproval);
    const audit = fs.readFileSync(AUDIT_LOG, 'utf8').trim().split('\n').map(JSON.parse).filter(r => r.event === 'approval');
    check('审计只记一次有效决策，不含命令和文件内容',
      same(audit.map(r => [r.tool, r.decision, r.sent]), [['Edit', 'deny', true], ['Bash', 'allow', true]])
      && !/人工审批测试|问候\.ts|你好/.test(JSON.stringify(audit)));
    const requests = readMockLog().filter(r => r.pid === pid && r.event === 'approval-request');
    const replies = responses().map(r => r.response);
    const denied = replies[0]?.response;
    const allowed = replies[1]?.response;
    check('CLI 收到匹配原请求编号的两次回复，允许原始输入且未写入长期规则',
      replies.length === 2 && replies[0].request_id === requests[1]?.id && replies[1].request_id === requests[0]?.id
      && denied?.behavior === 'deny' && !!denied.message && allowed?.behavior === 'allow'
      && same(allowed.updatedInput, bash.input) && !allowed.updatedPermissions?.length);

    const offset = desktop.approvalFrames.length;
    await send('审批取消');
    if (!await waitFor(() => pending()?.length === 1 && pending()[0].toolName === 'Edit', 5000, 'CLI 取消其中一项')) return;
    const beforeCancel = desktop.approvalFrames.slice(offset).find(frame => frame?.length === 2);
    check('CLI 撤销请求后立即失效，不影响另一项',
      beforeCancel && (await post({ ...allow, approvalId: beforeCancel[0].id })).status === 409
      && pending()[0].id === beforeCancel[1].id);
    const stopped = pending()[0].id;
    await post({ chatId }, 'stop');
    await waitFor(() => desktop.states.at(-1) === 'idle', 5000, '审批时停止');
    check('停止后清空未决项，迟到的允许失效',
      !pending().length && (await post({ ...allow, approvalId: stopped })).status === 409);

    await send('审批退出');
    if (!await waitFor(() => pending()?.length === 2, 5000, '进程退出前收到审批')) return;
    const [firstRequest, orphan] = pending();
    await post({ ...deny, approvalId: firstRequest.id });
    await waitFor(() => desktop.exits.length && !desktop.procAlives.at(-1), 5000, '模拟审批期间进程异常退出');
    check('进程退出清空审批并拒绝过期决策', !pending().length && (await post({ ...allow, approvalId: orphan.id })).status === 409);

    await send('审批编辑');
    if (!await waitFor(() => pending()?.length === 1, 5000, '退出后续聊的新审批')) return;
    const current = pending()[0].id;
    check('相同会话续聊时旧决策不能批准新进程的同一操作', current !== orphan.id
      && desktop.inits.at(-1).pid !== pid && (await post({ ...allow, approvalId: orphan.id })).status === 409);
    await post({ chatId }, 'close');
    await waitFor(() => !desktop.procAlives.at(-1), 5000, '审批时释放后台进程');
    check('释放后台进程撤回审批', !pending().length && (await post({ ...allow, approvalId: current })).status === 409);
  } finally {
    desktop.close();
    phone?.close();
  }
};
