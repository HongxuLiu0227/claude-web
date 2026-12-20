'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { providers } = require('../server/providers');
const { readClaudeOptions } = require('../server/claude-options');

function mockClaude(t, script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-test-claude-'));
  const original = providers.claude.bin;
  t.after(() => {
    providers.claude.bin = original;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  providers.claude.bin = path.join(dir, 'mock.cjs');
  fs.writeFileSync(providers.claude.bin, script);
}

test('Claude 模型探测只初始化隔离环境，不传凭据，不暴露账号或其他字段', async t => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, CLAUDE_WEB_PASSWORD: 'test-secret', ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_MODEL: 'custom' };
  mockClaude(t, `
    const assert = require('node:assert/strict');
    assert.ok(process.argv.includes('--bare') && process.argv.includes('--strict-mcp-config'));
    assert.equal(process.env.CLAUDE_WEB_PASSWORD, undefined);
    assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
    assert.equal(process.env.HOME, process.cwd());
    const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
    assert.equal(input.type, 'control_request');
    assert.deepEqual(input.request, { subtype: 'initialize' });
    console.log('startup notice');
    console.log(JSON.stringify({ type: 'control_response', response: {
      request_id: input.request_id, subtype: 'success', response: {
        account: { email: 'private' },
        models: [
          { value: 'default', supportedEffortLevels: ['medium'] },
          { value: process.env.ANTHROPIC_MODEL, displayName: 'Custom', description: 'private',
            supportedEffortLevels: ['low', 'high', 'unknown'] },
          { value: 'haiku', supportsEffort: false }
        ]
      }
    }}));
  `);
  assert.deepEqual(await readClaudeOptions(), {
    currentModel: 'custom', efforts: [{ id: 'low', label: 'low' }, { id: 'high', label: 'high' }],
    models: [
      { id: 'custom', label: 'Custom', efforts: [{ id: 'low', label: 'low' }, { id: 'high', label: 'high' }] },
      { id: 'haiku', label: 'haiku', efforts: [] },
    ],
  });
});

test('旧版 Claude 初始化失败可降级，取消时不返回回退列表', async t => {
  mockClaude(t, 'process.exit(1)');
  const result = await readClaudeOptions();
  assert.ok(result.models.some(m => m.id === 'sonnet'));
  assert.deepEqual(result.models.find(m => m.id === 'haiku').efforts, []);
  assert.deepEqual(result.efforts.map(e => e.id), ['low', 'medium', 'high', 'xhigh', 'max']);
  await assert.rejects(readClaudeOptions(AbortSignal.abort()), { name: 'AbortError' });
});
