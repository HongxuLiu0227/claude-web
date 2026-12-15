'use strict';
/* 按转录文件的 recordKey 保存置顶和收藏。文件移动、替换或同 ID 的副本不会继承标记。 */
const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./config');

const FILE = path.join(DATA_DIR, 'session-flags.json');

function loadSessionFlags() {
  let raw;
  try { raw = fs.readFileSync(FILE, 'utf8'); } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
  // 文件存在但不可读或格式损坏时，阻止后续写入用空表覆盖原数据。
  const records = JSON.parse(raw);
  if (!records || typeof records !== 'object' || Array.isArray(records)
      || !Object.entries(records).every(([key, value]) =>
        /^[0-9a-f]{64}$/.test(key) && typeof value?.favorite === 'boolean'
        && (value.pinnedAt === null || (Number.isSafeInteger(value.pinnedAt) && value.pinnedAt > 0)))) {
    throw new Error('会话标记文件格式不正确');
  }
  return records;
}

// 每次按本次请求明确指定的字段更新。单进程内读、改、写同步完成，另一端不会覆盖未修改的字段。
function setSessionFlags(key, { pinned, favorite }) {
  const records = loadSessionFlags();
  const prev = records[key] || { pinnedAt: null, favorite: false };
  const next = { pinnedAt: prev.pinnedAt, favorite: favorite ?? prev.favorite };
  if (pinned === false) next.pinnedAt = null;
  if (pinned && !prev.pinnedAt) {
    // 同一毫秒内连续置顶也要有稳定顺序。重复置顶不刷新时间。
    next.pinnedAt = Date.now();
    for (const row of Object.values(records)) {
      if (row.pinnedAt >= next.pinnedAt) next.pinnedAt = row.pinnedAt + 1;
    }
  }
  if (prev.pinnedAt === next.pinnedAt && prev.favorite === next.favorite) {
    return { ...next, changed: false };
  }
  if (next.pinnedAt || next.favorite) records[key] = next;
  else delete records[key];

  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${FILE}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(records, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, FILE);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* 临时文件可能尚未创建 */ }
    throw err;
  }
  return { ...next, changed: true };
}

module.exports = { loadSessionFlags, setSessionFlags };
