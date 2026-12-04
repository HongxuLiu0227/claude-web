/* 全局 SSE 通道：转录目录变化 → 刷新侧边栏 + 打开的历史会话 */
import { sseUrl } from './api';
import { reloadOpenSession, scheduleRefreshSessions } from './sessions';

export function connectGlobalEvents() {
  const es = new EventSource(sseUrl('/api/sessions/events'));
  es.onmessage = (ev) => {
    try {
      const m = JSON.parse(ev.data) as { k?: string };
      if (m.k === 'sessions-changed') {
        scheduleRefreshSessions();
        void reloadOpenSession();
      }
    } catch { /* ignore */ }
  };
  // EventSource 自带断线自动重连
  return es;
}
