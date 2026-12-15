'use strict';
/* 实时通道：服务端 → 浏览器的事件推送（WebSocket）。
 * 两类通道：每个 chat 一条（chat.clients），外加全局列表刷新通道（globalClients）。
 * 消息格式与旧 SSE 版一致：JSON 文本帧 { k: kind, ...data }，前端无需改协议解析。
 *
 * 为什么从 SSE 换成 WebSocket：Cloudflare 快速隧道会缓冲 text/event-stream
 * （一个字节都到不了），而 WebSocket 在所有隧道/代理下都能实时双向走通。 */

/** 所有页面共用的列表刷新通道（与具体 chat 无关） */
const globalClients = new Set();

/** 向某个 chat 的所有客户端广播事件 */
function sseSend(chat, kind, data, excludePage) {
  let payload;
  for (const ws of chat.clients) {
    if (excludePage && ws.pageId === excludePage) continue;
    // 单端发送大图时无需再次序列化整条消息。
    payload ??= JSON.stringify({ k: kind, ...data });
    try { ws.send(payload); } catch { chat.clients.delete(ws); }
  }
}

/** 标记变更只需刷新列表，其他事件仍按原有逻辑同步正文。 */
function broadcastSessionsChanged({ listOnly = false } = {}) {
  const payload = JSON.stringify({ k: 'sessions-changed', ...(listOnly && { listOnly: true }) });
  for (const ws of globalClients) {
    try { ws.send(payload); } catch { globalClients.delete(ws); }
  }
}

/** 注册一个 WS 连接到指定通道；15s ping 保活（隧道/代理会清理静默连接） */
function attach(ws, clients) {
  clients.add(ws);
  const hb = setInterval(() => { try { ws.ping(); } catch { /* ignore */ } }, 15000);
  ws.on('close', () => { clearInterval(hb); clients.delete(ws); });
  ws.on('error', () => { try { ws.close(); } catch { /* ignore */ } });
}

module.exports = { globalClients, sseSend, broadcastSessionsChanged, attach };
