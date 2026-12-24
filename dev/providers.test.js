'use strict';
/* 在没有 Claude、也没有 ~/.claude/projects 的主机上端到端测试两个 RPC 后端。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { serverUrl } = require('./cdp-fixture');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { codex } = require('../server/codex');
const { antigravity } = require('../server/antigravity');
const { createApprovals } = require('../server/approvals');
const { createTurn } = require('../server/agent-turn');

async function start(t, overrides = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-agents-'));
  const cwd = path.join(home, '测试 项目');
  fs.mkdirSync(cwd);
  const token = 'mock-token';
  const log = path.join(home, 'agent.jsonl');
  const mock = path.join(__dirname, 'mock-agent.js');
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, 'claude'),
    CLAUDE_EXE: path.join(home, 'missing'), CODEX_EXE: mock, AGY_EXE: mock,
    AGENT_LOG: log, MOCK_NATIVE_ID: 'same-id', CLAUDE_WEB_PASSWORD: 'mock-password', CLAUDE_WEB_TOKEN: token,
    ...overrides,
  };
  const server = spawn(process.execPath, [path.join(__dirname, '../server/index.js'),
    '--host', '127.0.0.1', '--port', '0', '--token', token, '--secure-remote', '--open', 'false'],
  { env, cwd, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(async () => {
    if (server.exitCode === null) {
      const done = once(server, 'exit');
      server.kill();
      await done;
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const base = await serverUrl(server);
  async function api(route, body, status = 200) {
    const response = await fetch(base + '/api/' + route, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  }
  async function stream(chatId) {
    const ws = new WebSocket(base.replace('http', 'ws') + '/api/events?chatId=' + chatId + '&token=' + token);
    t.after(() => ws.close());
    const frames = [];
    ws.onmessage = e => frames.push(JSON.parse(e.data));
    await once(ws, 'open');
    const wait = async predicate => {
      for (let i = 0; i < 320; i++) {
        const match = frames.find(predicate);
        if (match) return match;
        await delay(25);
      }
      assert.fail('未收到预期事件，最后几帧 ' + JSON.stringify(frames.slice(-4)));
    };
    return { frames, wait, close: () => ws.close() };
  }
  return { api, cwd, stream, log: () => fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) };
}

test('终端会话按项目导入，导入本身不会发送消息，重开不会覆盖已有记录', { timeout: 30000 }, async t => {
  const { api, cwd, stream, log } = await start(t);
  await api('cli/sessions', { provider: 'claude', cwd }, 400);
  for (const provider of ['codex', 'antigravity']) {
    const params = { provider, cwd };
    const page = await api('cli/sessions', params);
    assert.deepEqual(page.sessions.map(s => s.id), ['terminal']);
    await api('cli/sessions', { ...params, sessionId: 'foreign' }, 409);
    await api('cli/sessions', { ...params, sessionId: '../file' }, 400);
    const options = { ...params, sessionId: 'terminal' };
    const record = await api('cli/sessions', options);
    assert.equal(record.id, provider + ':terminal');
    const history = await api('session?id=' + record.id);
    assert.equal(history.items.length, 2);
    assert.ok(history.items[0].blocks[0].text.startsWith('来自终端'));
    assert.equal(history.items[1].blocks[0].text, '终端回复');
    assert.ok(!JSON.stringify(history).includes('/private/file'));
    const prompts = () => log().filter(l => l.provider === provider && ['turn/start', 'session/prompt'].includes(l.method));
    assert.equal(prompts().length, 0);
    const chatId = 's:' + record.id;
    const live = await stream(chatId);
    await api('chat', { ...params, chatId, sessionId: record.id, recordKey: record.recordKey, text: '继续' });
    await live.wait(m => m.d?.type === 'result');
    assert.equal(prompts().length, 1);
    assert.deepEqual(await api('cli/sessions', options), record);
    assert.equal((await api('session?id=' + record.id)).items.length, 4);
    await api('close', { chatId });
  }
});

test('真实目录与链接导入相同历史，连续用户回合独立，分段仍合并，拒绝目录变化', async t => {
  const { api, cwd, log } = await start(t, { MOCK_HISTORY: 'turns' });
  const alias = path.join(path.dirname(cwd), 'alias');
  fs.symlinkSync(cwd, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const other = path.join(cwd, 'other');
  fs.mkdirSync(other);
  for (const provider of ['codex', 'antigravity']) {
    const list = (dir, sessionId, status) => api('cli/sessions', { cwd: dir, provider, sessionId }, status);
    assert.deepEqual((await list(alias)).sessions, (await list(cwd)).sessions);
    await list(alias, 'moved', 409);
    const ref = await list(alias, 'terminal');
    assert.deepEqual(await list(cwd, 'terminal'), ref);
    await list(other, 'terminal', 409);
    const { items } = await api('session?id=' + ref.id);
    assert.deepEqual(items.map(m => m.blocks[0].text), [provider === 'codex' ? 'A\n1' : 'A1', 'B', '回复']);
    if (provider === 'codex') {
      assert.deepEqual(items.slice(0, 2).map(m => m.ts), ['2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z']);
    }
    const { markdown } = await api('session/export', ref);
    assert.equal(markdown.match(/^## 你$/gm)?.length, 2);
    assert.equal(log().filter(row => row.params?.cwd === alias).length, 0);
  }
});

test('两个 CLI 共享网页协议，原生 ID 相同时也各自管理历史和权限', { timeout: 45000 }, async t => {
  const { api, cwd, stream, log } = await start(t);
  const boot = await api('bootstrap');
  assert.equal(boot.claudeVersion, null);
  assert.deepEqual(boot.providers.filter(p => p.version).map(p => p.id), ['codex', 'antigravity']);
  assert.ok(boot.providers.every(p => !p.permissionModes.includes('bypassPermissions')));
  const invalid = { chatId: 'n:invalid', text: 'hello', cwd };
  for (const provider of ['other', 'constructor', '__proto__', null]) {
    await api('chat', { ...invalid, provider }, 400);
  }
  await api('chat', { ...invalid, provider: 'codex', permissionMode: 'default' }, 400);
  await api('chat', { ...invalid, provider: 'codex', sessionId: 'codex:../file' }, 409);

  const records = [];
  for (const provider of ['codex', 'antigravity']) {
    const acp = provider === 'antigravity';
    const chatId = 'n:' + provider;
    const id = provider + ':same-id';
    const live = await stream(chatId);
    const text = '协议测试 ' + provider + ' 🌱';
    const request = { chatId, provider, text, cwd, model: 'test-model', images: [{ mediaType: 'image/png', data: 'YWJj' }],
      permissionMode: 'bypassPermissions', extraArgs: '--invalid-override', deliveryEpoch: boot.deliveryEpoch, requestId: 'first' };
    await api('chat', request);
    await api('chat', request);
    await live.wait(m => m.d?.type === 'result');
    assert.equal(live.frames.find(m => m.d?.subtype === 'init').d.session_id, id);
    assert.ok(live.frames.some(m => m.permissionMode === 'manual'));
    assert.equal(live.frames.map(m => m.d?.event?.delta?.text).filter(Boolean).join(''), '收到：' + text);
    const calls = log().filter(l => l.provider === provider);
    assert.deepEqual(calls[0].args, [acp ? 'acp' : 'app-server']);
    assert.equal(calls[0].cwd, cwd);
    const start = calls.find(l => l.method === (acp ? 'session/new' : 'thread/start')).params;
    assert.equal(start.cwd, cwd);
    if (acp) assert.equal(calls.find(l => l.method === 'session/set_model').params.modelId, 'test-model');
    else {
      assert.equal(start.model, 'test-model');
      assert.equal(start.sandbox, 'read-only');
      assert.equal(start.approvalPolicy, 'on-request');
      assert.equal(start.approvalsReviewer, 'user');
    }
    const prompts = calls.filter(l => l.method === (acp ? 'session/prompt' : 'turn/start'));
    assert.equal(prompts.length, 1);
    const input = acp ? prompts[0].params.prompt : prompts[0].params.input;
    assert.deepEqual(input[0], acp ? { type: 'image', mimeType: 'image/png', data: 'YWJj' }
      : { type: 'image', url: 'data:image/png;base64,YWJj' });
    assert.equal(input[1].text, text);
    const detail = await api('session?id=' + id);
    const ref = { id, recordKey: detail.recordKey };
    records.push(ref);
    assert.equal(detail.provider, provider);
    assert.equal(detail.contextTokens, 64);
    assert.equal(detail.contextWindow, 8192);
    assert.equal(detail.items.length, 2);
    assert.equal(detail.items[0].blocks[0].data, 'YWJj');
    const [thought, tool, reply] = detail.items[1].blocks;
    assert.equal(thought.text, '测试摘要');
    assert.equal(tool.result, '测试输出');
    assert.equal(reply.text, '收到：' + text);
    const other = acp ? 'codex' : 'antigravity';
    await api('chat', { chatId, cwd, provider: other, text }, 409);
    await api('chat', { chatId, cwd, provider, text, recordKey: 'changed' }, 409);
    await api('close', { chatId });
    live.close();

    const history = { chatId: 's:' + id, provider, cwd, sessionId: id, recordKey: ref.recordKey };
    const resumed = await stream(history.chatId);
    await api('chat', { ...history, text: '等待审批', cwd: path.dirname(cwd) }, 409);
    await api('chat', { ...history, text: '等待审批' });
    const approval = (await resumed.wait(m => m.approvals?.length)).approvals[0];
    assert.equal(approval.input.command, 'echo 测试');
    await api('chat', { ...history, text: '不能并发' }, 409);
    const decision = { chatId: history.chatId, approvalId: approval.id, decision: 'allow' };
    await api('approval', decision);
    await api('approval', decision, 409);
    await resumed.wait(m => m.d?.type === 'result');
    const resume = log().find(l => l.method === (acp ? 'session/resume' : 'thread/resume'));
    assert.equal(acp ? resume.params.sessionId : resume.params.threadId, 'same-id');
    const second = await api('session?id=' + id);
    assert.equal(second.items.length, 4);
    assert.equal(second.items.at(-1).blocks.at(-1).text, '收到：' + (acp ? 'yes' : 'accept'));

    resumed.frames.length = 0;
    await api('chat', { ...history, text: '等待停止' });
    const pending = (await resumed.wait(m => m.approvals?.length)).approvals[0];
    const user = resumed.frames.findIndex(m => m.k === 'user-message');
    const assistant = resumed.frames.findIndex(m => m.d?.event?.type === 'message_start');
    assert.ok(user >= 0 && user < assistant, '其他页面在复用进程时也先收到用户消息');
    assert.ok(!JSON.stringify(resumed.frames).includes('上一轮的迟到消息'));
    await api('stop', { chatId: history.chatId });
    await resumed.wait(m => m.d?.type === 'result');
    await api('approval', { ...decision, approvalId: pending.id }, 409);
    assert.ok(log().some(l => l.method === (acp ? 'session/cancel' : 'turn/interrupt')));
    assert.ok(log().some(l => acp ? l.result?.outcome?.outcome === 'cancelled' : l.result?.decision === 'decline'));

    resumed.frames.length = 0;
    await api('chat', { ...history, text: '换权限', permissionMode: 'plan' });
    await resumed.wait(m => m.d?.type === 'result');
    const mode = log().filter(l => l.method === (acp ? 'session/set_mode' : 'thread/resume')).at(-1).params;
    assert.equal(acp ? mode.modeId : mode.approvalPolicy, acp ? 'plan' : 'never');
    await api('chat', { ...history, text: '模拟失败', permissionMode: 'plan' });
    await resumed.wait(m => m.k === 'error' && m.text.includes('模拟 CLI 失败'));
    await api('close', { chatId: history.chatId });
    const failure = (await api('session?id=' + id)).items.at(-1);
    assert.ok(failure.isError && failure.text.endsWith('模拟 CLI 失败'));
    resumed.close();
    await api('session/flags', { ...ref, favorite: true });
    await api('session/rename', { ...ref, title: provider });
    const md = await api('session/export', ref);
    assert.ok(md.markdown.includes(acp ? '## Antigravity' : '## Codex'));
  }
  const sessions = (await api('sessions')).sessions;
  assert.equal(sessions.length, 2);
  assert.ok(sessions.every(s => s.favorite && s.title === s.provider));
  const hits = (await api('sessions/search', { query: '协议测试', favoritesOnly: true })).hits;
  assert.equal(hits.length, 4);
  assert.equal(new Set(hits.map(h => h.provider)).size, 2);
  await api('session/delete', records[0]);
  await api('session?id=' + records[0].id, undefined, 404);
  assert.equal((await api('sessions')).sessions[0].id, records[1].id);
  await api('session/delete', records[1]);
});

test('Antigravity 拒绝不支持的图片，回执、旁观页面、历史及 Markdown 都不会误报投递', async t => {
  const { api, cwd, stream, log } = await start(t, { MOCK_NO_IMAGES: '1' });
  const { deliveryEpoch } = await api('bootstrap');
  const chatId = 'n:images';
  const chat = { chatId, provider: 'antigravity', cwd };
  const live = await stream(chatId);
  const prompts = () => log().filter(row => row.method === 'session/prompt').length;
  const images = [{ mediaType: 'image/png', data: 'YWJj' }];
  async function rejected(requestId, model) {
    const receipt = { requestId, deliveryEpoch, chatId };
    live.frames.length = 0;
    const before = prompts();
    const result = await api('chat', { ...chat, ...receipt, images, text: '未投递', model }, 409);
    assert.match(result.error, /不支持图片/);
    assert.equal((await api('delivery', receipt)).status, 'rejected');
    await live.wait(m => m.k === 'exit');
    assert.equal(prompts(), before);
    assert.ok(!live.frames.some(m => m.k === 'user-message'));
  }
  await api('chat', { ...chat, text: '已投递' });
  await live.wait(m => m.d?.type === 'result');
  const { id, recordKey } = (await api('sessions')).sessions[0];
  const history = () => api('session?id=' + id);
  const original = await history();
  await rejected('reuse');
  await rejected('initial');
  await api('chat', { ...chat, text: '再次发送' });
  await live.wait(m => m.d?.type === 'result');
  await rejected('restart', 'mock-pro');
  const items = (await history()).items;
  assert.deepEqual(items.slice(0, 2), original.items);
  assert.equal(items.length, 4);
  assert.ok(!JSON.stringify(items).includes('未投递'));
  const md = await api('session/export', { id, recordKey });
  assert.equal(md.imageCount, 0);
  assert.ok(!md.markdown.includes('未投递'));
});

test('中断超时等待真实退出，期间拒绝并发，退出后恢复原 Codex 会话', { timeout: 30000 }, async t => {
  const { api, cwd, stream, log } = await start(t);
  const chatId = 'n:force-stop';
  const live = await stream(chatId);
  const post = (text, code) => api('chat', { chatId, provider: 'codex', cwd, text }, code);
  for (const text of ['忽略中断', '忽略中断和SIGTERM']) {
    live.frames.length = 0;
    await post(text);
    await live.wait(m => m.d?.type === 'assistant');
    const starts = () => log().filter(r => r.method === 'thread/start' || r.method === 'thread/resume');
    const before = starts();
    const pid = before.at(-1).pid;
    await api('stop', { chatId });
    await delay(text.endsWith('SIGTERM') && process.platform !== 'win32' ? 3100 : 400);
    await post('不能并发', 409);
    assert.equal(starts().length, before.length);
    const done = await live.wait(m => m.k === 'notice' && m.text.includes('已强制结束'));
    const exit = live.frames.find(m => m.k === 'exit');
    assert.ok(exit && live.frames.indexOf(exit) < live.frames.indexOf(done));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    if (text.endsWith('SIGTERM') && process.platform !== 'win32') assert.equal(exit.signal, 'SIGKILL');
    await post('继续');
    await live.wait(m => m.d?.type === 'result');
    assert.equal(starts().at(-1).params.threadId, 'same-id');
  }
  await api('close', { chatId });
});

test('查询额度只读、并发复用、按 CLI 区分，不传递账号原文', async t => {
  const { api, log } = await start(t);
  assert.equal((await api('bootstrap')).quota, true);
  for (const provider of ['__proto__', 'claude', null]) await api('cli/quota', { provider }, 400);
  await api('cli/quota', { provider: 'codex', refresh: 'true' }, 400);
  const read = () => api('cli/quota', { provider: 'codex' });
  const [a, b, agy] = await Promise.all([read(), read(), api('cli/quota', { provider: 'antigravity' })]);
  assert.deepEqual(a, b);
  assert.deepEqual(await read(), a);
  assert.deepEqual(a.windows.map(w => w.remainingPercent), [87, 65]);
  assert.equal(a.credits, '19.5');
  assert.ok(!JSON.stringify(a).includes('private-account-info'));
  assert.equal(agy.provider, 'antigravity');
  assert.deepEqual(agy.windows.map(w => w.remainingPercent), [62, 40, 0, undefined]);
  assert.equal(agy.windows[3].remainingCount, 8);
  assert.equal(log().filter(l => l.method === 'account/rateLimits/read').length, 1);
  assert.ok(!log().some(l => ['turn/start', 'thread/start', 'session/prompt'].includes(l.method)));
  assert.deepEqual((await api('sessions')).sessions, []);
});

test('查询模型不投递消息，切换强度后继续原会话并记录实际档位', { timeout: 30000 }, async t => {
  const { api, cwd, stream, log } = await start(t);
  assert.equal((await api('bootstrap')).modelOptions, true);
  await api('cli/models', { provider: 'constructor' }, 400);
  for (const provider of ['antigravity', 'codex']) {
    const acp = provider === 'antigravity';
    const model = acp ? 'mock-pro' : 'mock-codex';
    const query = { provider, model };
    const [list] = await Promise.all([api('cli/models', query), api('cli/models', query)]);
    assert.deepEqual(list.efforts.map(o => o.id), ['low', 'high']);
    if (acp) assert.deepEqual(list.models.find(m => m.id === 'mock-basic').efforts, []);
    const calls = method => log().filter(l => l.provider === provider && l.method === method);
    const prompts = () => calls(acp ? 'session/prompt' : 'turn/start');
    assert.equal(calls('initialize').length, 1);
    assert.equal(prompts().length, 0);
    assert.equal((await api('sessions')).sessions.length, acp ? 0 : 1);
    const chatId = 'n:select-' + provider;
    const request = { ...query, cwd, chatId, text: '切换档位' };
    await api('chat', { ...request, effort: ['low'] }, 400);
    await api('chat', { ...request, model: '--help' }, 400);
    const live = await stream(chatId);
    const id = provider + ':same-id';
    for (const effort of ['high', 'low', '']) {
      live.frames.length = 0;
      await api('chat', { ...request, effort });
      await live.wait(m => m.d?.type === 'result');
      const init = live.frames.find(m => m.d?.subtype === 'init').d;
      assert.equal(init.session_id, id);
      assert.equal(init.model, model);
      const active = effort || (acp ? 'low' : '');
      assert.equal(init.effort, active);
      assert.ok(live.frames.some(m => m.k === 'state' && m.model === model && m.effort === active));
      assert.equal((await api('session?id=' + id)).effort, active);
    }
    assert.equal(calls(acp ? 'session/resume' : 'thread/resume').length, 2);
    assert.equal(prompts().length, 3);
    if (acp) {
      const settings = calls('session/set_config_option').map(l => [l.params.configId, l.params.value]);
      assert.deepEqual(settings.slice(0, 2), [['model', model], ['thought_level', 'high']]);
      await api('chat', { ...request, model: 'mock-basic', effort: 'high' });
      await live.wait(m => m.k === 'error' && m.text.includes('思考强度'));
      assert.equal(prompts().length, 3);
    } else assert.deepEqual(prompts().map(l => l.params.effort), ['high', 'low', undefined]);
    await api('close', { chatId });
  }
});

test('Codex 只允许审批当前轮已展示的单个操作，不授予目录或会话权限', async () => {
  const changes = [{ path: 'note.md', diff: '+hello' }];
  const approvals = createApprovals({ canPrompt: () => true, changed() {} });
  const turn = createTurn('test', () => {});
  const rpc = { initialize() {}, call: () => ({ thread: { id: 't' } }) };
  const client = codex({ approvals, turn, rpc });
  await client.open({ cwd: process.cwd(), permissionMode: 'manual' });
  const p = { threadId: 't', turnId: 'now', itemId: 'edit' };
  client.notify('turn/started', { threadId: 't', turn: { id: 'now' } });
  client.notify('item/started', { ...p, item: { type: 'fileChange', id: 'edit', changes } });
  const answers = [];
  const ask = (kind, extra) => client.request('item/' + kind + '/requestApproval',
    { ...p, ...extra }, 1, result => { answers.push(result); return true; });
  ask('fileChange', { grantRoot: process.cwd() });
  ask('fileChange', { turnId: 'old' });
  ask('fileChange', { itemId: 'no-preview' });
  ask('commandExecution', { command: 'example', kind: 'writeStdin' });
  assert.deepEqual(answers, Array(4).fill({ decision: 'decline' }));
  ask('permissions', {});
  assert.deepEqual(answers.at(-1), { permissions: {}, scope: 'turn' });
  assert.equal(approvals.size, 0);
  ask('fileChange', {});
  const [edit] = approvals.snapshot();
  assert.deepEqual(edit.input.changes, changes);
  approvals.decide(edit.id, 'allow');
  assert.deepEqual(answers.at(-1), { decision: 'accept' });
  ask('commandExecution', { networkApprovalContext: { host: 'example.org' } });
  const [network] = approvals.snapshot();
  assert.equal(network.input.network.host, 'example.org');
  client.notify('serverRequest/resolved', { threadId: 't', requestId: 1 });
  assert.equal(approvals.decide(network.id, 'allow'), null);
});

test('Antigravity 兼容 session/load 回放和模型选项，不接受永久授权或无预览请求', async () => {
  const calls = [];
  const rpc = {
    initialize: () => ({ agentCapabilities: { loadSession: true } }),
    call(method, params) {
      calls.push({ method, params });
      return { modes: { currentModeId: 'default' }, configOptions: [
        { category: 'model', id: 'm', currentValue: params.value || 'auto', options: [{ value: 'test' }] },
      ] };
    },
  };
  const approvals = createApprovals({ canPrompt: () => true, changed() {} });
  const ctx = { rpc, approvals, turn: null };
  const client = antigravity(ctx);
  const session = await client.open({ cwd: process.cwd(), permissionMode: 'manual', model: 'test' }, 'saved');
  assert.equal(session.id, 'saved');
  assert.deepEqual(calls.map(c => c.method), ['session/load', 'session/set_config_option']);
  assert.deepEqual(calls[1].params, { sessionId: 'saved', configId: 'm', value: 'test' });
  ctx.turn = createTurn('test', () => {});
  const answers = [];
  const ask = (title, kind) => client.request('session/request_permission', {
    sessionId: 'saved', toolCall: { toolCallId: 'tool', title }, options: [{ kind, optionId: 'ok' }],
  }, 1, value => answers.push(value.outcome.outcome));
  ask('编辑', 'allow_always');
  ask('', 'allow_once');
  assert.deepEqual(answers, ['cancelled', 'cancelled']);
  assert.equal(approvals.size, 0);
  await assert.rejects(client.prompt({ text: '', images: [{}] }), /不支持图片/);
});

test('Antigravity 拒绝只有标题、位置或不完整参数的审批，完整操作仍可单次决定', async () => {
  const notices = [], answers = [];
  const approvals = createApprovals({ canPrompt: () => true, changed() {} });
  const rpc = { initialize: () => ({}), call: () => ({ sessionId: 'sid' }) };
  const ctx = { rpc, approvals, notice: text => notices.push(text), turn: createTurn('model', () => {}) };
  const client = antigravity(ctx);
  await client.open({ cwd: process.cwd() });
  const ask = toolCall => client.request('session/request_permission', {
    sessionId: 'sid', toolCall: { toolCallId: 'op', ...toolCall },
    options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }],
  }, 1, v => { answers.push(v.outcome.optionId || v.outcome.outcome); return true; });
  ask({ kind: 'execute', title: '执行' });
  ask({ kind: 'execute', rawInput: {}, locations: [{ path: '/tmp' }] });
  ask({ kind: 'execute', rawInput: { command: '  ', cwd: '/tmp' } });
  ask({ kind: 'edit', rawInput: { file_path: 'test' } });
  ask({ kind: 'edit', content: [{ type: 'diff', newText: 'new' }] });
  client.notify('session/update', { sessionId: 'sid', update: {
    sessionUpdate: 'tool_call', toolCallId: 'op', title: '执行',
  } });
  ask({});
  assert.deepEqual(answers, Array(6).fill('cancelled'));
  assert.equal(notices.length, 6);
  assert.equal(approvals.size, 0);
  ask({ kind: 'execute', rawInput: { command: 'echo preview' } });
  const [command] = approvals.snapshot();
  assert.equal(command.input.command, 'echo preview');
  approvals.decide(command.id, 'allow');
  assert.equal(approvals.decide(command.id, 'allow'), null);
  ask({ kind: 'edit', content: [{ type: 'diff', path: 'test', oldText: 'a', newText: 'b' }] });
  const [edit] = approvals.snapshot();
  assert.equal(edit.input.content[0].newText, 'b');
  approvals.decide(edit.id, 'deny');
  assert.deepEqual(answers.slice(-2), ['yes', 'no']);
});
