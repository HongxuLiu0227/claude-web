'use strict';
const fs = require('node:fs');
const { StringDecoder } = require('node:string_decoder');
const { parentPort } = require('node:worker_threads');
const { listTranscriptFiles, loadCustomTitles, parseTranscriptDetail } = require('./transcripts');
const { loadSessionFlags } = require('./session-flags');

const PAGE_SIZE = 30;
const CACHE_LIMIT = 32 * 1024 * 1024;
const cache = new Map();
let cacheBytes = 0;

// 分块读取，不把整份带图或工具输出的转录一次性载入。尾行即便没有换行也和回放一致。
function* lines({ file, st }, cancelled) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const current = fs.fstatSync(fd);
    if (st.dev !== current.dev || st.ino !== current.ino || st.size !== current.size
        || st.ctimeMs !== current.ctimeMs) throw new Error('记录已变更');
    const buf = Buffer.allocUnsafe(Math.min(256 * 1024, st.size));
    const decoder = new StringDecoder('utf8');
    let tail = '';
    let remaining = st.size;
    while (remaining > 0) {
      if (Atomics.load(cancelled, 0)) return;
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, remaining));
      if (!n) throw new Error('记录已截断');
      remaining -= n;
      const parts = decoder.write(buf.subarray(0, n)).split('\n');
      parts[0] = tail + parts[0];
      tail = parts.pop();
      yield* parts;
    }
    yield tail + decoder.end();
  } finally {
    fs.closeSync(fd);
  }
}

// 只缓存可搜索文本，其余块仍参与回放下标计算。按文件标识、时间和大小失效。
function project(record, cancelled) {
  const { id, st, recordKey } = record;
  const version = [recordKey, st.size, st.ctimeMs, st.mtimeMs].join(':');
  const cached = cache.get(version);
  if (cached) return cached;
  const meta = { msgs: 0 };
  const { items, cwd } = parseTranscriptDetail(lines(record, cancelled), meta);
  if (Atomics.load(cancelled, 0) || (meta.sessionId && meta.sessionId !== id)) return null;
  const title = meta.title || meta.firstUser || '(无标题)';
  const messages = [];
  let bytes = 256 + 2 * (title.length + cwd.length);
  for (let index = items.length - 1; index >= 0; index--) {
    const { role, blocks, ts } = items[index];
    if (role === 'system') continue;
    const texts = blocks.filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text);
    if (!texts.length) continue;
    const timestamp = typeof ts === 'string' ? ts : null;
    messages.push({ index, role, ts: timestamp, texts });
    bytes += 160 + 2 * (timestamp?.length || 0);
    for (const t of texts) bytes += 32 + 2 * t.length;
  }
  const entry = { cwd, title, messages, bytes };
  if (bytes <= CACHE_LIMIT) {
    while (cacheBytes + bytes > CACHE_LIMIT) {
      const key = cache.keys().next().value;
      cacheBytes -= cache.get(key).bytes;
      cache.delete(key);
    }
    // 切断短子串对大段原始 JSON 的引用。
    cache.set(version, structuredClone(entry));
    cacheBytes += bytes;
  }
  return entry;
}

function snippet(text, found) {
  const match = found[0];
  let start = Math.max(0, found.index - 42);
  let end = Math.min(text.length, found.index + match.length + 68);
  if (/[\uDC00-\uDFFF]/.test(text[start])) start--;
  if (/[\uDC00-\uDFFF]/.test(text[end])) end++;
  return {
    before: (start > 0 ? '…' : '') + text.slice(start, found.index),
    match,
    after: text.slice(found.index + match.length, end) + (end < text.length ? '…' : ''),
  };
}

function search({ term, favoritesOnly, offset, cancelled }) {
  if (Atomics.load(cancelled, 0)) return null;
  // 转义后做字面匹配，直接从原文取位置，大小写转换不会导致下标偏移。
  const pattern = new RegExp(term.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&'), 'iu');
  const titles = loadCustomTitles();
  const flags = favoritesOnly ? loadSessionFlags() : null;
  const hits = [];
  let skipped = 0;
  for (const record of listTranscriptFiles()) {
    if (Atomics.load(cancelled, 0)) return null;
    const { id, recordKey, conflict } = record;
    if (flags && !flags[recordKey]?.favorite) continue;
    if (conflict || !/^[A-Za-z0-9_-]+$/.test(id)) { skipped++; continue; }
    let data;
    try { data = project(record, cancelled); } catch { skipped++; continue; }
    if (!data) { skipped++; continue; }
    for (const { index, role, ts, texts } of data.messages) {
      if (Atomics.load(cancelled, 0)) return null;
      for (const text of texts) {
        const found = pattern.exec(text);
        if (!found) continue;
        if (offset > 0) { offset--; break; }
        if (hits.length >= PAGE_SIZE) return { hits, hasMore: true, skipped };
        hits.push({ id, recordKey, cwd: data.cwd, title: titles[id] || data.title,
          index, role, ts, ...snippet(text, found) });
        break; // 同一消息中的多次匹配只返回一条
      }
    }
  }
  return { hits, hasMore: false, skipped };
}

parentPort.on('message', job => {
  let result = null;
  try { result = search(job); } catch { /* 主线程统一提示，不暴露原始数据 */ }
  parentPort.postMessage({ id: job.id, result });
});
