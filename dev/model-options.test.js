'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  readModelOptions, configOption, antigravityOptions, antigravityVariant, codexOptions,
} = require('../server/model-options');

const efforts = model => model.efforts.map(e => e.id);
const antigravityModelId = (...args) => antigravityVariant(...args)?.modelId;

test('ACP 按各型号的完整 ID 区分强度，当前型号优先使用分组的配置选项', () => {
  const session = {
    configOptions: [
      { id: 'model', currentValue: 'neon', options: [
        { value: 'neon', name: 'Neon' }, { value: 'carbon', name: 'Carbon' },
        { value: 'orchestrator-neon', name: 'Orchestrator (Neon)' },
      ] },
      { id: 'reasoning', category: 'thought_level', currentValue: 'high', options: [
        { name: 'Standard', options: [{ value: 'high', name: 'High' }] },
        { name: 'Extended', options: [{ value: 'xhigh', name: 'Extra' }] },
      ] },
    ],
    models: { currentModelId: 'neon-high', availableModels: [
      'neon-high', 'neon-xhigh', 'carbon-medium', 'carbon-low', 'orchestrator-neon',
    ].map(modelId => ({ modelId })) },
  };
  const { currentModel, models } = antigravityOptions(session);
  assert.equal(currentModel, 'neon');
  assert.deepEqual(models.map(efforts), [['high', 'xhigh'], ['low', 'medium'], []]);
  assert.equal(models[0].efforts[1].label, 'Extra');
  assert.equal(models[0].defaultEffort, 'high');
  assert.equal(models[1].defaultEffort, undefined);
  assert.equal(models[2].label, 'Orchestrator (Neon)');
  assert.equal(antigravityModelId(session, '', 'xhigh'), 'neon-xhigh');
  assert.equal(antigravityModelId(session, 'carbon', 'medium'), 'carbon-medium');
  assert.equal(antigravityModelId(session, 'carbon', 'xhigh'), undefined);
  assert.equal(antigravityModelId(session, 'orchestrator-neon', ''), 'orchestrator-neon');
});

test('旧版 ACP 只有 models，保留当前档位和完整模型 ID', () => {
  const session = { models: { currentModelId: 'gemini-pro-high', availableModels: [
    { modelId: 'gemini-pro-low', name: 'Gemini Pro (Low)' },
    { modelId: 'gemini-pro-high', name: 'Gemini Pro (High)' },
    { modelId: 'simple', name: 'Simple' },
  ] } };
  const { currentModel, models } = antigravityOptions(session);
  assert.equal(currentModel, 'gemini-pro');
  assert.equal(models[0].label, 'Gemini Pro');
  assert.deepEqual(models.map(efforts), [['low', 'high'], []]);
  assert.equal(models[0].defaultEffort, 'high');
  assert.equal(antigravityModelId(session, '', ''), 'gemini-pro-high');
  assert.equal(antigravityModelId(session, 'gemini-pro', ''), 'gemini-pro-high');
  assert.equal(antigravityModelId(session, 'gemini-pro-low', ''), 'gemini-pro-low');
  assert.equal(antigravityModelId(session, 'simple', 'low'), undefined);
});

test('ACP 保留自带强度后缀的独立模型和 CLI 新增的档位', () => {
  const configOptions = [
    { id: 'model', currentValue: 'pro-max', options: [{ value: 'pro-max' }, { value: 'lite' }] },
    { id: 'reasoning-effort', currentValue: 'dynamic', options: [{ value: 'dynamic' }] },
  ];
  const models = { currentModelId: 'pro-max', availableModels: [{ modelId: 'pro-max' }, { modelId: 'lite-dynamic' }] };
  assert.equal(configOption(configOptions, 'thought_level').id, 'reasoning-effort');
  assert.equal(configOption(configOptions, 'reasoning-effort').currentValue, 'dynamic');
  assert.equal(configOption([], 'model'), undefined);
  assert.equal(antigravityModelId({ configOptions, models }, 'pro', 'max'), undefined);
  assert.equal(antigravityModelId({ configOptions, models }, 'lite', 'dynamic'), 'lite-dynamic');
  const result = antigravityOptions({ configOptions });
  assert.equal(result.models[0].id, 'pro-max');
  assert.equal(result.models[0].defaultEffort, 'dynamic');
});

test('Codex 遍历 model/list 分页，跳过隐藏、重复和无效的条目', async () => {
  const pages = [
    { nextCursor: 'next', data: [
      { id: 'internal', model: 'a', displayName: 'A', isDefault: true, defaultReasoningEffort: 'high',
        supportedReasoningEfforts: ['high', 'ultra'].map(reasoningEffort => ({ reasoningEffort })) },
      { id: 'hidden', hidden: true },
    ] },
    { nextCursor: 'next', data: [{ id: 'a' }, {}, { id: 'b' }] },
  ];
  const { currentModel, models } = await codexOptions({
    async call(method, params) {
      assert.equal(method, 'model/list');
      assert.equal(params.includeHidden, false);
      assert.equal(params.cursor, pages.length === 2 ? undefined : 'next');
      assert.ok(pages.length > 0);
      return pages.shift();
    },
  });
  assert.equal(currentModel, 'a');
  assert.deepEqual(models.map(m => m.id), ['a', 'b']);
  assert.deepEqual(models.map(efforts), [['high', 'ultra'], []]);
  assert.equal(models[0].defaultEffort, 'high');
});

test('拒绝未知 CLI 或已中止的探测，均无需启动客户端', async () => {
  await assert.rejects(readModelOptions({ provider: 'invalid' }), /不支持/);
  await assert.rejects(readModelOptions({ provider: 'codex' }, AbortSignal.abort()), { name: 'AbortError' });
});
