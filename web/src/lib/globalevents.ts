/* 全局 WS 通道：转录目录变化 → 刷新侧边栏 + 打开的历史会话 */
import { wsUrl } from './api';
import { useStore } from './store';
import { loadSessions, reloadOpenSession, scheduleRefreshSessions } from './sessions';

export function connectGlobalEvents() {
  let ws: WebSocket | null = null;
  let closed = false;
  let connectedOnce = false;

  const connect = () => {
    if (closed) return;
    ws = new WebSocket(wsUrl('/api/sessions/events'));
    ws.onopen = () => {
      if (connectedOnce) void loadSessions(); // 补齐离线期间在其他设备改动的标记
      connectedOnce = true;
    };
    ws.onmessage = (ev) => {
      try {
        const m = JSON.parse(String(ev.data)) as { k?: string; listOnly?: boolean };
        if (m.k === 'sessions-changed') {
          scheduleRefreshSessions();
          if (!m.listOnly) void reloadOpenSession();
        }
      } catch { /* ignore */ }
    };
    ws.onclose = () => {
      ws = null;
      // 登录后由 App 重建列表连接。
      if (!closed && !useStore.getState().loginRequired) setTimeout(connect, 2000);
    };
  };
  connect();

  return {
    close() {
      closed = true;
      try { if (ws) ws.close(); } catch { /* ignore */ }
    },
  };
}
