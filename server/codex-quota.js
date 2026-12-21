'use strict';
const { withCliRpc } = require('./cli-probe');

function windowLabel(minutes, id) {
  if (!Number.isSafeInteger(minutes) || minutes <= 0) return id === 'primary' ? '主要额度' : '次要额度';
  if (minutes % 1440 === 0) return (minutes / 1440) + ' 天';
  if (minutes % 60 === 0) return (minutes / 60) + ' 小时';
  return minutes + ' 分钟';
}

// read 同时包含旧版单项视图和新版分组视图。updated 只推送发生变化的分组。
// 仅提取额度字段，不转发账号标识、套餐、重置券或推广信息。
function parseCodexQuota(data) {
  const groups = new Map([['codex', null]]);
  const legacy = data?.rateLimits;
  if (legacy) groups.set(legacy.limitId || 'codex', legacy);
  for (const [key, snapshot] of Object.entries(data?.rateLimitsByLimitId ?? {})) {
    if (snapshot) groups.set(key, snapshot);
  }

  const windows = [];
  for (const [key, snapshot] of groups) {
    if (!snapshot || typeof key !== 'string' || !/^[\w.-]{1,80}$/.test(key)) continue;
    const name = typeof snapshot.limitName === 'string' && snapshot.limitName.trim() || key;
    for (const kind of ['primary', 'secondary']) {
      const { usedPercent, windowDurationMins, resetsAt } = snapshot[kind] ?? {};
      if (!Number.isFinite(usedPercent) || usedPercent < 0) continue;
      const label = windowLabel(windowDurationMins, kind);
      const item = {
        id: key === 'codex' ? kind : key + ':' + kind,
        label: key === 'codex' ? label : name.slice(0, 80) + ' · ' + label,
        remainingPercent: Math.max(0, 100 - usedPercent),
      };
      // app-server 的重置时间为 Unix 秒，Web 端统一用毫秒。
      if (Number.isSafeInteger(resetsAt) && resetsAt > 0 && resetsAt <= 8640000000000) {
        item.resetAt = resetsAt * 1000;
      }
      windows.push(item);
    }
  }

  const result = { windows };
  const credits = groups.get('codex')?.credits ?? legacy?.credits;
  if (credits?.unlimited === true) result.unlimited = true;
  else if (typeof credits?.balance === 'string' && /^\d{1,20}(?:\.\d{1,12})?$/.test(credits.balance)) {
    result.credits = credits.balance;
  }
  return result;
}

async function readCodexQuota(signal) {
  return withCliRpc('codex', signal, async rpc => {
    const data = await rpc.call('account/rateLimits/read', { excludeResetCreditDetails: true });
    return parseCodexQuota(data);
  });
}

module.exports = { parseCodexQuota, readCodexQuota };
