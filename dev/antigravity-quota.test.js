'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { providers } = require('../server/providers');
const { readAntigravityQuota, parseAntigravityQuota } = require('../server/antigravity-quota');

function fixture(groups) {
  return {
    conversation_id: 'private', response: 'private', usage: { total_tokens: 0 },
    command: { name: 'usage', data: { groups, description: 'private' } },
  };
}

test('Antigravity 按模型组解析独立窗口，保留零额度、重置时刻与按次数报告的配额', () => {
  const data = fixture([
    { name: 'Gemini Models', buckets: [
      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.275, reset_time: '2026-11-03T11:00:00+08:00' },
      { id: 'gemini-5h', window: '5h', remaining_fraction: 0, reset_time: 'unknown' },
    ] },
    { name: 'Claude and GPT models', buckets: [
      { id: '3p-5h', window: '5h', remaining_fraction: 1 },
      { id: '3p-weekly', window: 'weekly', remaining_count: 0, total_count: 50 },
    ] },
    { name: 'Other', buckets: [{ id: 'new', window: 'daily', remaining_count: 8 }] },
  ]);
  assert.deepEqual(parseAntigravityQuota(data).windows, [
    { id: 'gemini-weekly', label: 'Gemini · 每周', remainingPercent: 27.5, resetAt: Date.UTC(2026, 10, 3, 3) },
    { id: 'gemini-5h', label: 'Gemini · 5 小时', remainingPercent: 0 },
    { id: '3p-5h', label: 'Claude / GPT · 5 小时', remainingPercent: 100 },
    { id: '3p-weekly', label: 'Claude / GPT · 每周', remainingCount: 0, totalCount: 50 },
    { id: 'new', label: 'Other · daily', remainingCount: 8 },
  ]);
});

test('无额度、异常值或仅有 token 数时不推断用户剩余额度', () => {
  const invalid = fixture([null, { buckets: [
    null, { id: 'a', remaining_fraction: -1 }, { id: 'b', remaining_fraction: 1.02 },
    { id: 'c', remaining_fraction: '0.8' }, { id: 'd', remaining_count: -2 }, { id: 'e', remaining_count: 0.5 },
    { id: 'f', remaining_fraction: null, remaining_count: null }, { id: 'private@example.com', remaining_fraction: 1 },
  ] }]);
  for (const data of [invalid, undefined, {}, fixture([]), fixture({}), { usage: { total_tokens: 10 } }]) {
    assert.deepEqual(parseAntigravityQuota(data), { windows: [] });
  }
});

test('agy 只执行 usage --json，不传网页凭据，不把 CLI 错误或账号原文带到前端', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-test-agy-usage-'));
  const original = providers.antigravity.bin;
  const env = process.env;
  t.after(() => {
    providers.antigravity.bin = original;
    process.env = env;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  providers.antigravity.bin = path.join(dir, 'mock.cjs');
  process.env = { ...env, CLAUDE_WEB_PASSWORD: 'private', CLAUDE_WEB_TOKEN: 'private' };
  const data = fixture([{ buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.6 }] }]);
  fs.writeFileSync(providers.antigravity.bin, `
    const assert = require('node:assert/strict');
    assert.deepEqual(process.argv.slice(2), ['usage', '--json']);
    assert.equal(process.env.CLAUDE_WEB_PASSWORD, undefined);
    assert.equal(process.env.CLAUDE_WEB_TOKEN, undefined);
    console.log(JSON.stringify(${JSON.stringify(data)}));
  `);
  assert.deepEqual(await readAntigravityQuota(), { windows: [
    { id: 'gemini-5h', label: 'Gemini · 5 小时', remainingPercent: 60 },
  ] });
  fs.writeFileSync(providers.antigravity.bin, "console.error('private'); process.exit(1)");
  await assert.rejects(readAntigravityQuota(), err => err.message.includes('Antigravity') && !err.message.includes('private'));
  await assert.rejects(readAntigravityQuota(AbortSignal.abort()), { name: 'AbortError' });
});
