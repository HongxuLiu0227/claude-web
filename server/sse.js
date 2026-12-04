'use strict';
/* SSE 客户端管理：每会话一条通道（chat.clients），外加全局列表刷新通道 */

/** 所有页面共用的列表刷新通道（与具体 chat 无关） */
const globalClients = new Set();

function sseWrite(res, kind, data) {
  res.write(`data: ${JSON.stringify({ k: kind, ...data })}\n\n`);
}

/** 向某个 chat 的所有 SSE 客户端广播事件 */
function sseSend(chat, kind, data) {
  for (const res of chat.clients) {
    try { sseWrite(res, kind, data); } catch { chat.clients.delete(res); }
  }
}

/** 通知所有页面：转录目录有变化，该刷新会话列表了 */
function broadcastSessionsChanged() {
  for (const res of globalClients) {
    try { res.write('data: {"k":"sessions-changed"}\n\n'); } catch { globalClients.delete(res); }
  }
}

/** SSE 响应头 + 首帧注释；故意不用压缩中间件，避免缓冲破坏流式推送 */
function sseHeaders(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
}

/** 15 秒心跳，返回定时器；调用方在 req close 时 clearInterval */
function heartbeat(res) {
  return setInterval(() => { try { res.write(': hb\n\n'); } catch { /* ignore */ } }, 15000);
}

module.exports = { globalClients, sseSend, broadcastSessionsChanged, sseHeaders, heartbeat };
