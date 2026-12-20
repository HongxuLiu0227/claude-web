/* 会话列表 / 历史会话打开与增量刷新 / 持久化。对应旧 app.js 的会话列表分区。 */
import { api, ApiError } from './api';
import { getState, LS, nextKey, setState, settingsFor } from './store';
import type { MessageHit, Msg, Provider, SessionMeta } from './types';
import { closeChatSSE, connectChatSSE } from './stream';

export function setHint(text: string, isErr = false) {
  setState({ hint: { text, isErr } });
}

export function persist() {
  const s = getState();
  LS.set('current', {
    provider: s.provider,
    chatId: s.chatId,
    cwd: s.cwd,
    sessionId: s.sessionId,
    pendingApproval: s.approvals.length > 0 || undefined,
    recordKey: s.recordKey,
    mode: s.mode,
    model: s.settings.model,
    effort: s.settings.effort,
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

let listSeq = 0;

export async function loadSessions() {
  const seq = ++listSeq;
  try {
    const j = await api<{ sessions: SessionMeta[] }>('/api/sessions');
    if (seq !== listSeq) return;
    setState({ sessions: j.sessions || [], sessionsLoaded: true });
  } catch (e) {
    if (seq !== listSeq) return;
    setState({ sessionsLoaded: true });
    setHint('读取会话列表失败：' + (e as Error).message, true);
  }
}

type FlagChange = { pinned: boolean } | { favorite: boolean };

export async function setSessionFlag({ id, recordKey }: SessionMeta, change: FlagChange) {
  const result = await api<{ pinnedAt: number | null; favorite: boolean }>('/api/session/flags', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, recordKey, ...change }),
    signal: AbortSignal.timeout(15000),
  });
  // 只改本次保存的字段。比这次操作更早发出的列表请求不能再覆盖它。
  listSeq++;
  const patch = 'pinned' in change ? { pinnedAt: result.pinnedAt } : { favorite: result.favorite };
  setState({
    sessions: getState().sessions.map(s => s.recordKey === recordKey && s.id === id && !s.conflict
      ? { ...s, ...patch } : s),
  });
  scheduleRefreshSessions();
}

/* 历史会话内容指纹：条目数 + 最后一条的大小（流式期间同一条目会长大） */
function historySig(items: unknown[]): string {
  const n = items.length;
  return n + ':' + (n ? JSON.stringify(items[n - 1]).length : 0);
}

interface SessionData {
  provider?: Provider;
  id: string;
  recordKey?: string;
  cwd: string;
  model?: string | null;
  effort?: string | null;
  contextTokens?: number;
  contextWindow?: number;
  items: Array<Omit<Msg, 'key'>>;
}

function assignKeys(items: Array<Omit<Msg, 'key'>>): Msg[] {
  return items.map((m) => ({ ...m, key: nextKey() }));
}

let openSeq = 0;
let reloadSeq = 0;

function sessionUrl(id: string, recordKey?: string) {
  return '/api/session?id=' + encodeURIComponent(id) + (recordKey ? '&recordKey=' + encodeURIComponent(recordKey) : '');
}

function matchesHit(item: Omit<Msg, 'key'> | undefined, hit: MessageHit) {
  if (!item || item.role !== hit.role || (typeof item.ts === 'string' ? item.ts : null) !== hit.ts) return false;
  // 原地改写文件时，旧下标处可能恰巧有相同的短关键词。也核对搜索时显示的上下文。
  const fragment = hit.before.replace(/^…/, '') + hit.match + hit.after.replace(/…$/, '');
  return item.blocks?.some(b => b?.type === 'text' && typeof b.text === 'string' && b.text.includes(fragment));
}

// 搜索结果和普通会话共用打开序号，较早的异步请求不能把页面切回旧结果。
type SessionRef = { id: string; cwd?: string; recordKey?: string; pendingChatId?: string; restoreMode?: string };
export async function openSession(s: SessionRef | MessageHit, signal?: AbortSignal) {
  const hit = 'match' in s ? s : undefined;
  const st = getState();
  const same = hit && st.sessionId === s.id && (!st.recordKey || st.recordKey === s.recordKey);
  if (!same && (st.status === 'running' || st.status === 'starting')
    && !confirm('当前还有回复在进行，切换后原对话仍在后台跑。确定切换？')) return;
  const seq = ++openSeq;
  if (!hit) setHint('读取会话…');
  try {
    const data = await api<SessionData>(sessionUrl(s.id, s.recordKey), { signal });
    if (seq !== openSeq || signal?.aborted) return;
    const items = data.items || [];
    if (hit && (data.recordKey !== hit.recordKey || !matchesHit(items[hit.index], hit))) {
      throw new Error('这条消息已变更，请刷新搜索结果。');
    }
    // 不断开当前会话的实时连接，也不改变新对话的本地 chatId 和草稿。
    if (same) {
      const now = getState();
      const current = now.messages[hit.index];
      const reuse = matchesHit(current, hit);
      if (!reuse && (now.status === 'running' || now.status === 'starting' || now.messages !== st.messages)) {
        throw new Error('当前对话还在更新，请等本轮结束后再定位。');
      }
      const messages = reuse ? now.messages : assignKeys(items);
      setState({
        ...(!reuse && { messages, histSig: historySig(items) }),
        searchTarget: { key: messages[hit.index].key, match: hit.match, jump: seq },
        sidebarOpen: false, hint: { text: '', isErr: false },
      });
      return;
    }
    const messages = assignKeys(items);
    closeChatSSE();
    const provider = data.provider ?? 'claude';
    const { boot } = getState();
    const settings = settingsFor(boot, provider);
    const saved = 'restoreMode' in s && s.restoreMode;
    setState({
      provider, settings,
      chatId: 's:' + s.id,
      sessionId: s.id,
      recordKey: data.recordKey,
      cwd: data.cwd || s.cwd || '',
      modelId: data.model || '',
      activeEffort: data.effort || '',
      cost: 0,
      contextTokens: typeof data.contextTokens === 'number' ? data.contextTokens : 0,
      contextWindow: data.contextWindow || 0,
      status: 'idle',
      procAlive: false,
      runningInfo: null,
      mode: !boot?.remoteCap && saved ? saved : settings.defPerm,
      modeUserSet: false, // 切换会话：跟随该会话进程的实际配置（下次 state 广播同步）
      messages,
      searchTarget: hit ? { key: messages[hit.index].key, match: hit.match, jump: seq } : undefined,
      histSig: historySig(items),
      hint: { text: '', isErr: false },
      sidebarOpen: false,
    });
    persist();
    // 主动连上该会话事件流，切回运行中会话或多标签页查看时立即同步状态与流式输出
    void connectChatSSE();
  } catch (e) {
    if (seq !== openSeq || signal?.aborted) return;
    if (hit) return (e as Error).message;
    // 刷新时，首轮审批可能早于首次转录落盘。仅按原临时编号订阅，等后台重新确认身份和请求。
    if (e instanceof ApiError && e.status === 404 && !s.recordKey && 'pendingChatId' in s
      && s.pendingChatId?.startsWith('n:') && !getState().chatId) {
      setState({ chatId: s.pendingChatId, cwd: s.cwd || '' });
      void connectChatSSE();
      return;
    }
    setHint('读取会话失败（记录可能已被清理）：' + (e as Error).message, true);
  }
}

/* 正在查看的历史会话在外部有更新（比如终端里的 claude 还在聊这个会话）时重新拉取。
 * 前缀合并：只有变化的部分重新分配 key，保留前缀条目身份 → 滚动位置天然保持。 */
export async function reloadOpenSession(recover = false) {
  const st = getState();
  // 重连时，新建页也需要用已取得的正式 ID 补齐离线时的消息。
  if (!st.sessionId || (!recover && !st.chatId.startsWith('s:'))) return;
  if (st.status === 'running' || st.status === 'starting') return;
  const view = openSeq;
  const seq = ++reloadSeq;
  try {
    const data = await api<SessionData>(sessionUrl(st.sessionId, st.recordKey));
    // 即便切回同一个 ID，也不能用旧请求覆盖刚打开的页面或新一轮的消息。
    const current = getState();
    if (view !== openSeq || seq !== reloadSeq || current.chatId !== st.chatId
      || current.sessionId !== st.sessionId || current.messages !== st.messages
      || current.status === 'running' || current.status === 'starting') return;
    const items = data.items || [];
    const sig = historySig(items);
    // 转录可能落后于运行中的进程；优先使用实时配置。
    if (!current.procAlive && current.modelId === st.modelId && current.activeEffort === st.activeEffort) {
      const modelId = data.model || current.modelId;
      const activeEffort = data.effort ?? current.activeEffort;
      if (modelId !== current.modelId || activeEffort !== current.activeEffort) setState({ modelId, activeEffort });
    }
    if (!items.length || (!recover && sig === st.histSig)) return;
    const old = st.messages;
    let i = 0;
    const strip = (m: Omit<Msg, 'key'> & { key?: number }) => {
      const { key: _k, ...rest } = m;
      return JSON.stringify(rest);
    };
    while (i < old.length && i < items.length && strip(old[i]) === strip(items[i])) i++;
    // 未发送的消息单独保存在 sendIssues；这里仅保留本地错误提示。
    const savedErrors = new Set(items.slice(i).filter(m => m.role === 'system' && m.isError).map(m => m.text));
    const local = old.slice(i).filter(m => m.role === 'system' && m.isError && !m.ts && !savedErrors.has(m.text));
    setState({
      histSig: sig,
      recordKey: data.recordKey ?? st.recordKey,
      contextTokens: typeof data.contextTokens === 'number' ? data.contextTokens : st.contextTokens,
      contextWindow: data.contextWindow || st.contextWindow,
      messages: [...old.slice(0, i), ...assignKeys(items.slice(i)), ...local],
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

export function startNewChat(cwd: string, provider: Provider) {
  if (!cwd) return;
  openSeq++;
  const list = [cwd, ...LS.get<string[]>('recentCwds', []).filter((c) => c !== cwd)].slice(0, 12);
  LS.set('recentCwds', list);
  closeChatSSE();
  const chatId = 'n:' + Math.random().toString(36).slice(2, 10);
  const st = getState();
  // 欢迎页允许先写后选目录，只转移无会话的草稿，仍由用户主动发送。
  const welcomeDraft = !st.chatId && st.drafts[''];
  const settings = settingsFor(st.boot, provider);
  setState({
    chatId, provider, settings, modelId: '', activeEffort: '',
    ...(welcomeDraft && { drafts: { ...st.drafts, '': '', [chatId]: welcomeDraft } }),
    cwd,
    sessionId: null,
    recordKey: undefined,
    cost: 0,
    contextTokens: 0,
    contextWindow: 0,
    status: 'idle',
    procAlive: false,
    runningInfo: null,
    mode: settings.defPerm,
    modeUserSet: false, // 新对话先用本地默认值；进程启动后再同步实际配置
    messages: [],
    searchTarget: undefined,
    histSig: '',
    newChatOpen: false,
    sidebarOpen: false,
    hint: { text: '', isErr: false },
  });
  persist();
}

/* 重命名会话（空字符串恢复自动标题） */
export async function renameSession({ id, recordKey }: SessionMeta, title: string) {
  const clean = title.trim();
  try {
    await api('/api/session/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, recordKey, title: clean }),
    });
    await loadSessions();
  } catch (e) {
    setHint('重命名失败：' + (e as Error).message, true);
  }
}

// 本页删除和其他设备删除均返回欢迎页，避免旧页面自动重连到已删除的会话。
export function clearDeletedSession(id: string) {
  const st = getState();
  const sessions = st.sessions.filter((s) => s.id !== id);
  const sendIssues = st.sendIssues.filter(m => m.sessionId !== id && m.chatId !== 's:' + id);
  if (st.sessionId !== id && st.chatId !== 's:' + id) {
    setState({ sessions, sendIssues });
    return;
  }
  openSeq++;
  closeChatSSE();
  setState({
    chatId: '', cwd: '', sessionId: null, recordKey: undefined, modelId: '', activeEffort: '',
    cost: 0, contextTokens: 0, contextWindow: 0, status: 'idle', procAlive: false,
    runningInfo: null, messages: [], searchTarget: undefined, histSig: '', sessions, sendIssues,
    hint: { text: '会话已删除', isErr: false },
  });
  persist();
}

export async function deleteSession({ id, recordKey }: SessionMeta) {
  try {
    await api('/api/session/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, recordKey }),
    });
    clearDeletedSession(id);
    void loadSessions();
  } catch (e) {
    setHint('删除会话失败：' + (e as Error).message, true);
  }
}
