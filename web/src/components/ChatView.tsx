import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown, FolderOpen } from 'lucide-react';
import { Virtuoso } from 'react-virtuoso';
import { setState, useStore } from '@/lib/store';
import { belongsTo } from '@/lib/delivery';
import type { Msg } from '@/lib/types';
import { MessageItem } from './MessageItem';
import { ErrorBoundary } from './ErrorBoundary';

type ScrollSlot = { scrollSlot: HTMLDivElement | null };

export function ChatView({ scrollSlot }: ScrollSlot) {
  const history = useStore((s) => s.messages);
  const issues = useStore((s) => s.sendIssues);
  const liveKey = useStore((s) => s.runningInfo ? s.messages.at(-1)?.key : undefined);
  const chatId = useStore((s) => s.chatId);
  const cwd = useStore((s) => s.cwd);
  const sessionId = useStore((s) => s.sessionId);
  const messages = useMemo(() => {
    const local = issues.filter(m => belongsTo(m, { chatId, sessionId, cwd }));
    if (!local.length) return history;
    const list = [...history];
    for (const issue of local) {
      const i = list.findIndex(m => m.key === issue.key);
      if (i >= 0) list[i] = { ...list[i], issue };
      else if (issue.state === 'rejected') list.push({ key: issue.key, role: 'user', issue });
      // 历史记录可能已包含这条消息，不能按相同的文字猜测结果或再显示一个用户气泡。
      else list.push({ key: issue.key, role: 'system', issue });
    }
    return list;
  }, [history, issues, chatId, sessionId, cwd]);

  if (!messages.length) return <EmptyState hasChat={!!chatId} />;
  // 切换会话时同时重置列表位置和按钮。同一会话流式更新时保留阅读位置。
  return <MessageList key={chatId} messages={messages} liveKey={liveKey} scrollSlot={scrollSlot} />;
}

function useBottomFollow() {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const scrollerRef = useCallback((node: HTMLElement | Window | null) => {
    setElement(node instanceof HTMLElement ? node : null);
  }, []);
  // 记住上一次贴底的位置。内容增长只会增大 scrollHeight，用户上翻则会减小 scrollTop。
  // 读取实际位置能捕获本帧已上翻、scroll 事件尚未到达的情况。
  const pinnedTop = useRef<number | null>(0);
  const sync = useCallback((force = false) => {
    if (!element) return;
    const top = element.scrollTop;
    const end = Math.max(0, element.scrollHeight - element.clientHeight);
    if (force || (pinnedTop.current !== null && top >= pinnedTop.current - 1)) {
      if (Math.abs(top - end) > 1) element.scrollTo({ top: end, behavior: 'instant' });
      pinnedTop.current = end;
      setAtBottom(true);
    } else if (end - top <= 6) {
      pinnedTop.current = top;
      setAtBottom(true);
    } else {
      pinnedTop.current = null;
      setAtBottom(false);
    }
  }, [element]);

  const frame = useRef(0);
  const onHeightChange = useCallback(() => {
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      sync();
    });
  }, [sync]);
  useEffect(() => {
    if (!element) return;
    const observer = new ResizeObserver(onHeightChange);
    observer.observe(element);
    const onScroll = () => sync();
    element.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      observer.disconnect();
      element.removeEventListener('scroll', onScroll);
      cancelAnimationFrame(frame.current);
      frame.current = 0;
    };
  }, [element, onHeightChange, sync]);
  return { scrollerRef, onHeightChange, atBottom, jump: () => sync(true) };
}

function MessageList({ messages, liveKey, scrollSlot }: ScrollSlot & { messages: Msg[]; liveKey?: number }) {
  const { scrollerRef, onHeightChange, atBottom, jump } = useBottomFollow();
  return (
    <>
      <Virtuoso
        scrollerRef={scrollerRef}
        className="h-full overscroll-contain"
        data={messages}
        totalListHeightChanged={onHeightChange}
        itemContent={(_, msg) => (
          <ErrorBoundary key={msg.key} message="这条消息暂时无法显示，其他消息和输入框仍可使用。">
            <MessageItem msg={msg} live={liveKey === msg.key} />
          </ErrorBoundary>
        )}
      />
      {/* 按钮放进输入栏，避免遮住消息或改变列表高度、干扰贴底判断。 */}
      {!atBottom && scrollSlot && createPortal(
        <button
          type="button" title="回到底部" aria-label="回到底部"
          onClick={jump}
          className="return-to-bottom flex h-7 max-md:h-11 items-center justify-center gap-1.5 rounded-full px-3 text-xs text-primary hover:bg-accent"
        >
          <ArrowDown size={16} /> <span>回到底部</span>
        </button>,
        scrollSlot,
      )}
    </>
  );
}

function EmptyState({ hasChat }: { hasChat: boolean }) {
  return (
    <div className="h-full overflow-y-auto text-muted-foreground select-none">
      <div className="min-h-full flex flex-col items-center justify-center gap-3 p-3 text-center">
        <div className="text-5xl text-primary drop-shadow-[0_0_24px_rgba(122,162,247,0.45)]">✦</div>
        <div className="text-base font-medium text-foreground">开始一个新的对话</div>
        {hasChat ? (
          <div className="text-xs">
            <span className="pointer-coarse:hidden">Enter 发送 · Shift+Enter 换行</span>
            <span className="hidden pointer-coarse:inline">回车换行，点「发送」发出消息</span>
          </div>
        ) : (
          <button type="button" onClick={() => setState({ newChatOpen: true })}
            className="flex min-h-11 items-center gap-2 rounded-xl border border-border bg-card px-4 text-sm text-foreground hover:bg-accent">
            <FolderOpen size={16} /> 选择工作目录
          </button>
        )}
      </div>
    </div>
  );
}
