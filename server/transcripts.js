'use strict';
/* 会话记录：直接读 Claude 自己写的 ~/.claude/projects/**.jsonl，
 * 做历史列表（带 mtime 缓存）、单会话回放解析、以及 fs.watch 变更监听。 */
const fs = require('fs');
const path = require('path');
const { StringDecoder } = require('node:string_decoder');
const { createHash } = require('crypto');
const { PROJECTS_DIR, DATA_DIR } = require('./config');
const { broadcastSessionsChanged } = require('./channel');

const scanCache = new Map(); // file -> { mtimeMs, size, ino, birthtimeMs, offset, baseMeta, meta }
const SAFE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const TITLES_DIR = DATA_DIR || path.join(PROJECTS_DIR, '.claude-web');
const TITLES_FILE = path.join(TITLES_DIR, 'titles.json');
let titlesCache = { mtimeMs: -1, map: Object.create(null) };

// Claude 保留原 ID 和目录。其他 CLI 的原生 ID 只在各自命名空间内有效，
// 冒号不写入文件名；只将网页中的对话记录在应用目录，不改动 CLI 自己的历史。
const webDirs = {
  codex: path.join(TITLES_DIR, 'sessions', 'codex'),
  antigravity: path.join(TITLES_DIR, 'sessions', 'antigravity'),
};
function validNativeId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(id);
}

function sessionProvider(id) {
  if (typeof id !== 'string') return null;
  const match = /^(?:(codex|antigravity):)?[A-Za-z0-9_-]+$/.exec(id);
  return match && (match[1] || 'claude');
}

function nativeId(id) {
  return id.slice(id.indexOf(':') + 1);
}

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
        if (sessionProvider(k) && typeof v === 'string' && v.trim()) {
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

// 追加消息不改变标识。移动、替换文件后，旧页面的操作不能落到另一条记录上。
function recordKey(file, st) {
  return createHash('sha256').update(JSON.stringify([file, st.dev, st.ino, st.birthtimeMs])).digest('hex');
}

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
    consumeMetaRecord(meta, o);
  }
}

function consumeMetaRecord(meta, o) {
  if (o.sessionId && !meta.sessionId) meta.sessionId = o.sessionId;
  if (o.cwd && !meta.cwd) meta.cwd = o.cwd;
  if (o.type === 'ai-title' && typeof o.aiTitle === 'string' && o.aiTitle) meta.title = o.aiTitle;
  if (o.type === 'assistant') {
    meta.msgs++;
    if (o.message && o.message.model) meta.model = o.message.model;
  }
  if (o.type === 'user' && !o.isMeta && !o.isSidechain && !meta.firstUser) {
    const c = o.message && o.message.content;
    const t = typeof c === 'string' ? c : (Array.isArray(c) ? c.find((b) => b && b.type === 'text')?.text : '');
    const clean = typeof t === 'string' ? t.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';
    if (clean) meta.firstUser = clean.slice(0, 120);
    else if (Array.isArray(c) && c.some((b) => b && b.type === 'image')) meta.firstUser = '[图片]';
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

// inode 不变且文件变大仍可能是原地重写。校验已解析区域的开头和末尾，
// 保持大转录文件的追加开销有界。未换行的尾部本就会在下次从 offset 重读。
const SAMPLE = 256;
function matchesBoundary(file, cached) {
  if (!cached.offset) return false;
  try {
    return readRange(file, 0, cached.head.length).equals(cached.head)
      && readRange(file, cached.offset - cached.tail.length, cached.tail.length).equals(cached.tail);
  } catch { return false; }
}

function boundarySamples(previous, bytes) {
  // 只复制样本，避免 subarray 长期持有整份转录所在的 Buffer。
  const head = previous?.head || Buffer.alloc(0);
  const tail = previous?.tail || Buffer.alloc(0);
  return {
    head: Buffer.concat([head, bytes.subarray(0, SAMPLE - head.length)]),
    tail: Buffer.concat([tail, bytes.subarray(-SAMPLE)]).subarray(-SAMPLE),
  };
}

/** 解析单个转录文件，抽出列表页需要的元信息 */
function parseTranscriptMeta(file, st) {
  const cached = scanCache.get(file);
  const sameFile = cached && cached.ino === st.ino && cached.birthtimeMs === st.birthtimeMs;
  if (sameFile && cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.ctimeMs === st.ctimeMs) {
    return cached.meta;
  }

  const canIncremental = sameFile && st.size > cached.size && matchesBoundary(file, cached);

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
    ctimeMs: st.ctimeMs,
    size: st.size,
    ino: st.ino,
    birthtimeMs: st.birthtimeMs,
    ...boundarySamples(canIncremental ? cached : null, buf.subarray(0, lastNl + 1)),
    offset,
    baseMeta,
    meta,
  });
  return meta;
}

function transcriptDirs(provider) {
  if (provider !== 'claude') {
    const dir = webDirs[provider];
    try { return fs.lstatSync(dir).isDirectory() ? [dir] : []; } catch { return []; }
  }
  return fs.readdirSync(PROJECTS_DIR, { withFileTypes: true })
    .filter(d => d.isDirectory()).map(d => path.join(PROJECTS_DIR, d.name));
}

/** 列表与搜索共用记录标识和同名检测。内部文件路径不进入 API 响应。 */
function listTranscriptFiles() {
  const out = [];
  const byId = new Map();
  for (const provider of ['claude', ...Object.keys(webDirs)]) {
    let dirs;
    try { dirs = transcriptDirs(provider); } catch { continue; }
    for (const dir of dirs) scanDir(provider, dir);
  }
  function scanDir(provider, dir) {
    let files = [];
    try { files = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
      const file = path.join(dir, f.name);
      let st;
      try { st = fs.lstatSync(file); } catch { continue; }
      if (!st.isFile() || !st.size) continue;
      const base = path.basename(file, '.jsonl');
      const id = provider === 'claude' ? base : provider + ':' + base;
      if (sessionProvider(id) !== provider) continue;
      const row = { id, provider, recordKey: recordKey(file, st), file, st };
      const other = byId.get(id);
      if (other) row.conflict = other.conflict = '多个项目中存在同 ID 会话';
      byId.set(id, row);
      out.push(row);
    }
  }
  return out.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
}

/** 列出所有项目下的会话（按更新时间倒序） */
function scanSessions() {
  const seen = new Set();
  const customTitles = loadCustomTitles();
  const out = listTranscriptFiles().map(({ id, provider, recordKey, file, st, conflict }) => {
    seen.add(file);
    const meta = parseTranscriptMeta(file, st);
    const customTitle = customTitles[id] || null;
    const row = {
      id, provider, recordKey,
      cwd: meta.cwd || '',
      title: customTitle || meta.title || meta.firstUser || '(无标题)',
      ...(customTitle ? { customTitle } : {}),
      mtime: st.mtimeMs,
      size: st.size,
      msgs: meta.msgs,
      model: meta.model,
    };
    if (meta.sessionId !== id) row.conflict = '文件名与记录中的会话 ID 不一致';
    if (conflict) row.conflict = conflict;
    return row;
  });
  // 回收磁盘上已删除会话的缓存条目，避免常驻进程内存只增不减
  for (const file of scanCache.keys()) {
    if (!seen.has(file)) scanCache.delete(file);
  }
  return out;
}

// 分块读取，不把整份带图或工具输出的转录一次性载入。尾行即便没有换行也和回放一致。
function* transcriptLines({ file, st }, cancelled) {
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
      if (cancelled && Atomics.load(cancelled, 0)) return;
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

/** 搜索和导出共用回放的过滤、合并规则，只保存文本和其他块的占位信息。 */
function readTextTranscript(record, cancelled) {
  const meta = { msgs: 0 };
  const { items, cwd } = parseTranscriptDetail(transcriptLines(record, cancelled), meta);
  if (cancelled && Atomics.load(cancelled, 0)) return null;
  if (meta.sessionId && meta.sessionId !== record.id) return null;
  return { items, cwd, title: meta.title || meta.firstUser || '(无标题)' };
}

/** 单次遍历转录内容：抽出前端渲染条目、工作目录、最新模型与最新一轮上下文 token 水位 */
function parseTranscriptDetail(lines, textMeta) {
  const items = [];
  const toolIndex = new Map();
  let lastAssistantId = null;
  let cwd = '';
  let model = null;
  let effort = '';
  let contextTokens = 0;
  let contextWindow = 0;

  for (const line of lines) {
    if (!line || line[0] !== '{') continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    // 读取文本时同时提取标题，避免额外遍历转录。
    if (textMeta) consumeMetaRecord(textMeta, o);
    if (!cwd && typeof o.cwd === 'string' && o.cwd) cwd = o.cwd;
    if (o.isSidechain || (o.isMeta && o.type === 'assistant')) continue;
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
          const text = textMeta && blk ? '' : contentToText(b.content);
          if (blk) { blk.result = text; blk.isError = !!b.is_error; }
          else if (text.trim()) items.push({ role: 'system', text: '工具输出：' + text.slice(0, 400) });
        } else if (b.type === 'image' && b.source && b.source.type === 'base64') {
          const mediaType = String(b.source.media_type || '').toLowerCase();
          const data = typeof b.source.data === 'string' ? b.source.data.replace(/[\r\n\s]+/g, '') : '';
          if (SAFE_IMAGE_TYPES.has(mediaType) && data && /^[A-Za-z0-9+/=]+$/.test(data)) {
            blocks.push({ type: 'image', mediaType, data: textMeta ? '' : data });
          }
        } else if (b.type === 'text') {
          if (typeof b.text === 'string' && b.text.trim()) texts.push(b.text);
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
      effort = typeof msg.effort === 'string' ? msg.effort : '';
      const tok = calcContextTokens(msg.usage);
      if (tok > 0) contextTokens = tok;
      if (Number.isFinite(msg.contextWindow)) contextWindow = msg.contextWindow;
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
        else if (b.type === 'thinking' && b.thinking) item.blocks.push({ type: 'thinking', text: textMeta ? '' : b.thinking });
        else if (b.type === 'tool_use') {
          const blk = { type: 'tool_use', id: b.id, name: b.name, input: textMeta ? null : b.input };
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
        items.push({ role: 'system', text: String(o.message), isError: true, ts });
      }
    }
  }

  return {
    cwd,
    model,
    effort,
    contextTokens,
    contextWindow,
    items: items.filter((it) => it.role !== 'assistant' || it.blocks.length),
  };
}

// 所有操作都先确认唯一目标。旧客户端可以省略 recordKey，但仍不得处理歧义记录。
function resolveTranscript(id, expectedKey) {
  const provider = sessionProvider(id);
  if (!provider) return { status: 400, error: '会话 ID 无效' };
  const conflict = { status: 409, error: '会话记录已变更或存在同名副本，请刷新列表并检查记录' };
  let dirs;
  try { dirs = transcriptDirs(provider); } catch { return conflict; }
  let found;
  for (const dir of dirs) {
    const file = path.join(dir, nativeId(id) + '.jsonl');
    let st;
    try { st = fs.lstatSync(file); } catch (err) {
      if (err.code === 'ENOENT') continue;
      return conflict;
    }
    if (found || !st.isFile() || !st.size) return conflict;
    const key = recordKey(file, st);
    if (expectedKey != null && key !== expectedKey) return conflict;
    const meta = parseTranscriptMeta(file, st);
    if (meta.sessionId !== id) return conflict;
    found = { id, provider, file, st, recordKey: key, cwd: meta.cwd };
  }
  return found || { status: 404, error: '找不到该会话记录' };
}

// 只写入自己创建的转录。已有记录被替换或删除时不能重新创建、追加到别的会话。
function appendWebRecords(id, expectedKey, records) {
  const provider = sessionProvider(id);
  if (!provider || provider === 'claude') throw new Error('CLI 会话 ID 无效');
  const dir = webDirs[provider];
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('会话路径不是目录');
  const file = path.join(dir, nativeId(id) + '.jsonl');
  const flags = fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0)
    | (expectedKey ? fs.constants.O_APPEND : fs.constants.O_CREAT | fs.constants.O_EXCL);
  const fd = fs.openSync(file, flags, 0o600);
  try {
    const st = fs.fstatSync(fd);
    const key = recordKey(file, st);
    if (!st.isFile() || (expectedKey && expectedKey !== key)) throw new Error('会话记录已变更');
    const timestamp = new Date().toISOString();
    fs.writeFileSync(fd, records.map(r => JSON.stringify({ timestamp, ...r, sessionId: id }) + '\n').join(''));
    return key;
  } finally { fs.closeSync(fd); }
}

function readSession({ id, provider, file, recordKey }) {
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const detail = parseTranscriptDetail(raw.split(/\r?\n/));
  return {
    id, provider, recordKey,
    cwd: detail.cwd,
    model: detail.model,
    effort: detail.effort,
    contextTokens: detail.contextTokens,
    contextWindow: detail.contextWindow,
    items: detail.items,
  };
}

/** 自定义重命名会话（空字符串表示清除自定义标题，恢复自动标题） */
function renameSession({ id: sessionId }, rawTitle) {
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
function deleteSessionFile({ id: sessionId, file }) {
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

module.exports = {
  scanSessions, resolveTranscript, readSession, renameSession, deleteSessionFile, watchTranscripts,
  listTranscriptFiles, loadCustomTitles, readTextTranscript,
  sessionProvider, nativeId, validNativeId, appendWebRecords,
};
