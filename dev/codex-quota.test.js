'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCodexQuota, readCodexQuota } = require('../server/codex-quota');

test('Codex 旧版双窗口按实际时长标记，重置时间从 Unix 秒转换为毫秒', () => {
  assert.deepEqual(parseCodexQuota({
    accountId: 'private',
    rateLimits: {
      primary: { usedPercent: 23, windowDurationMins: 300, resetsAt: 1730947200 },
      secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: null },
      planType: 'private', credits: { hasCredits: true, balance: '5.50', unlimited: false },
    },
    rateLimitResetCredits: { credits: [{ id: 'private' }] },
  }), {
    windows: [
      { id: 'primary', label: '5 小时', remainingPercent: 77, resetAt: 1730947200000 },
      { id: 'secondary', label: '7 天', remainingPercent: 0 },
    ],
    credits: '5.50',
  });
});

test('Codex 多组额度以分组视图为准，默认组排在前面且不重复', () => {
  assert.deepEqual(parseCodexQuota({
    rateLimits: { limitId: 'codex', primary: { usedPercent: 20 } },
    rateLimitsByLimitId: {
      other: { limitName: 'Other', primary: { usedPercent: 35.5, windowDurationMins: 30 } },
      codex: { primary: { usedPercent: 0, windowDurationMins: 60 }, credits: { unlimited: true, balance: '0' } },
    },
  }), {
    windows: [
      { id: 'primary', label: '1 小时', remainingPercent: 100 },
      { id: 'other:primary', label: 'Other · 30 分钟', remainingPercent: 64.5 },
    ],
    unlimited: true,
  });
});

test('Codex 稀疏更新保留分组 ID，缺失的数据不当作剩余 100%', () => {
  assert.deepEqual(parseCodexQuota({ rateLimits: {
    limitId: 'other', primary: null, secondary: { usedPercent: 105, resetsAt: -1 },
  } }), { windows: [{ id: 'other:secondary', label: 'other · 次要额度', remainingPercent: 0 }] });
  assert.deepEqual(parseCodexQuota({ rateLimits: { credits: { balance: '0' } } }), { windows: [], credits: '0' });
  for (const value of [null, '0', -1, NaN, Infinity, undefined]) {
    assert.deepEqual(parseCodexQuota({ rateLimits: {
      primary: { usedPercent: value }, credits: { balance: 'private' },
    } }), { windows: [] });
  }
  assert.deepEqual(parseCodexQuota(null), { windows: [] });
});

test('取消的 Codex 额度查询不会启动 CLI', async () => {
  await assert.rejects(readCodexQuota(AbortSignal.abort()), { name: 'AbortError' });
});
