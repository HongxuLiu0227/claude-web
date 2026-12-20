'use strict';
const { readCodexQuota } = require('./codex-quota');
const { readAntigravityQuota } = require('./antigravity-quota');
const { readClaudeQuota, parseClaudeQuota } = require('./claude-quota');

const readers = { codex: readCodexQuota, antigravity: readAntigravityQuota, claude: readClaudeQuota };
const cache = new Map();
const claudeEvents = new Map();

// 部分 Claude 登录方式没有主动查询权限。只保留最近对话中 CLI 明确报告的各周期数据。
function observeClaudeQuota(event) {
  const data = parseClaudeQuota(event);
  if (!data?.windows.length) return;
  for (const row of data.windows) {
    const previous = claudeEvents.get(row.id);
    if (previous?.row.remainingPercent != null && row.remainingPercent == null && nowValid(previous, Date.now())
        && previous.row.resetAt === row.resetAt && row.status !== 'rejected') continue;
    claudeEvents.set(row.id, { row, at: Date.now() });
  }
  const entry = cache.get('claude');
  if (entry) entry.until = 0;
}

function nowValid({ row, at }, now) {
  return now - at < 15 * 60_000 && (!row.resetAt || row.resetAt > now);
}

function recentClaudeQuota(now) {
  const rows = [...claudeEvents.values()].filter(v => nowValid(v, now));
  if (!rows.length) return;
  return { windows: rows.map(v => v.row), updatedAt: Math.min(...rows.map(v => v.at)), source: 'event' };
}

// 相同主机账号的各个页面共享一次读取。手动刷新也有短冷却，避免反复启动 CLI。
async function readQuota(provider, refresh = false) {
  if (!Object.hasOwn(readers, provider)) throw new Error('不支持此 CLI');
  const last = cache.get(provider);
  const now = Date.now();
  if (last && (last.pending || (now < last.until && (!refresh || now - last.started < 10_000)))) {
    return last.promise;
  }
  const entry = { started: now, until: Infinity, pending: true };
  entry.promise = readers[provider](AbortSignal.timeout(20_000)).then(data => {
    if (provider === 'claude' && !data.windows.length) {
      const fallback = recentClaudeQuota(Date.now());
      if (fallback) return fallback;
    }
    return { ...data, updatedAt: Date.now() };
  }).catch(() => {
    const fallback = provider === 'claude' && recentClaudeQuota(Date.now());
    if (fallback) return fallback;
    // CLI 错误可能包含账号或命令行参数，不透传。
    throw new Error('暂时无法读取额度，请检查主机上的 CLI 版本和登录状态');
  });
  cache.set(provider, entry);
  try {
    const result = await entry.promise;
    const resets = result.windows.map(w => w.resetAt).filter(t => t > Date.now());
    entry.until = Math.min(entry.until, Date.now() + 60_000, ...resets);
    return result;
  } catch (error) {
    entry.until = Date.now() + 10_000;
    throw error;
  } finally {
    entry.pending = false;
  }
}

module.exports = { readQuota, observeClaudeQuota };
