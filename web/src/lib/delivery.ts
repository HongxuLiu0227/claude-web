/* 本页待确认/未发送的消息与服务器转录分开保存。重连、重读历史时保留操作入口。 */
import { api } from './api';
import { getState, setState, useStore } from './store';
import type { Block, Delivery, Msg, SendIssue } from './types';

type Chat = Pick<ReturnType<typeof getState>, 'chatId' | 'sessionId' | 'cwd'>;

export function belongsTo(item: Delivery, chat: Chat) {
  if (item.cwd !== chat.cwd) return false;
  if (item.sessionId && chat.sessionId) return item.sessionId === chat.sessionId;
  return item.chatId === chat.chatId;
}

// 新对话收到 init 前可能已有被拒的消息。保留原编号查回执，同时允许从历史列表找回。
export function rememberSession(sessionId: string) {
  const s = getState();
  if (!sessionId || s.sessionId === sessionId) return;
  setState({
    sessionId,
    sendIssues: s.sendIssues.map(item => !item.sessionId && item.chatId === s.chatId
      ? { ...item, sessionId } : item),
  });
}

export function userMessage({ key, text, images }: Delivery): Msg {
  const blocks: Block[] = images.map(({ mediaType, data }) => ({ type: 'image', mediaType, data }));
  if (text.trim()) blocks.push({ type: 'text', text });
  return { key, role: 'user', blocks };
}

// 恢复过的原稿未编辑时，输入框的「发送」和提示里的「重新发送」是同一次操作。
export function ownsDraft(issue: SendIssue, s: ReturnType<typeof getState>) {
  return issue.state === 'rejected' && issue.chatId === s.chatId
    && issue.draftRev === (s.draftRevs[s.chatId] || 0)
    && s.drafts[s.chatId] === issue.text && s.draftImages[s.chatId] === issue.images;
}

export function dismissIssue(key: number) {
  const { sendIssues, messages } = getState();
  const expired = sendIssues.some(m => m.key === key && m.state === 'expired');
  setState({
    sendIssues: sendIssues.filter(m => m.key !== key),
    ...(expired && { messages: messages.filter(m => m.key !== key) }),
  });
}

function updateIssue(item: Delivery, state: SendIssue['state'], reason: string) {
  useStore.setState(s => {
    const id = item.chatId;
    const rejected = state === 'rejected';
    const restore = rejected && !s.pendingImages[id] && item.draftRev === (s.draftRevs[id] || 0);
    const issue: SendIssue = {
      ...item, state, reason,
      sessionId: item.sessionId || (s.chatId === id ? s.sessionId : null),
      draftRev: rejected && !restore ? undefined : item.draftRev,
    };
    return {
      sendIssues: [...s.sendIssues.filter(m => m.key !== item.key), issue],
      // 只撤掉明确被拒的乐观气泡。响应丢失时，回复可能已在流式输出。
      ...(rejected && belongsTo(item, s) && { messages: s.messages.filter(m => m.key !== item.key) }),
      ...(restore && {
        drafts: { ...s.drafts, [id]: item.text },
        draftImages: { ...s.draftImages, [id]: item.images },
      }),
    };
  });
}

export function rejectDelivery(item: Delivery, reason: string) {
  updateIssue(item, 'rejected', reason);
}

export function updateEpoch(item: Delivery, epoch?: string) {
  const { boot } = getState();
  if (epoch && boot && boot.deliveryEpoch === item.deliveryEpoch && epoch !== item.deliveryEpoch) {
    setState({ boot: { ...boot, deliveryEpoch: epoch } });
  }
}

type Receipt = {
  status: 'accepted' | 'rejected' | 'unknown';
  deliveryEpoch: string;
  sessionId?: string | null;
};

// 核对请求只携带编号。服务端若先收到核对，会拒绝同一编号的迟到消息。
export async function checkDelivery(item: Delivery) {
  const { key, requestId, chatId, deliveryEpoch } = item;
  updateIssue(item, 'checking', '正在确认发送状态…');
  const current = () => getState().sendIssues.find(m => m.key === key && m.state === 'checking');
  let receipt: Receipt;
  try {
    receipt = await api<Receipt>('/api/delivery', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId, chatId, deliveryEpoch }),
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    const pending = current();
    if (pending) updateIssue(pending, 'unknown', '发送状态待确认，请恢复网络后检查。');
    return;
  }
  const pending = current();
  if (!pending) return;
  updateEpoch(item, receipt.deliveryEpoch);
  if (receipt.status === 'accepted') {
    dismissIssue(key);
    return receipt;
  }
  if (receipt.status === 'rejected') {
    rejectDelivery(pending, '服务端未接收这条消息。');
  } else {
    updateIssue(pending, 'expired', '回执已失效，无法确认是否已发送。请先查看会话记录。');
  }
}
