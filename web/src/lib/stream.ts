/* 单个 chat 的 WebSocket 事件流 + 流式块组装。移植自旧 app.js 的流式渲染分区。
 * 要点：
 *  - text 块 done=false 期间按纯文本渲染（便宜），stop 时才 markdown 重渲染
 *  - assistant 完整快照（absorb）与流式 delta 并存：按「相同或前缀」合并复用，防止重复
 *  - parent_tool_use_id 非空的子 agent（Task）消息不进主界面
 *  - tool_result 按 tool_use_id 回写卡片（toolBlocks 全局索引，跨回合有效）
 */
import { api, ApiError, wsUrl } from './api';
import { getState, nextKey, setState } from './store';
import type { Block, Delivery, ImageAttachment, Msg, SendIssue } from './types';
import { belongsTo, checkDelivery, ownsDraft, rejectDelivery, rememberSession, updateEpoch, userMessage } from './delivery';
import { clearDeletedSession, persist, reloadOpenSession, scheduleRefreshSessions, setHint } from './sessions';

/* 当前流式回合的元数据（高频变化，不进 store；渲染数据按帧合批快照，仅脏块换新引用） */
interface TurnMeta {
  msgKey: number; // messages 里对应 assistant 条目的 key
  blocks: Block[]; // 内部可变工作数组（t.map / toolBlocks 指向这里）
  snapshots: Block[]; // 推给 React 的不可变块快照（未变更块保持引用稳定，供 memo 跳过重渲染）
  dirty: Set<number>; // 自上次 flush 以来发生变更的 block 下标
  msgId: string | null;
  msgStartIndex: number;
  map: Map<number, Block>; // content_block index → block
  thinkingTokens: number;
  baseInputTokens: number; // 本条 message_start 的输入（含缓存）token 数
}

let turn: TurnMeta | null = null;
let pushRaf: number | null = null;
/* tool_use id → block，跨回合全局有效（对应旧 state.toolBlocks） */
type ToolBlock = Extract<Block, { type: 'tool_use' }>;
const toolBlocks = new Map<string, ToolBlock>();

let es: WebSocket | null = null;
let esChatId = '';
// 每个页面独立标识，用于去掉自己发送的消息回显。不同标签页不能共享它。
const pageId = crypto.getRandomValues(new Uint32Array(4)).join('-');
let activitySeq = 0;

function cancelScheduledPush() {
  if (pushRaf !== null) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(pushRaf);
    else clearTimeout(pushRaf);
    pushRaf = null;
  }
}

export function closeChatSSE(keepTurn = false) {
  if (getState().approvals.length) setState({ approvals: [] });
  if (es) {
    try { es.close(); } catch { /* ignore */ }
    es = null;
    esChatId = '';
  }
  /* 同一 chat 的断线重连要保留回合状态：否则重连后的 content_block_delta
   * 会新建一个 turn，把同一回复拆成两个气泡。切换会话时才真正清空。 */
  if (!keepTurn) {
    cancelScheduledPush();
    turn = null;
    toolBlocks.clear();
  }
}

function markDirty(t: TurnMeta, b: Block) {
  const idx = t.blocks.indexOf(b);
  if (idx >= 0) t.dirty.add(idx);
}

/* ---- 渲染推送：只对脏块生成新对象引用，未变更块保持原引用 ---- */
function flushPush(t: TurnMeta) {
  cancelScheduledPush();
  if (!t.dirty.size && t.snapshots.length === t.blocks.length) return;
  for (const idx of t.dirty) {
    if (idx < t.blocks.length) t.snapshots[idx] = { ...t.blocks[idx] };
  }
  t.dirty.clear();
  setState({
    messages: getState().messages.map((m) =>
      m.key === t.msgKey ? { ...m, blocks: [...t.snapshots] } : m),
  });
}

/* 高频 delta 走 rAF 合批（每帧最多推送一次），避免逐字符触发整条消息重渲染 */
function schedulePush(t: TurnMeta) {
  if (pushRaf !== null) return;
  const run = () => {
    pushRaf = null;
    if (turn === t) flushPush(t);
  };
  pushRaf = typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame(run)
    : (setTimeout(run, 16) as unknown as number);
}

function calcUsageTokens(u: unknown): number {
  if (!u || typeof u !== 'object') return 0;
  const o = u as Record<string, unknown>;
  return (Number(o.input_tokens) || 0)
    + (Number(o.cache_creation_input_tokens) || 0)
    + (Number(o.cache_read_input_tokens) || 0)
    + (Number(o.output_tokens) || 0);
}

function ensureTurn(): TurnMeta {
  if (turn) return turn;
  const msg: Msg = { key: nextKey(), role: 'assistant', blocks: [] };
  setState({
    messages: [...getState().messages, msg],
    runningInfo: { startedAt: Date.now(), thinkingTokens: 0 },
  });
  turn = {
    msgKey: msg.key,
    blocks: [],
    snapshots: [],
    dirty: new Set(),
    msgId: null,
    msgStartIndex: 0,
    map: new Map(),
    thinkingTokens: 0,
    baseInputTokens: 0,
  };
  return turn;
}

function newBlock(t: TurnMeta, index: number, type: string, seed?: Record<string, unknown>): Block {
  let b: Block;
  if (type === 'thinking') {
    b = { type: 'thinking', text: (seed?.thinking as string) || '' };
  } else if (type === 'tool_use') {
    b = {
      type: 'tool_use',
      id: (seed?.id as string) || null,
      name: (seed?.name as string) || '',
      json: '',
      input: seed?.input,
    };
    if (b.id) toolBlocks.set(b.id, b);
  } else {
    b = { type: 'text', text: (seed?.text as string) || '', done: false };
  }
  t.blocks.push(b);
  t.map.set(index, b);
  markDirty(t, b);
  flushPush(t);
  return b;
}

function finalizeBlock(t: TurnMeta, b: Block) {
  if (b.type === 'text') {
    if (b.done !== true) {
      b.done = true;
      markDirty(t, b);
    }
  } else if (b.type === 'tool_use') {
    if (b.json) {
      try { b.input = JSON.parse(b.json); } catch { b.input = b.json; }
      b.json = '';
      markDirty(t, b);
    }
  }
}

/* 完整 assistant message 与流式 delta 并存：相同或前缀匹配就复用已有块 */
function findOrCreateBlock(t: TurnMeta, type: 'text' | 'thinking', text: string): Block {
  for (let i = t.msgStartIndex; i < t.blocks.length; i++) {
    const b = t.blocks[i];
    if (b.type !== type || (b as { _taken?: boolean })._taken) continue;
    const bt = b as { text: string };
    const same = bt.text === text;
    const prefix = text.startsWith(bt.text) || bt.text.startsWith(text);
    if (same || prefix) {
      (b as { _taken?: boolean })._taken = true;
      return b;
    }
  }
  const b = newBlock(t, t.blocks.length, type, null as unknown as Record<string, unknown>);
  (b as { _taken?: boolean })._taken = true;
  return b;
}

function absorbAssistant(msg: { id?: string; content?: unknown[]; usage?: unknown }) {
  const t = ensureTurn();
  const tok = calcUsageTokens(msg.usage);
  if (tok > 0) setState({ contextTokens: tok });
  if (t.msgId !== msg.id) {
    t.msgId = msg.id || null;
    t.msgStartIndex = t.blocks.length;
    t.map = new Map();
  }
  for (const c of msg.content || []) {
    if (!c || typeof c !== 'object') continue;
    const cb = c as Record<string, unknown>;
    if (cb.type === 'text') {
      const nextText = (cb.text as string) || '';
      const b = findOrCreateBlock(t, 'text', nextText) as Extract<Block, { type: 'text' }>;
      if (b.text !== nextText || b.done !== true) {
        b.text = nextText;
        b.done = true;
        markDirty(t, b);
      }
    } else if (cb.type === 'thinking') {
      const nextText = (cb.thinking as string) || '';
      const b = findOrCreateBlock(t, 'thinking', nextText) as Extract<Block, { type: 'thinking' }>;
      if (b.text !== nextText) {
        b.text = nextText;
        markDirty(t, b);
      }
    } else if (cb.type === 'tool_use') {
      let b = t.blocks.find(
        (x) => x.type === 'tool_use' && x.id === cb.id,
      ) as Extract<Block, { type: 'tool_use' }> | undefined;
      if (!b) {
        b = newBlock(t, t.blocks.length, 'tool_use', cb) as Extract<Block, { type: 'tool_use' }>;
      }
      b.name = (cb.name as string) || '';
      b.id = (cb.id as string) || b.id;
      b.input = cb.input;
      b.json = '';
      if (b.id) toolBlocks.set(b.id, b);
      markDirty(t, b);
    }
  }
  flushPush(t);
}

function absorbToolResult(msg: { content?: unknown[] }) {
  if (!Array.isArray(msg.content)) return;
  let changed = false;
  for (const c of msg.content) {
    if (!c || typeof c !== 'object') continue;
    const cb = c as Record<string, unknown>;
    if (cb.type !== 'tool_result') continue;
    const b = toolBlocks.get(cb.tool_use_id as string);
    if (!b) continue;
    b.result = contentToText(cb.content);
    b.isError = !!cb.is_error;
    if (turn) markDirty(turn, b);
    changed = true;
  }
  if (changed && turn) flushPush(turn);
}

function contentToText(c: unknown): string {
  if (c == null) return '';
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c
      .map((b) => {
        if (typeof b === 'string') return b;
        const bb = b as Record<string, unknown>;
        if (bb && bb.type === 'text') return (bb.text as string) || '';
        if (bb && bb.type === 'image') return '[图片]';
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return String(c);
}

function handleStreamEvent(e: Record<string, unknown>) {
  const t = ensureTurn();
  if (e.type === 'message_start') {
    const msg = (e.message as Record<string, unknown>) || {};
    t.msgId = (msg.id as string) || null;
    t.msgStartIndex = t.blocks.length;
    t.map = new Map();
    const usage = msg.usage as Record<string, unknown> | undefined;
    const tok = calcUsageTokens(usage);
    if (tok > 0) {
      t.baseInputTokens = tok - (Number(usage?.output_tokens) || 0);
      setState({ contextTokens: tok });
    }
    return;
  }
  if (e.type === 'message_delta') {
    const usage = e.usage as Record<string, unknown> | undefined;
    if (usage) {
      const full = calcUsageTokens(usage);
      const outOnly = Number(usage.output_tokens) || 0;
      const next = t.baseInputTokens > 0 && full === outOnly ? t.baseInputTokens + outOnly : full;
      if (next > 0) setState({ contextTokens: next });
    }
    return;
  }
  if (e.type === 'content_block_start') {
    const cb = (e.content_block as Record<string, unknown>) || {};
    newBlock(t, e.index as number, cb.type as string, cb);
    return;
  }
  if (e.type === 'content_block_delta') {
    const b = t.map.get(e.index as number);
    if (!b) return;
    const d = (e.delta as Record<string, unknown>) || {};
    if (d.type === 'text_delta' && b.type === 'text') {
      b.text += (d.text as string) || '';
      markDirty(t, b);
    } else if (d.type === 'thinking_delta' && b.type === 'thinking') {
      b.text += (d.thinking as string) || '';
      markDirty(t, b);
    } else if (d.type === 'input_json_delta' && b.type === 'tool_use') {
      b.json = (b.json || '') + ((d.partial_json as string) || '');
      markDirty(t, b);
    }
    schedulePush(t);
    return;
  }
  if (e.type === 'content_block_stop') {
    const b = t.map.get(e.index as number);
    const final = e.content_block as Record<string, unknown> | undefined;
    if (b?.type === 'text' && typeof final?.text === 'string') b.text = final.text;
    if (b?.type === 'thinking' && typeof final?.thinking === 'string') {
      b.text = final.thinking;
      markDirty(t, b);
    }
    if (b) finalizeBlock(t, b);
    flushPush(t);
  }
}

function appendNotice(text: string, isError = false) {
  setState({ messages: [...getState().messages, { key: nextKey(), role: 'system', text, isError }] });
}

function finishTurn(res: Record<string, unknown> | null) {
  if (turn) {
    for (const b of turn.blocks) finalizeBlock(turn, b);
    flushPush(turn);
    turn = null;
  } else {
    cancelScheduledPush();
  }
  setState({ runningInfo: null, status: 'idle', approvals: [] });
  if (res) {
    if (typeof res.total_cost_usd === 'number') setState({ cost: res.total_cost_usd });
    if (typeof res.session_id === 'string') rememberSession(res.session_id);
    // 辅助模型可能排在主模型之前，不能按返回顺序决定上下文窗口。
    const usage = (res.modelUsage || {}) as Record<string, { contextWindow?: number }>;
    const { modelId, settings } = getState();
    const entries = Object.values(usage);
    const main = usage[modelId] ?? usage[settings.model] ?? (entries.length === 1 ? entries[0] : undefined);
    const windowSize = Number(main?.contextWindow);
    setState({ contextWindow: Number.isFinite(windowSize) && windowSize > 0 ? windowSize : 0 });
    if (res.is_error) appendNotice('出错了：' + String(res.result || ''), true);
  }
  persist();
  scheduleRefreshSessions();
}

function handleEvent(d: Record<string, unknown>) {
  // 子 agent（Task 工具）的消息不进主界面
  if (d.parent_tool_use_id) return;

  if (d.type === 'system') {
    if (d.subtype === 'init') {
      if (typeof d.session_id === 'string') rememberSession(d.session_id);
      if (typeof d.effort === 'string') setState({ activeEffort: d.effort });
      if (typeof d.model === 'string' && d.model !== getState().modelId) {
        setState({ modelId: d.model, contextWindow: 0 });
      }
      persist(); // 首轮未结束时刷新页面也能按正式 ID 接回原进程
    } else if (d.subtype === 'thinking_tokens') {
      if (turn && typeof (d as { tokens?: number }).tokens === 'number') {
        turn.thinkingTokens = (d as { tokens: number }).tokens;
        setState({ runningInfo: { ...(getState().runningInfo || { startedAt: Date.now() }), thinkingTokens: turn.thinkingTokens } });
      }
    } else if (d.subtype === 'compact_boundary') {
      setState({ contextTokens: 0 });
      appendNotice('（上下文已压缩）');
    } else if (d.subtype === 'error') {
      appendNotice(String(d.message || '系统错误'), true);
    }
    return;
  }
  if (d.type === 'stream_event') {
    handleStreamEvent((d.event || {}) as Record<string, unknown>);
    return;
  }
  if (d.type === 'assistant') {
    absorbAssistant((d.message || {}) as { id?: string; content?: unknown[] });
    return;
  }
  if (d.type === 'user') {
    absorbToolResult((d.message || {}) as { content?: unknown[] });
    return;
  }
  if (d.type === 'result') {
    finishTurn(d);
  }
}

/* ---- 事件通道（WebSocket） ---- */
export function connectChatSSE(force = false): Promise<void> {
  return new Promise((resolve) => {
    const st = getState();
    if (!force && es && esChatId === st.chatId && es.readyState <= 1) return resolve();

    const reconnecting = esChatId === st.chatId && esChatId !== '';
    let recoverWhenIdle = reconnecting;
    let firstState = true;
    closeChatSSE(reconnecting);
    const source = new WebSocket(wsUrl(
      `/api/events?chatId=${encodeURIComponent(st.chatId)}&cwd=${encodeURIComponent(st.cwd || '')}&pageId=${pageId}`,
    ));
    es = source;
    esChatId = st.chatId;

    let settled = false;
    const settle = () => { if (!settled) { settled = true; resolve(); } };

    source.onopen = () => { if (es === source) setHint(''); settle(); };

    source.onmessage = (ev) => {
      if (es !== source || getState().chatId !== st.chatId) return;
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(String(ev.data)) as Record<string, unknown>; } catch { return; }
      switch (msg.k) {
        case 'state': {
          const busy = msg.status === 'running' || msg.status === 'starting';
          if (busy) activitySeq++;
          if (firstState && (busy || (msg.sessionId && !st.sessionId))) recoverWhenIdle = true;
          if (typeof msg.sessionId === 'string') rememberSession(msg.sessionId);
          if (firstState && reconnecting) {
            const current = getState();
            for (const issue of current.sendIssues) {
              if (issue.state === 'unknown' && belongsTo(issue, current)) void reconcile(issue);
            }
          }
          firstState = false;
          // 可能错过 result。先封口旧的流式块，再用转录恢复整轮内容。
          if (recoverWhenIdle && !busy && (turn || getState().runningInfo)) finishTurn(null);
          const cwd = typeof msg.cwd === 'string' && msg.cwd ? msg.cwd : getState().cwd;
          const approvals = busy && Array.isArray(msg.approvals)
            ? msg.approvals.map(item => {
              const declared = item.input?.cwd;
              const command = item.toolName === 'Bash' || typeof item.input?.command === 'string';
              return {
                ...item, sessionCwd: cwd,
                commandCwd: command ? (typeof declared === 'string' && declared.trim() ? declared : null) : undefined,
              };
            }) : [];
          const pendingChanged = !!approvals.length !== !!getState().approvals.length;
          setState({
            status: (msg.status as 'idle') || 'idle',
            approvals,
            procAlive: typeof msg.procAlive === 'boolean' ? msg.procAlive : getState().procAlive,
            cost: typeof msg.cost === 'number' ? msg.cost : getState().cost,
            // null 表示尚无运行进程，保留本地默认值；用户显式选择过的模式也不覆盖，
            // 否则「生成中切 plan → 回合结束 → 旧状态回弹」会吞掉用户选择
            mode: msg.permissionMode && !getState().modeUserSet
              ? (msg.permissionMode as string)
              : getState().mode,
            modelId: (msg.model as string) || getState().modelId,
            // 空进程的初始广播不能清除历史记录中最后一轮的强度。
            activeEffort: typeof msg.effort === 'string' && (msg.procAlive || msg.model || msg.effort)
              ? msg.effort : getState().activeEffort,
            contextWindow: msg.model && msg.model !== getState().modelId ? 0 : getState().contextWindow,
          });
          if (pendingChanged) persist();
          if (recoverWhenIdle && !busy) {
            recoverWhenIdle = false;
            void reloadOpenSession(true);
          }
          break;
        }
        case 'user-message':
          if (Array.isArray(msg.blocks)) {
            const user: Msg = { key: nextKey(), role: 'user', blocks: msg.blocks as Block[] };
            setState({ messages: [...getState().messages, user] });
          }
          break;
        case 'ev':
          handleEvent((msg.d || {}) as Record<string, unknown>);
          break;
        case 'stderr': {
          const t = String(msg.text || '').trim();
          if (!t) break;
          if (/error|错误|failed|denied|invalid/i.test(t)) setHint(t.split('\n')[0].slice(0, 220), true);
          break;
        }
        case 'notice':
          appendNotice(String(msg.text || ''));
          break;
        case 'error':
          appendNotice(String(msg.text || '出错了'), true);
          finishTurn(null);
          setState({ status: 'error' });
          break;
        case 'exit':
          if (turn) finishTurn(null);
          else setState({ approvals: [] });
          break;
        default:
          break;
      }
    };

    source.onerror = () => { /* close 紧随其后，统一在那里处理 */ };
    source.onclose = (ev) => {
      if (es === source) setState({ approvals: [] });
      if (es === source && ev.reason === 'session-deleted') {
        const id = getState().sessionId;
        if (id) clearDeletedSession(id);
        settle();
        return;
      }
      if (es === source && !getState().loginRequired) {
        setHint('事件流已断开，正在重连…', true);
        setTimeout(() => { if (es === source) void connectChatSSE(); }, 1500);
      }
      settle();
    };

    setTimeout(settle, 2500);
  });
}

/* 审批只作用于当前连接里的一个请求。HTTP 的成功不能代表工具已经执行。
 * 若响应晚于换页，不得刷新别的会话。只重取快照，不自动重发用户的决定。 */
export async function decideApproval(chatId: string, approvalId: string, decision: 'allow' | 'deny') {
  const source = es;
  const pendingHere = () => es === source && esChatId === chatId && getState().chatId === chatId
    && getState().approvals.some(a => a.id === approvalId);
  if (!pendingHere() || source?.readyState !== WebSocket.OPEN || getState().loginRequired) {
    throw new Error('连接已变化，请等待同步后再确认。');
  }
  try {
    await api('/api/approval', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId, approvalId, decision }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 409)) throw e;
    if (pendingHere()) void connectChatSSE(true);
    return;
  }
  // 正常情况下服务端在应答前已广播新状态。若事件流无响应，重连确认最新状态。
  if (pendingHere()) setTimeout(() => {
    if (pendingHere() && !getState().loginRequired) void connectChatSSE(true);
  }, 3000);
}

/* ---- 发送 / 停止 ---- */
export async function send(text: string, explicitImages?: ImageAttachment[]) {
  const st = getState();
  const restored = explicitImages ? undefined : st.sendIssues.find(m => ownsDraft(m, st) && m.text === text);
  return submit(text, explicitImages ?? st.draftImages[st.chatId] ?? [], restored);
}

export async function retryMessage(key: number) {
  const st = getState();
  const item = st.sendIssues.find(m => m.key === key);
  if (!item || !belongsTo(item, st)) return;
  if (item.state === 'unknown') return reconcile(item);
  if (item.state === 'rejected') return submit(item.text, item.images, item);
}

async function reconcile(item: Delivery) {
  const accepted = await checkDelivery(item);
  const st = getState();
  if (!accepted || !belongsTo(item, st)) return;
  // 受理不代表生成结束。保留正在输出的回合，断线期间的内容由重连时的历史同步补齐。
  if (accepted.sessionId && !st.sessionId) {
    rememberSession(accepted.sessionId);
    persist();
  }
  if (!es || esChatId !== st.chatId || es.readyState > WebSocket.OPEN) {
    void connectChatSSE();
  } else if (!st.messages.some(m => m.key === item.key)) {
    void reloadOpenSession(true);
  }
}

async function submit(text: string, images: ImageAttachment[], retry?: SendIssue) {
  const st = getState();
  const { chatId, cwd, sessionId } = st;
  if (st.pendingImages[chatId] || (!text.trim() && !images.length)) return;
  if (st.status === 'running' || st.status === 'starting') return;
  if (!chatId || !cwd) { setState({ newChatOpen: true }); return; }
  if (!st.boot?.deliveryEpoch) {
    setHint(st.boot ? '服务端版本较旧，请更新并重启服务后刷新页面。' : '尚未取得服务端启动信息，请稍后重试。', true);
    return;
  }
  const cli = st.boot.providers?.find(p => p.id === st.provider);
  if ((st.provider !== 'claude' && !cli) || (cli && !cli.version)) {
    setHint('主机未检测到此 CLI，请运行 npm run doctor 检查安装后重启服务。', true);
    return;
  }
  if (!(cli?.permissionModes ?? st.boot.permissionModes).includes(st.mode)) {
    setHint('当前服务端不支持所选权限，请重新选择权限模式。', true);
    return;
  }
  if (st.settings.effort && !st.boot.modelOptions) {
    setHint('当前服务端不支持思考强度，请更新服务端或在设置中改回 CLI 默认。', true);
    return;
  }

  // 只重用原文和图片。用户可以在重试前调整权限与模型，本次点击后固定配置。
  const takeDraft = !retry || ownsDraft(retry, st);
  const draftRev = takeDraft ? (st.draftRevs[chatId] || 0) + 1 : undefined;
  const requestId = crypto.getRandomValues(new Uint32Array(4)).join('-');
  const deliveryEpoch = st.boot.deliveryEpoch;
  const item: Delivery = {
    key: nextKey(), chatId, cwd, sessionId, text, images, requestId, deliveryEpoch, draftRev,
  };
  const body = JSON.stringify({
    chatId, pageId, requestId, deliveryEpoch, cwd, text,
    provider: st.provider,
    recordKey: st.recordKey,
    images: images.length ? images.map(({ mediaType, data }) => ({ mediaType, data })) : undefined,
    sessionId: sessionId || undefined,
    permissionMode: st.mode,
    model: st.settings.model,
    effort: st.boot.modelOptions ? st.settings.effort || '' : undefined,
    extraArgs: st.provider === 'claude' ? st.settings.extra : undefined,
  });
  const limit = st.boot.maxMessageBytes ?? 32 * 1024 * 1024;
  if (body.length > limit || (body.length * 3 > limit && new Blob([body]).size > limit)) {
    setHint(`消息编码后超过 ${limit / 1024 / 1024} MiB，请减少图片或缩短文字后重试。`, true);
    return;
  }

  // 在第一个 await 之前移除旧入口，双击时第二次按 key 已经找不到这条失败记录。
  const seq = ++activitySeq;
  setState({
    messages: [...st.messages, userMessage(item)],
    status: 'running',
    hint: { text: '', isErr: false },
    ...(retry && { sendIssues: st.sendIssues.filter(m => m.key !== retry.key) }),
    ...(draftRev !== undefined && {
      drafts: { ...st.drafts, [chatId]: '' },
      draftImages: { ...st.draftImages, [chatId]: [] },
      draftRevs: { ...st.draftRevs, [chatId]: draftRev },
    }),
  });
  persist();

  // 仅撤销本次乐观的「生成中」，不打断其他页面启动的回合或后到的流式回复。
  const release = () => {
    const now = getState();
    if (seq === activitySeq && now.chatId === chatId && now.status === 'running' && !now.runningInfo) {
      setState({ status: 'idle' });
    }
  };
  try {
    await connectChatSSE();
  } catch {
    release();
    rejectDelivery(item, '连接失败，请检查网络后重试。');
    return;
  }
  if (getState().chatId !== chatId) {
    rejectDelivery(item, '连接期间切换了会话。');
    return;
  }
  try {
    await api('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(60000),
    });
  } catch (e) {
    if (e instanceof ApiError && [400, 401, 403, 409, 413].includes(e.status)) {
      updateEpoch(item, e.deliveryEpoch);
      rejectDelivery(item, e.message);
    } else {
      // 请求超时、响应丢失和网关错误都可能发生在服务端受理之后。
      await reconcile(item);
    }
    release();
  }
}

export async function stop() {
  try {
    await api('/api/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId: getState().chatId }),
    });
  } catch { /* 服务端会自行兜底强杀 */ }
}

export async function closeProcess() {
  const chatId = getState().chatId;
  if (!chatId) return;
  const source = es;
  const seq = activitySeq;
  const stillCurrent = () => getState().chatId === chatId && es === source && activitySeq === seq;
  try {
    await api('/api/close', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId }),
    });
    if (!stillCurrent()) return;
    if (turn) finishTurn(null);
    setState({ procAlive: false, status: 'idle', runningInfo: null });
    setHint('已释放后台进程（保留对话记录，下次发消息自动恢复）');
  } catch (e) {
    if (stillCurrent()) setHint('释放进程失败：' + (e as Error).message, true);
  }
}
