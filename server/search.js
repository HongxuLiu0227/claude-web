'use strict';
/* 全文解析放在独立线程，避免同步读转录和 JSON.parse 卡住聊天与 WS 心跳。
 * 多个页面复用一个线程。取消的请求也计入上限，直至线程确认停止。 */
const { Worker } = require('node:worker_threads');

let worker;
let idleTimer;
let seq = 0;
const pending = new Map();

function startWorker() {
  const w = new Worker(require.resolve('./search-worker'));
  w.on('message', ({ id, result }) => {
    const res = pending.get(id);
    pending.delete(id);
    if (res && !res.destroyed) {
      if (result) res.json(result);
      else res.status(500).json({ error: '搜索失败，请检查会话目录和收藏标记后重试' });
    }
    if (!pending.size) {
      idleTimer = setTimeout(() => {
        worker = null;
        void w.terminate();
      }, 60_000);
      idleTimer.unref();
    }
  });
  w.on('error', () => { /* exit 统一收尾，不记录可能含消息正文的异常 */ });
  w.once('exit', () => {
    if (worker !== w) return;
    worker = null;
    clearTimeout(idleTimer);
    for (const res of pending.values()) {
      if (!res.destroyed) res.status(503).json({ error: '搜索中断，请重试' });
    }
    pending.clear();
  });
  return w;
}

function searchMessages(req, res) {
  res.set('Cache-Control', 'no-store');
  const { query, favoritesOnly = false, offset = 0 } = req.body || {};
  const term = typeof query === 'string' ? query.trim() : '';
  if (!term || term.length > 120 || typeof favoritesOnly !== 'boolean'
      || !Number.isSafeInteger(offset) || offset < 0) {
    return res.status(400).json({ error: '请输入 1 到 120 个字符，并检查筛选和分页参数' });
  }
  if (pending.size >= 8) return res.status(503).json({ error: '搜索较多，请稍后重试' });
  clearTimeout(idleTimer);
  const id = ++seq;
  const cancelled = new Int32Array(new SharedArrayBuffer(4));
  res.once('close', () => Atomics.store(cancelled, 0, 1));
  try {
    worker ??= startWorker();
    worker.postMessage({ id, term, favoritesOnly, offset, cancelled });
    pending.set(id, res);
  } catch {
    res.status(503).json({ error: '无法启动搜索，请重试' });
  }
}

module.exports = { searchMessages };
