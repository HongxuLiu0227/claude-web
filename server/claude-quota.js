'use strict';
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { buildEnv, command } = require('./providers');

const labels = {
  five_hour: '5 小时', seven_day: '7 天', seven_day_opus: 'Opus · 7 天',
  seven_day_sonnet: 'Sonnet · 7 天', seven_day_oauth_apps: 'OAuth 应用 · 7 天',
  seven_day_overage_included: '含额外用量 · 7 天', overage: '额外用量',
};
const list = value => Array.isArray(value) ? value : [];
const name = value => typeof value === 'string' && /^[\p{L}\p{N} _+&.,()/-]{1,64}$/u.test(value) ? value.trim() : '';

function meter(id, label, used, resetAt) {
  const row = { id, label };
  if (Number.isFinite(used) && used >= 0 && used <= 100) row.remainingPercent = Number((100 - used).toFixed(2));
  if (Number.isFinite(resetAt) && resetAt > 0 && resetAt <= 8.64e15) row.resetAt = resetAt;
  return row;
}

// get_usage 只取套餐窗口；忽略消费估算、会话行为、用户资料等字段。
function usageWindows(limits) {
  const windows = new Map();
  function add(id, label, used, reset) {
    const row = meter(id, label, used, typeof reset === 'string' ? Date.parse(reset) : NaN);
    if (row.remainingPercent !== undefined) windows.set(id, row);
  }
  for (const [id, label] of Object.entries(labels)) {
    const item = limits?.[id];
    if (item) add(id, label, item.utilization, item.resets_at);
  }
  for (const item of list(limits?.model_scoped)) {
    const model = name(item?.display_name);
    if (model) add('model:' + model, model + ' · 7 天', item.utilization, item.resets_at);
  }
  // 较新 CLI 的 /usage 回复以 SDKUsageReport.limits 数组返回同类数据。
  for (const item of list(limits?.limits)) {
    const scope = name(item?.scope?.model?.display_name) || name(item?.scope?.surface?.display_name);
    const kind = name(item?.kind);
    if (!kind) continue;
    const id = kind === 'session' ? 'five_hour' : kind === 'weekly_all' ? 'seven_day' : kind;
    const period = Object.hasOwn(labels, id) ? labels[id] : item.group === 'weekly' ? '7 天' : kind;
    add(scope ? id + ':' + scope : id, scope ? scope + ' · ' + period : period, item.percent, item.resets_at);
  }
  const extra = limits?.extra_usage;
  if (extra?.is_enabled === true) add('overage', labels.overage, extra.utilization);
  return [...windows.values()];
}

function parseClaudeQuota(evt) {
  if (evt?.type === 'assistant' && evt.usage_report?.rate_limits) {
    const windows = usageWindows(evt.usage_report.rate_limits);
    return windows.length ? { windows } : null;
  }
  if (evt?.type !== 'rate_limit_event') return null;
  const info = evt.rate_limit_info;
  if (!['allowed', 'allowed_warning', 'rejected'].includes(info?.status)) return null;
  const id = typeof info.rateLimitType === 'string' && Object.hasOwn(labels, info.rateLimitType)
    ? info.rateLimitType : 'claude';
  // SDKRateLimitInfo 的 utilization 为 0–1，重置时间为秒。仅有 allowed 不代表剩余 100%。
  const used = Number.isFinite(info.utilization) ? info.utilization * 100 : NaN;
  const resetAt = Number.isFinite(info.resetsAt) ? info.resetsAt * 1000 : NaN;
  return { windows: [{ ...meter(id, labels[id] || 'Claude', used, resetAt), status: info.status }] };
}

const request = { type: 'control_request', request_id: 'cw-usage', request: { subtype: 'get_usage', skip_behaviors: true } };

async function readClaudeQuota(signal) {
  signal?.throwIfAborted();
  // safe-mode 允许 CLI 使用自身登录态，同时禁用自定义插件与钩子。只发送一条控制消息。
  const { cmd, args } = command('claude', [
    '-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--safe-mode', '--no-session-persistence', '--strict-mcp-config', '--setting-sources', 'user',
  ]);
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-claude-usage-'));
  try {
    const env = { ...buildEnv(), DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
    const stdout = await new Promise((resolve, reject) => {
      const child = execFile(cmd, args, { cwd, env, windowsHide: true, signal, timeout: 15000, killSignal: 'SIGKILL' },
        (err, out) => err ? reject(err) : resolve(out));
      child.stdin?.on('error', () => {});
      child.stdin?.end(JSON.stringify(request) + '\n');
    });
    signal?.throwIfAborted();
    for (const line of stdout.split('\n')) {
      let frame;
      try { frame = JSON.parse(line); } catch { continue; }
      const res = frame?.response;
      if (frame?.type !== 'control_response' || res?.request_id !== request.request_id || res.subtype !== 'success') continue;
      if (res.response?.rate_limits_available === false) {
        return { windows: [], message: '当前 Claude 登录方式或权限未提供订阅额度。' };
      }
      const windows = usageWindows(res.response?.rate_limits);
      if (windows.length) return { windows };
    }
  } catch {
    // 不向网页透传 CLI 输出或错误详情。
    signal?.throwIfAborted();
  } finally {
    await fs.rmdir(cwd).catch(() => {});
  }
  throw new Error('暂时无法读取 Claude 额度，请检查 Claude Code 版本和登录状态。');
}

module.exports = { parseClaudeQuota, readClaudeQuota };
