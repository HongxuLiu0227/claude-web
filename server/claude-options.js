'use strict';
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { command } = require('./providers');

const levels = ['low', 'medium', 'high', 'xhigh', 'max'];
const efforts = ids => levels.filter(id => ids.includes(id)).map(id => ({ id, label: id }));
const request = { type: 'control_request', request_id: 'cw-options', request: { subtype: 'initialize' } };

function fallback() {
  const models = ['opus', 'sonnet', 'fable', 'haiku'].map(id => ({
    id, label: id[0].toUpperCase() + id.slice(1), efforts: id === 'haiku' ? [] : efforts(levels),
  }));
  return { models, efforts: efforts(levels) };
}

function parseOptions(stdout) {
  for (const line of stdout.split('\n')) {
    let frame;
    try { frame = JSON.parse(line); } catch { continue; }
    const res = frame?.response;
    if (frame?.type !== 'control_response' || res?.request_id !== request.request_id ||
        res.subtype !== 'success' || !Array.isArray(res.response?.models)) continue;
    // initialize 还包含账号、命令等信息，只取模型选择器需要的字段。
    const models = new Map();
    let defaults;
    for (const m of res.response.models) {
      const id = m?.value;
      if (typeof id !== 'string' || !id.trim() || id.startsWith('-')) continue;
      const supported = Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels
        : m.supportsEffort ? ['low', 'medium', 'high'] : [];
      const options = efforts(m.supportsEffort === false ? [] : supported);
      if (id === 'default') defaults = options;
      else models.set(id, { id, label: typeof m.displayName === 'string' && m.displayName || id, efforts: options });
    }
    if (models.size) {
      const currentModel = process.env.ANTHROPIC_MODEL;
      return { models: [...models.values()], currentModel, efforts: models.get(currentModel)?.efforts || defaults || [] };
    }
  }
}

function initialize(cwd, signal) {
  const { cmd, args } = command('claude', [
    '-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--bare', '--no-session-persistence', '--strict-mcp-config', '--setting-sources', '',
  ]);
  // 即使 --bare 也会写启动记录。隔离用户目录和凭据，只发送初始化请求，随后关闭输入。
  const env = {
    HOME: cwd, USERPROFILE: cwd, APPDATA: cwd, LOCALAPPDATA: cwd, TMPDIR: cwd, TMP: cwd, TEMP: cwd,
    CLAUDE_CONFIG_DIR: path.join(cwd, '.claude'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1', ANTHROPIC_BASE_URL: 'http://127.0.0.1:0',
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
  };
  for (const key of Object.keys(process.env)) {
    if (/^ANTHROPIC_(MODEL|DEFAULT_(OPUS|SONNET|HAIKU|FABLE)_MODEL|CUSTOM_MODEL_OPTION)(_NAME|_SUPPORTED_CAPABILITIES)?$/.test(key)) {
      env[key] = process.env[key];
    }
  }
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { cwd, env, windowsHide: true, signal, timeout: 7000, killSignal: 'SIGKILL' },
      (err, stdout) => err ? reject(err) : resolve(stdout));
    child.stdin?.on('error', () => {}); // 不支持这些参数的旧版本可能已退出。
    child.stdin?.end(JSON.stringify(request) + '\n');
  });
}

async function readClaudeOptions(signal) {
  signal?.throwIfAborted();
  let cwd;
  try {
    cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-claude-options-'));
    return parseOptions(await initialize(cwd, signal)) || fallback();
  } catch {
    signal?.throwIfAborted();
    return fallback();
  } finally {
    if (cwd) await fs.rm(cwd, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
  }
}

module.exports = { readClaudeOptions };
