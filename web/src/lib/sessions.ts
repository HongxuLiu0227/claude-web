/* 会话列表 / 历史会话打开与增量刷新 / 持久化。对应旧 app.js 的会话列表分区。 */
import { api } from './api';
import { getState, LS, nextKey, setState } from './store';
import type { Msg, SessionMeta } from './types';
import { closeChatSSE, connectChatSSE } from './stream';

export function setHint(text: string, isErr = false) {
  setState({ hint: { text, isErr } });
}

export function persist() {
  const s = getState();
  LS.set('current', {
    chatId: s.chatId,
    cwd: s.cwd,
    sessionId: s.sessionId,
    mode: s.mode,
    model: s.settings.model,
    extra: s.settings.extra,
  });
}

let refreshTimer: ReturnType<typeof setTimeout> | null = null;
export function scheduleRefreshSessions() {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void loadSessions();
  }, 800);
}

export async function loadSessions() {
  try {
    const j = await api<{ sessions: SessionMeta[] }>('/api/sessions');
    setState({ sessions: j.sessions || [], sessionsLoaded: true });
  } catch (e) {
    setState({ sessionsLoaded: true });
    setHint('读取会话列表失败：' + (e as Error).message, true);
  }
}

/* 历史会话内容指纹：条目数 + 最后一条的大小（流式期间同一条目会长大） */
function historySig(items: unknown[]): string {
  const n = items.length;
  return n + ':' + (n ? JSON.stringify(items[n - 1]).length : 0);
}

interface SessionData {
  id: string;
  cwd: string;
  model?: string | null;
  contextTokens?: number;
  items: Array<Omit<Msg, 'key'>>;
}

function assignKeys(items: Array<Omit<Msg, 'key'>>): Msg[] {
  return items.map((m) => ({ ...m, key: nextKey() }));
}

let openSeq = 0;

export async function openSession(s: { id: string; cwd?: string }) {
  const st = getState();
  if (st.status === 'running' && !confirm('当前还有回复在进行，切换后原对话仍在后台跑。确定切换？')) return;
  const seq = ++openSeq;
  setHint('读取会话…');
  try {
    const data = await api<SessionData>('/api/session?id=' + encodeURIComponent(s.id));
    if (seq !== openSeq) return;
    const items = data.items || [];
    closeChatSSE();
    setState({
      chatId: 's:' + s.id,
      sessionId: s.id,
      cwd: data.cwd || s.cwd || '',
      modelId: data.model || '',
      cost: 0,
      contextTokens: typeof data.contextTokens === 'number' ? data.contextTokens : 0,
      contextWindow: 0,
      status: 'idle',
      procAlive: false,
      runningInfo: null,
      modeUserSet: false, // 切换会话：跟随该会话进程的实际配置（下次 state 广播同步）
      messages: assignKeys(items),
      histSig: historySig(items),
      hint: { text: '', isErr: false },
      sidebarOpen: false,
    });
    persist();
    // 主动连上该会话事件流，切回运行中会话或多标签页查看时立即同步状态与流式输出
    void connectChatSSE();
  } catch (e) {
    if (seq !== openSeq) return;
    setHint('读取会话失败（记录可能已被清理）：' + (e as Error).message, true);
    setState({ messages: [] });
  }
}

/* 正在查看的历史会话在外部有更新（比如终端里的 claude 还在聊这个会话）时重新拉取。
 * 前缀合并：只有变化的部分重新分配 key，保留前缀条目身份 → 滚动位置天然保持。 */
export async function reloadOpenSession() {
  const st = getState();
  if (!st.sessionId || !st.chatId.startsWith('s:')) return;
  if (st.status === 'running' || st.status === 'starting') return;
  try {
    const data = await api<SessionData>('/api/session?id=' + encodeURIComponent(st.sessionId));
    const items = data.items || [];
    const sig = historySig(items);
    if (sig === st.histSig) return;
    const old = st.messages;
    let i = 0;
    const strip = (m: Omit<Msg, 'key'> & { key?: number }) => {
      const { key: _k, ...rest } = m;
      return JSON.stringify(rest);
    };
    while (i < old.length && i < items.length && strip(old[i]) === strip(items[i])) i++;
    setState({
      histSig: sig,
      contextTokens: typeof data.contextTokens === 'number' ? data.contextTokens : st.contextTokens,
      messages: [...old.slice(0, i), ...assignKeys(items.slice(i))],
    });
  } catch { /* 网络抖动就等下一次通知 */ }
}

/* 新建对话 */
export function recentCwds(): string[] {
  const st = getState();
  const fromSessions = st.sessions.map((s) => s.cwd);
  const saved = LS.get<string[]>('recentCwds', []);
  return [...new Set([...fromSessions, ...saved])].filter(Boolean).slice(0, 10);
}

export function startNewChat(cwdRaw: string) {
  const cwd = cwdRaw.trim().replace(/^["']|["']$/g, '');
  if (!cwd) return;
  openSeq++;
  const list = [cwd, ...LS.get<string[]>('recentCwds', []).filter((c) => c !== cwd)].slice(0, 12);
  LS.set('recentCwds', list);
  closeChatSSE();
  setState({
    chatId: 'n:' + Math.random().toString(36).slice(2, 10),
    cwd,
    sessionId: null,
    cost: 0,
    contextTokens: 0,
    contextWindow: 0,
    status: 'idle',
    procAlive: false,
    runningInfo: null,
    mode: getState().settings.defPerm || 'bypassPermissions',
    modeUserSet: false, // 新对话先用本地默认值；进程启动后再同步实际配置
    messages: [],
    histSig: '',
    newChatOpen: false,
    hint: { text: '', isErr: false },
  });
  persist();
}

/* 重命名会话（空字符串恢复自动标题） */
export async function renameSession(id: string, title: string) {
  const clean = title.trim();
  try {
    await api('/api/session/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, title: clean }),
    });
    await loadSessions();
  } catch (e) {
    setHint('重命名失败：' + (e as Error).message, true);
  }
}

/* 删除历史会话（若当前正打开该会话则清空视图回到欢迎页） */
export async function deleteSession(id: string) {
  try {
    await api('/api/session/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    const st = getState();
    const isCurrent = st.sessionId === id || st.chatId === 's:' + id;
    if (isCurrent) {
      openSeq++;
      closeChatSSE();
      setState({
        chatId: '',
        sessionId: null,
        cost: 0,
        contextTokens: 0,
        contextWindow: 0,
        status: 'idle',
        procAlive: false,
        runningInfo: null,
        messages: [],
        histSig: '',
        sessions: st.sessions.filter((s) => s.id !== id),
        hint: { text: '会话已删除', isErr: false },
      });
      persist();
    } else {
      setState({
        sessions: st.sessions.filter((s) => s.id !== id),
        hint: { text: '会话已删除', isErr: false },
      });
    }
    void loadSessions();
  } catch (e) {
    setHint('删除会话失败：' + (e as Error).message, true);
  }
}
