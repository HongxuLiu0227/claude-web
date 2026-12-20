'use strict';
/* 仅向 CLI 查询可用模型。探测进程不进入用户的项目、不投递提示词，也不申请工具权限。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { buildEnv, command } = require('./providers');
const { createRpc } = require('./rpc');

const list = value => Array.isArray(value) ? value : [];
const present = value => typeof value === 'string' && value.trim().length > 0;
const option = (id, name) => ({ id, label: present(name) ? name : id });

function configOption(options, category) {
  const normalize = key => String(key).toLowerCase().replace(/[_-]/g, '');
  const aliases = category === 'thought_level'
    ? ['thoughtlevel', 'thinkinglevel', 'reasoningeffort', 'effort'] : [normalize(category)];
  const match = key => aliases.includes(normalize(key));
  const entry = list(options).find(o => present(o?.id) && (match(o.category) || match(o.id)));
  if (!entry) return;
  // ACP 的 select 可以是平铺选项，也可以按组提供。
  const flat = list(entry.options).flatMap(o => o?.options || o).filter(o => present(o?.value));
  return { ...entry, options: flat };
}

// 较早的 ACP 只有带强度后缀的 modelId。严格限制可拆分的后缀，保留 Orchestrator 等独立型号。
const knownLevels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
function antigravityCatalog(session) {
  const model = configOption(session.configOptions, 'model');
  const level = configOption(session.configOptions, 'thought_level');
  const ids = new Set(model?.options.map(o => o.value));
  const names = new Map(level?.options.map(o => [o.value, o.name]));
  const levels = [...new Set([...knownLevels, ...names.keys()])];
  const all = list(session.models?.availableModels).filter(o => present(o?.modelId)).map(({ modelId, name }) => {
    const split = modelId.lastIndexOf('-');
    const effort = modelId.slice(split + 1);
    const id = modelId.slice(0, split);
    if (split > 0 && levels.includes(effort) && !ids.has(modelId) && (!ids.size || ids.has(id))) {
      const label = present(name) ? name.replace(/\s*\([^()]+\)\s*$/, '') : id;
      return { id, label, effort, modelId };
    }
    return { ...option(modelId, name), modelId };
  });
  return { model, level, names, levels, all };
}

function antigravityVariant(session, model, effort) {
  const { all, model: configured } = antigravityCatalog(session);
  const current = session.models?.currentModelId;
  const target = model || configured?.currentValue || current;
  const exact = all.find(v => v.modelId === target);
  if (exact && !effort) return exact;
  const candidates = all.filter(v => v.id === (exact?.id || target));
  if (effort) return candidates.find(v => v.effort === effort);
  return candidates.find(v => v.modelId === current) || candidates[0];
}

function antigravityOptions(session) {
  const { model, level, names, levels, all } = antigravityCatalog(session);
  const active = all.find(v => v.modelId === session.models?.currentModelId);
  const currentModel = model?.currentValue || active?.id || session.models?.currentModelId;
  const defaultEffort = level?.currentValue || active?.effort;
  const entries = model?.options.length ? model.options.map(o => option(o.value, o.name)) : all;
  const byId = new Map();
  for (const { id, label } of entries) {
    if (byId.has(id)) continue;
    // thought_level 只描述当前模型，其余模型的可用档位以完整 ID 为准。
    const supported = id === currentModel && level
      ? [...names.keys()] : levels.filter(e => all.some(v => v.id === id && v.effort === e));
    const efforts = supported.map(e => option(e, names.get(e)));
    const entry = { id, label, efforts };
    if (id === currentModel && efforts.some(e => e.id === defaultEffort)) entry.defaultEffort = defaultEffort;
    byId.set(id, entry);
  }
  return { models: [...byId.values()], currentModel };
}

async function codexOptions(rpc) {
  const byId = new Map();
  const seen = new Set();
  let currentModel;
  let cursor;
  do {
    const page = await rpc.call('model/list', { limit: 100, includeHidden: false, ...(cursor && { cursor }) });
    for (const m of list(page?.data)) {
      const id = m?.model || m?.id;
      if (!present(id) || m.hidden || byId.has(id)) continue;
      const efforts = list(m.supportedReasoningEfforts).map(e => e?.reasoningEffort).filter(present).map(e => option(e));
      const entry = { ...option(id, m.displayName), efforts };
      if (efforts.some(e => e.id === m.defaultReasoningEffort)) entry.defaultEffort = m.defaultReasoningEffort;
      byId.set(id, entry);
      if (m.isDefault) currentModel = id;
    }
    cursor = page?.nextCursor;
    if (seen.has(cursor)) break;
    seen.add(cursor);
  } while (present(cursor));
  return { models: [...byId.values()], currentModel };
}

async function readModelOptions({ provider, model }, signal = AbortSignal.timeout(20000)) {
  if (!['antigravity', 'codex'].includes(provider)) throw new Error('不支持此 CLI');
  signal.throwIfAborted();
  const acp = provider === 'antigravity';
  const { cmd, args } = command(provider, [acp ? 'acp' : 'app-server']);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-models-'));
  const proc = spawn(cmd, args, { cwd, env: buildEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const rpc = createRpc(acp, frame => {
    if (!proc.stdin.writable) return false;
    proc.stdin.write(JSON.stringify(frame) + '\n');
    return true;
  });
  const reader = createInterface({ input: proc.stdout });
  const handler = { notify() {}, request: () => false };
  reader.on('line', line => {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    rpc.receive(frame, handler);
  });
  proc.once('error', rpc.close);
  proc.stdin.on('error', rpc.close);
  proc.once('close', () => {
    rpc.close();
    fs.rmdir(cwd, () => {}); // 只移除本次创建的空目录。
  });
  signal.addEventListener('abort', rpc.close, { once: true });
  try {
    const init = await rpc.initialize();
    let result;
    if (acp) {
      const session = await rpc.call('session/new', { cwd, mcpServers: [] });
      result = antigravityOptions(session);
      if (init?.agentCapabilities?.sessionCapabilities?.close && session.sessionId) {
        await rpc.call('session/close', { sessionId: session.sessionId }, 2000).catch(() => {});
      }
    } else result = await codexOptions(rpc);
    signal.throwIfAborted();
    if (!result.models.length) throw new Error('CLI 未返回可选模型，请检查登录状态和版本');
    const selected = result.models.find(m => m.id === (model || result.currentModel));
    return { ...result, efforts: selected?.efforts || [], defaultEffort: selected?.defaultEffort };
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener('abort', rpc.close);
    rpc.close();
    reader.close();
    proc.stdin.end();
    const force = setTimeout(() => proc.kill('SIGKILL'), 2000);
    force.unref();
    proc.once('close', () => clearTimeout(force));
  }
}

module.exports = { readModelOptions, configOption, antigravityOptions, antigravityVariant, codexOptions };
