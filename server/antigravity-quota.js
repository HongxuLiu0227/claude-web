'use strict';
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { buildEnv, command } = require('./providers');

const run = promisify(execFile);
const list = value => Array.isArray(value) ? value : [];
const count = value => Number.isSafeInteger(value) && value >= 0;
const name = value => typeof value === 'string' && /^[\p{L}\p{N} _+&.,()/-]{1,64}$/u.test(value) ? value.trim() : '';

// 一个组内的模型共享额度。只保留 command.data 中的额度字段，不返回账号、响应正文或会话 ID。
function parseAntigravityQuota(data) {
  const windows = new Map();
  for (const group of list(data?.command?.data?.groups)) {
    for (const bucket of list(group?.buckets)) {
      const id = bucket?.id;
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id) || windows.has(id)) continue;
      const family = id.startsWith('gemini-') ? 'Gemini' : id.startsWith('3p-') ? 'Claude / GPT' : name(group.name);
      const period = bucket.window === 'weekly' ? '每周' : bucket.window === '5h' ? '5 小时'
        : name(bucket.window) || name(bucket.name);
      const item = { id, label: [family, period].filter(Boolean).join(' · ') || id };
      const fraction = bucket.remaining_fraction;
      if (Number.isFinite(fraction) && fraction >= 0 && fraction <= 1) {
        item.remainingPercent = Number((fraction * 100).toFixed(2));
      }
      if (count(bucket.remaining_count)) {
        item.remainingCount = bucket.remaining_count;
        if (count(bucket.total_count) && bucket.total_count >= bucket.remaining_count) item.totalCount = bucket.total_count;
      }
      if (item.remainingPercent === undefined && item.remainingCount === undefined) continue;
      const reset = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN;
      if (Number.isFinite(reset) && reset > 0) item.resetAt = reset;
      windows.set(id, item);
    }
  }
  return { windows: [...windows.values()] };
}

async function readAntigravityQuota(signal) {
  signal?.throwIfAborted();
  const { cmd, args } = command('antigravity', ['usage', '--json']);
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-agy-usage-'));
  try {
    // agy 1.5.22+ 提供独立子命令。旧版不回退到聊天提示词，避免误发消息。
    const { stdout } = await run(cmd, args, {
      cwd, env: buildEnv(), windowsHide: true, signal, timeout: 20000, killSignal: 'SIGKILL',
    });
    signal?.throwIfAborted();
    const data = parseAntigravityQuota(JSON.parse(stdout));
    if (data.windows.length) return data;
  } catch {
    // execFile 的错误可能包含完整 stderr 和账号信息。
    signal?.throwIfAborted();
  } finally {
    await fs.rmdir(cwd).catch(() => {});
  }
  throw new Error('暂时无法读取 Antigravity 额度，请确认已登录并使用 agy 1.5.22 或更高版本。API 密钥登录不支持此查询。');
}

module.exports = { readAntigravityQuota, parseAntigravityQuota };
