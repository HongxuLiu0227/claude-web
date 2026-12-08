/* 全局 WS 通道：转录目录变化 → 刷新侧边栏 + 打开的历史会话 */
import { wsUrl } from './api';
import { reloadOpenSession, scheduleRefreshSessions } from './sessions';

export function connectGlobalEvents() {
  let ws: WebSocket | null = null;
  let closed = false;

  const connect = () => {
    if (closed) return;
    ws = new WebSocket(wsUrl('/api/sessions/events'));
    ws.onmessage = (ev) => {
      try {
        const m = JSON.parse(String(ev.data)) as { k?: string };
        if (m.k === 'sessions-changed') {
          scheduleRefreshSessions();
          void reloadOpenSession();
        }
      } catch { /* ignore */ }
    };
    ws.onclose = () => {
      ws = null;
      if (!closed) setTimeout(connect, 2000); // 断线自动重连（原 EventSource 自带，WS 需手动）
    };
  };
  connect();

  return {
    close() {
      closed = true;
      try { ws && ws.close(); } catch { /* ignore */ }
    },
  };
}
