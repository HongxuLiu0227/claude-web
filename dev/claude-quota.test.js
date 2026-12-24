'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { providers } = require('../server/providers');
const { parseClaudeQuota, readClaudeQuota } = require('../server/claude-quota');

function mockClaude(t, script) {
  const original = providers.claude.bin;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-test-claude-quota-'));
  t.after(() => {
    providers.claude.bin = original;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  providers.claude.bin = path.join(dir, 'cli.cjs');
  fs.writeFileSync(providers.claude.bin, `
    const assert = require('node:assert/strict');
    const request = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
    assert.equal(request.type, 'control_request');
    assert.deepEqual(request.request, { subtype: 'get_usage', skip_behaviors: true });
    assert.ok(['--no-session-persistence','--safe-mode','--strict-mcp-config'].every(f => process.argv.includes(f)));
    assert.equal(process.env.CLAUDE_WEB_PASSWORD, undefined);
    assert.equal(process.env.CLAUDE_WEB_TOKEN, undefined);
    const reply = (response, id = request.request_id) => console.log(JSON.stringify({
      type: 'control_response', response: { request_id: id, subtype: 'success', response }
    }));
    ${script}
  `);
}

test('Claude get_usage 只读控制响应，百分比区分 1% 和 100%，不泄露会话和账号数据', async t => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, CLAUDE_WEB_PASSWORD: 'secret', CLAUDE_WEB_TOKEN: 'token' };
  mockClaude(t, `
    console.log('notice');
    reply({rate_limits_available:false}, 'other');
    reply({ session:{total_cost_usd:100}, behaviors:{private:'secret'}, account:'hidden',
      rate_limits_available:true, rate_limits:{
        five_hour:{utilization:1,resets_at:'2030-01-01T00:00:00Z'},
        seven_day:{utilization:100,resets_at:'invalid'},
        seven_day_opus:{utilization:null},
        seven_day_sonnet:{utilization:0},
        seven_day_oauth_apps:{utilization:-5},
        model_scoped:[{display_name:'Fable',utilization:45.5}],
        extra_usage:{is_enabled:false,utilization:12}
      }
    });
  `);
  assert.deepEqual(await readClaudeQuota(), { windows: [
    { id: 'five_hour', label: '5 小时', remainingPercent: 99, resetAt: Date.UTC(2030, 0, 1) },
    { id: 'seven_day', label: '7 天', remainingPercent: 0 },
    { id: 'seven_day_sonnet', label: 'Sonnet · 7 天', modelScope: 'sonnet', period: 'weekly', remainingPercent: 100 },
    { id: 'model:Fable', label: 'Fable · 7 天', modelScope: 'fable', period: 'weekly', remainingPercent: 54.5 },
  ] });
});

test('Claude 账号不提供订阅额度时返回提示，不根据本地费用推算', async t => {
  mockClaude(t, 'reply({rate_limits_available:false,rate_limits:null,session:{total_cost_usd:5}});');
  const data = await readClaudeQuota();
  assert.deepEqual(data.windows, []);
  assert.match(data.message, /未提供/);
});

test('Claude 查询不会透传错误内容，且支持取消', async t => {
  mockClaude(t, 'console.error("secret");process.exit(1);');
  await assert.rejects(readClaudeQuota(), err => /Claude/.test(err.message) && !err.message.includes('secret'));
  await assert.rejects(readClaudeQuota(AbortSignal.abort()), { name: 'AbortError' });
});

test('Claude rate_limit_event 以小数和 Unix 秒返回，不把 allowed 当成剩余 100%', () => {
  const event = data => parseClaudeQuota({ type: 'rate_limit_event', rate_limit_info: data });
  assert.deepEqual(event({ rateLimitType: 'five_hour', status: 'allowed_warning', utilization: 0.93, resetsAt: 1700000000 }),
    { windows: [{ id: 'five_hour', label: '5 小时', remainingPercent: 7, resetAt: 1700000000000, status: 'allowed_warning' }] });
  assert.deepEqual(event({ status: 'allowed', utilization: null }),
    { windows: [{ id: 'claude', label: 'Claude', status: 'allowed' }] });
  assert.equal(event({ status: 'rejected', utilization: 1 }).windows[0].remainingPercent, 0);
  assert.equal(event({ status: 'allowed', utilization: 62 }).windows[0].remainingPercent, undefined);
  assert.equal(event({ status: 'invalid' }), null);
  assert.equal(parseClaudeQuota({ type: 'user' }), null);
});

test('Claude /usage 助手消息可包含按模型区分的额度', () => {
  assert.deepEqual(parseClaudeQuota({ type: 'assistant', usage_report: { rate_limits: { limits: [
    { kind: 'session', percent: 60 },
    { kind: 'weekly_scoped', group: 'weekly', scope: { model: { display_name: 'Opus' } }, percent: 28 },
  ] } } }), { windows: [
    { id: 'five_hour', label: '5 小时', remainingPercent: 40 },
    { id: 'weekly_scoped:Opus', label: 'Opus · 7 天', modelScope: 'opus', period: 'weekly', remainingPercent: 72 },
  ] });
});

test('Claude 读取不到订阅时只采用未过期的事件，缺失的百分比不会抹掉同周期已知值', async t => {
  mockClaude(t, 'reply({ rate_limits_available: false });');
  const { observeClaudeQuota, readQuota } = require('../server/quota');
  const report = info => observeClaudeQuota({ type: 'rate_limit_event', rate_limit_info: info });
  const resetsAt = Math.floor(Date.now() / 1000) + 120;
  report({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.3, resetsAt });
  report({ status: 'allowed', rateLimitType: 'five_hour', resetsAt });
  report({ status: 'allowed', rateLimitType: 'seven_day', utilization: 0.6, resetsAt: 1 });
  const data = await readQuota('claude');
  assert.equal(data.source, 'event');
  assert.deepEqual(data.windows.map(w => w.remainingPercent), [70]);
  report({ status: 'rejected', rateLimitType: 'five_hour', resetsAt });
  assert.equal((await readQuota('claude')).windows[0].status, 'rejected');
});
