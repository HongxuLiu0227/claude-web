'use strict';
/* 会话记录：直接读 Claude 自己写的 ~/.claude/projects/**.jsonl，
 * 做历史列表（带 mtime 缓存）、单会话回放解析、以及 fs.watch 变更监听。 */
const fs = require('fs');
const path = require('path');
const { PROJECTS_DIR, DATA_DIR } = require('./config');
const { broadcastSessionsChanged } = require('./channel');

const scanCache = new Map(); // file -> { mtimeMs, size, ino, birthtimeMs, offset, baseMeta, meta }
const SAFE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const TITLES_DIR = DATA_DIR || path.join(PROJECTS_DIR, '.claude-web');
const TITLES_FILE = path.join(TITLES_DIR, 'titles.json');
let titlesCache = { mtimeMs: -1, map: Object.create(null) };

function loadCustomTitles() {
  let st;
  try { st = fs.statSync(TITLES_FILE); } catch {
    titlesCache = { mtimeMs: -1, map: Object.create(null) };
    return titlesCache.map;
  }
  if (st.mtimeMs === titlesCache.mtimeMs) return titlesCache.map;
  const map = Object.create(null);
  try {
    const parsed = JSON.parse(fs.readFileSync(TITLES_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) {
        if (/^[A-Za-z0-9_-]+$/.test(k) && typeof v === 'string' && v.trim()) {
          map[k] = v.trim();
        }
      }
    }
  } catch { /* 忽略损坏文件，回退空表 */ }
  titlesCache = { mtimeMs: st.mtimeMs, map };
  return map;
}

function saveCustomTitles(map) {
  fs.mkdirSync(TITLES_DIR, { recursive: true });
  const tmp = `${TITLES_FILE}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(map, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, TITLES_FILE);
  try {
    const st = fs.statSync(TITLES_FILE);
    titlesCache = { mtimeMs: st.mtimeMs, map };
  } catch {
    titlesCache = { mtimeMs: Date.now(), map };
  }
}

function calcContextTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  return (Number(usage.input_tokens) || 0)
    + (Number(usage.cache_creation_input_tokens) || 0)
    + (Number(usage.cache_read_input_tokens) || 0)
    + (Number(usage.output_tokens) || 0);
}

function exists(p) { try { fs.accessSync(p); return true; } catch { return false; } }

function readRange(file, offset, length) {
  if (length <= 0) return Buffer.alloc(0);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    let total = 0;
    while (total < length) {
      const n = fs.readSync(fd, buf, total, length - total, offset + total);
      if (n <= 0) break;
      total += n;
    }
    return total === length ? buf : buf.subarray(0, total);
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

function emptyMeta(file) {
  return { sessionId: null, cwd: null, title: null, model: null, msgs: 0, firstUser: null, file };
}

function consumeMetaLines(meta, text) {
  if (!text) return;
  for (const line of text.split(/\r?\n/)) {
    if (!line || line[0] !== '{') continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.sessionId && !meta.sessionId) meta.sessionId = o.sessionId;
    if (o.cwd && !meta.cwd) meta.cwd = o.cwd;
    if (o.type === 'ai-title' && o.aiTitle) meta.title = o.aiTitle;
    if (o.type === 'assistant') {
      meta.msgs++;
      if (o.message && o.message.model) meta.model = o.message.model;
    }
    if (o.type === 'user' && !o.isMeta && !meta.firstUser) {
      const c = o.message && o.message.content;
      const t = typeof c === 'string' ? c : (Array.isArray(c) ? c.find((b) => b && b.type === 'text')?.text : '');
      const clean = (t || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (clean) meta.firstUser = clean.slice(0, 120);
      else if (Array.isArray(c) && c.some((b) => b && b.type === 'image')) meta.firstUser = '[图片]';
    }
  }
}

function contentToText(c) {
  if (c == null) return '';
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map((b) => {
      if (typeof b === 'string') return b;
      if (b && b.type === 'text') return b.text || '';
      if (b && b.type === 'image') return '[图片]';
      return '';
    }).filter(Boolean).join('\n');
  }
  if (typeof c === 'object' && c.type === 'text') return c.text || '';
  return String(c);
}

/** 解析单个转录文件，抽出列表页需要的元信息（尾部追加走增量续读，截断/重写自动全量重扫） */
function parseTranscriptMeta(file, st) {
  const cached = scanCache.get(file);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.ino === st.ino) {
    return cached.meta;
  }

  const sameFile = cached
    && cached.ino === st.ino
    && (st.ino !== 0 || cached.birthtimeMs === st.birthtimeMs);
  const canIncremental = sameFile && st.size > cached.size && cached.offset <= st.size;

  const baseMeta = canIncremental ? { ...cached.baseMeta } : emptyMeta(file);
  let offset = canIncremental ? cached.offset : 0;

  let buf = Buffer.alloc(0);
  try { buf = readRange(file, offset, st.size - offset); } catch { buf = Buffer.alloc(0); }

  // UTF-8 中 0x0a(\n) 不会出现在多字节字符内部，按最后一个换行切分可保证行与字符边界完整
  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl >= 0) {
    consumeMetaLines(baseMeta, buf.subarray(0, lastNl + 1).toString('utf8'));
    offset += lastNl + 1;
  }

  // 若文件末尾存在未带换行符的尾部字节，仅合并进本次返回快照，不推进 offset，
  // 避免半行写入丢失或下次补齐换行后重复计数
  const meta = { ...baseMeta };
  if (lastNl + 1 < buf.length) {
    consumeMetaLines(meta, buf.subarray(lastNl + 1).toString('utf8'));
  }
  if (!meta.sessionId) meta.sessionId = path.basename(file, '.jsonl');

  scanCache.set(file, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    ino: st.ino,
    birthtimeMs: st.birthtimeMs,
    offset,
    baseMeta,
    meta,
  });
  return meta;
}

/** 列出所有项目下的会话（按更新时间倒序） */
function scanSessions() {
  const out = [];
  const seen = new Set();
  const customTitles = loadCustomTitles();
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true }); } catch {
    scanCache.clear();
    return out;
  }

  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = path.join(PROJECTS_DIR, d.name);
    let files = [];
    try { files = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
      const file = path.join(dir, f.name);
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      if (!st.size) continue;
      seen.add(file);
      const meta = parseTranscriptMeta(file, st);
      const customTitle = customTitles[meta.sessionId] || null;
      out.push({
        id: meta.sessionId,
        cwd: meta.cwd || '',
        title: customTitle || meta.title || meta.firstUser || '(无标题)',
        ...(customTitle ? { customTitle } : {}),
        mtime: st.mtimeMs,
        size: st.size,
        msgs: meta.msgs,
        model: meta.model,
      });
    }
  }
  // 回收磁盘上已删除会话的缓存条目，避免常驻进程内存只增不减
  for (const file of scanCache.keys()) {
    if (!seen.has(file)) scanCache.delete(file);
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

/** 单次遍历转录内容：抽出前端渲染条目、工作目录、最新模型与最新一轮上下文 token 水位 */
function parseTranscriptDetail(raw) {
  const items = [];
  const toolIndex = new Map();
  let lastAssistantId = null;
  let cwd = '';
  let model = null;
  let contextTokens = 0;

  for (const line of raw.split(/\r?\n/)) {
    if (!line || line[0] !== '{') continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!cwd && typeof o.cwd === 'string' && o.cwd) cwd = o.cwd;
    if (o.isSidechain) continue;
    const ts = o.timestamp || null;

    if (o.type === 'user') {
      if (o.isMeta) continue;
      const content = o.message && o.message.content;

      if (typeof content === 'string') {
        if (content.trim()) {
          items.push({ role: 'user', blocks: [{ type: 'text', text: content }], ts });
          lastAssistantId = null;
        }
        continue;
      }
      if (!Array.isArray(content)) continue;

      const blocks = [];
      const texts = [];
      for (const b of content) {
        if (!b) continue;
        if (b.type === 'tool_result') {
          const blk = toolIndex.get(b.tool_use_id);
          const text = contentToText(b.content);
          if (blk) { blk.result = text; blk.isError = !!b.is_error; }
          else if (text.trim()) items.push({ role: 'system', text: '工具输出：' + text.slice(0, 400) });
        } else if (b.type === 'image' && b.source && b.source.type === 'base64') {
          const mediaType = String(b.source.media_type || '').toLowerCase();
          const data = typeof b.source.data === 'string' ? b.source.data.replace(/[\r\n\s]+/g, '') : '';
          if (SAFE_IMAGE_TYPES.has(mediaType) && data && /^[A-Za-z0-9+/=]+$/.test(data)) {
            blocks.push({ type: 'image', mediaType, data });
          }
        } else if (b.type === 'text') {
          if (b.text && b.text.trim()) texts.push(b.text);
        }
      }
      if (texts.length) blocks.push({ type: 'text', text: texts.join('\n\n') });
      if (blocks.length) {
        items.push({ role: 'user', blocks, ts });
        lastAssistantId = null;
      }
      continue;
    }

    if (o.type === 'assistant') {
      const msg = o.message;
      if (!msg || !Array.isArray(msg.content)) continue;
      if (msg.model) model = msg.model;
      const tok = calcContextTokens(msg.usage);
      if (tok > 0) contextTokens = tok;
      let item = items[items.length - 1];
      const continues = lastAssistantId && msg.id === lastAssistantId && item && item.role === 'assistant';
      if (!continues) {
        item = { role: 'assistant', blocks: [], ts, model: msg.model };
        items.push(item);
      }
      lastAssistantId = msg.id;
      for (const b of msg.content) {
        if (!b) continue;
        if (b.type === 'text' && b.text) item.blocks.push({ type: 'text', text: b.text });
        else if (b.type === 'thinking' && b.thinking) item.blocks.push({ type: 'thinking', text: b.thinking });
        else if (b.type === 'tool_use') {
          const blk = { type: 'tool_use', id: b.id, name: b.name, input: b.input };
          item.blocks.push(blk);
          toolIndex.set(b.id, blk);
        }
      }
      continue;
    }

    if (o.type === 'system') {
      if (o.subtype === 'compact_boundary') {
        contextTokens = 0;
        items.push({ role: 'system', text: '（上下文已压缩）' });
      } else if (o.subtype === 'error' && o.message) {
        items.push({ role: 'system', text: String(o.message) });
      }
    }
  }

  return {
    cwd,
    model,
    contextTokens,
    items: items.filter((it) => it.role !== 'assistant' || it.blocks.length),
  };
}

function findTranscriptFile(sessionId) {
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) return null;
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true }); } catch { return null; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const p = path.join(PROJECTS_DIR, d.name, sessionId + '.jsonl');
    if (exists(p)) return p;
  }
  return null;
}

function readSession(sessionId) {
  const file = findTranscriptFile(sessionId);
  if (!file) return null;
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const detail = parseTranscriptDetail(raw);
  return {
    id: sessionId,
    cwd: detail.cwd,
    model: detail.model,
    contextTokens: detail.contextTokens,
    items: detail.items,
  };
}

/** 自定义重命名会话（空字符串表示清除自定义标题，恢复自动标题） */
function renameSession(sessionId, rawTitle) {
  if (!findTranscriptFile(sessionId)) return null;
  const clean = String(rawTitle ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const current = loadCustomTitles();
  const next = Object.assign(Object.create(null), current);
  if (clean) next[sessionId] = clean;
  else delete next[sessionId];
  saveCustomTitles(next);
  broadcastSessionsChanged();
  return { id: sessionId, customTitle: clean || null };
}

/** 删除磁盘上的会话转录文件及自定义标题（调用方需先终止关联的活跃子进程） */
function deleteSessionFile(sessionId) {
  const file = findTranscriptFile(sessionId);
  if (!file) return false;
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') return false;
  }
  scanCache.delete(file);
  const current = loadCustomTitles();
  if (current[sessionId]) {
    const next = Object.assign(Object.create(null), current);
    delete next[sessionId];
    try { saveCustomTitles(next); } catch { /* ignore */ }
  }
  broadcastSessionsChanged();
  return true;
}

/* fs.watch：终端里的 claude（或别的标签页）改动转录文件时感知并广播。
 * Linux 不支持递归 watch，所以给每个项目目录各挂一个；有动静就防抖后广播。 */
const dirWatchers = new Map();
let watchDebounce = null;

function watchProjectDir(dir) {
  if (dirWatchers.has(dir)) return;
  let w;
  try {
    w = fs.watch(dir, () => {
      if (watchDebounce) clearTimeout(watchDebounce);
      watchDebounce = setTimeout(() => {
        watchDebounce = null;
        watchTranscripts(); // 可能有新项目目录出现，顺便挂上
        broadcastSessionsChanged();
      }, 1000);
    });
  } catch { return; }
  w.on('error', () => { try { w.close(); } catch { /* ignore */ } dirWatchers.delete(dir); });
  dirWatchers.set(dir, w);
}

function watchTranscripts() {
  watchProjectDir(PROJECTS_DIR);
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true }); } catch { return; }
  for (const d of dirs) {
    if (d.isDirectory()) watchProjectDir(path.join(PROJECTS_DIR, d.name));
  }
}

module.exports = { scanSessions, readSession, renameSession, deleteSessionFile, watchTranscripts };
