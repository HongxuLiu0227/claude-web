'use strict';
/* 会话记录：直接读 Claude 自己写的 ~/.claude/projects/**.jsonl，
 * 做历史列表（带 mtime 缓存）、单会话回放解析、以及 fs.watch 变更监听。 */
const fs = require('fs');
const path = require('path');
const { PROJECTS_DIR } = require('./config');
const { broadcastSessionsChanged } = require('./channel');

const scanCache = new Map(); // file -> { mtimeMs, size, meta }

function exists(p) { try { fs.accessSync(p); return true; } catch { return false; } }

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

/** 解析单个转录文件，抽出列表页需要的元信息（带 mtime/size 缓存） */
function parseTranscriptMeta(file, st) {
  const cached = scanCache.get(file);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.meta;

  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { raw = ''; }

  const meta = { sessionId: null, cwd: null, title: null, model: null, msgs: 0, firstUser: null };
  for (const line of raw.split(/\r?\n/)) {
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
    }
  }
  if (!meta.sessionId) meta.sessionId = path.basename(file, '.jsonl');
  meta.file = file;
  scanCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, meta });
  return meta;
}

/** 列出所有项目下的会话（按更新时间倒序） */
function scanSessions() {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true }); } catch { return out; }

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
      const meta = parseTranscriptMeta(file, st);
      out.push({
        id: meta.sessionId,
        cwd: meta.cwd || '',
        title: meta.title || meta.firstUser || '(无标题)',
        mtime: st.mtimeMs,
        size: st.size,
        msgs: meta.msgs,
        model: meta.model,
      });
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

/** 把转录行规整成前端能直接渲染的条目 */
function normalizeTranscript(raw) {
  const items = [];
  const toolIndex = new Map();
  let lastAssistantId = null;

  for (const line of raw.split(/\r?\n/)) {
    if (!line || line[0] !== '{') continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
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

      const texts = [];
      for (const b of content) {
        if (!b) continue;
        if (b.type === 'tool_result') {
          const blk = toolIndex.get(b.tool_use_id);
          const text = contentToText(b.content);
          if (blk) { blk.result = text; blk.isError = !!b.is_error; }
          else if (text.trim()) items.push({ role: 'system', text: '工具输出：' + text.slice(0, 400) });
        } else if (b.type === 'text') {
          if (b.text && b.text.trim()) texts.push(b.text);
        }
      }
      if (texts.length) {
        items.push({ role: 'user', blocks: [{ type: 'text', text: texts.join('\n\n') }], ts });
        lastAssistantId = null;
      }
      continue;
    }

    if (o.type === 'assistant') {
      const msg = o.message;
      if (!msg || !Array.isArray(msg.content)) continue;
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
      if (o.subtype === 'compact_boundary') items.push({ role: 'system', text: '（上下文已压缩）' });
      else if (o.subtype === 'error' && o.message) items.push({ role: 'system', text: String(o.message) });
    }
  }

  return items.filter((it) => it.role !== 'assistant' || it.blocks.length);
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
  let cwd = '';
  for (const line of raw.split(/\r?\n/)) {
    if (!line) continue;
    try { const o = JSON.parse(line); if (o.cwd) { cwd = o.cwd; break; } } catch { /* ignore */ }
  }
  return { id: sessionId, cwd, items: normalizeTranscript(raw) };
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

module.exports = { scanSessions, readSession, watchTranscripts };
