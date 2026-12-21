import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown, FolderOpen } from 'lucide-react';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';
import { setState, useStore } from '@/lib/store';
import { belongsTo } from '@/lib/delivery';
import type { Msg } from '@/lib/types';
import { MessageItem } from './MessageItem';
import { ProviderIcon } from '@/components/ProviderIcon';
import { ErrorBoundary } from './ErrorBoundary';

type ScrollSlot = { scrollSlot: HTMLDivElement | null };

export function ChatView({ scrollSlot }: ScrollSlot) {
  const history = useStore((s) => s.messages);
  const issues = useStore((s) => s.sendIssues);
  const liveKey = useStore((s) => s.runningInfo ? s.messages.at(-1)?.key : undefined);
  const chatId = useStore((s) => s.chatId);
  const cwd = useStore((s) => s.cwd);
  const sessionId = useStore((s) => s.sessionId);
  const target = useStore(s => s.searchTarget);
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
  return <MessageList key={chatId + ':' + (target?.jump ?? '')} messages={messages}
    target={target} liveKey={liveKey} scrollSlot={scrollSlot} />;
}

function useBottomFollow(locating: boolean) {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const scrollerRef = useCallback((node: HTMLElement | Window | null) => {
    setElement(node instanceof HTMLElement ? node : null);
  }, []);
  // 记住上一次贴底的位置。内容增长只会增大 scrollHeight，用户上翻则会减小 scrollTop。
  // 读取实际位置能捕获本帧已上翻、scroll 事件尚未到达的情况。
  const pinnedTop = useRef<number | null>(locating ? null : 0);
  const sync = useCallback((force = false, scrolled = false) => {
    if (!element) return;
    const top = element.scrollTop;
    const end = Math.max(0, element.scrollHeight - element.clientHeight);
    if (force || (pinnedTop.current !== null && top >= pinnedTop.current - 1)) {
      if (Math.abs(top - end) > 1) element.scrollTo({ top: end, behavior: 'instant' });
      pinnedTop.current = end;
      setAtBottom(true);
    } else if (end - top <= 6) {
      // 虚拟列表初次测量时总高度可能为零。定位过程中不能因此恢复贴底。
      if (scrolled && end > 0) pinnedTop.current = top;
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
    const onScroll = () => sync(false, true);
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

interface ListProps extends ScrollSlot {
  messages: Msg[];
  liveKey?: number;
  target?: { key: number; match: string };
}

function MessageList({ messages, liveKey, scrollSlot, target }: ListProps) {
  const [index] = useState(() => target ? messages.findIndex(m => m.key === target.key) : -1);
  const { scrollerRef, onHeightChange, atBottom, jump } = useBottomFollow(index >= 0);
  const located = useRef(false);
  const list = useRef<VirtuosoHandle>(null);
  const [returned, setReturned] = useState(false);
  const returnToBottom = () => {
    if (target && !returned) {
      // 保留测量好的行高，长回复不能靠重新挂载列表来猜测底部的位置。
      located.current = true;
      setReturned(true);
      list.current?.scrollToIndex({ index: 'LAST', align: 'end' });
    }
    jump();
  };
  return (
    <>
      <Virtuoso
        ref={list}
        scrollerRef={scrollerRef}
        className="h-full overscroll-contain"
        data={messages}
        initialTopMostItemIndex={index < 0 ? undefined : { index, align: 'start' }}
        totalListHeightChanged={onHeightChange}
        itemContent={(_, msg) => (
          <ErrorBoundary key={msg.key} message="这条消息暂时无法显示，其他消息和输入框仍可使用。">
            {!returned && target?.key === msg.key ? (
              <SearchTarget match={target.match} located={located}>
                <MessageItem msg={msg} live={liveKey === msg.key} />
              </SearchTarget>
            ) : <MessageItem msg={msg} live={liveKey === msg.key} />}
          </ErrorBoundary>
        )}
      />
      {/* 按钮放进输入栏，避免遮住消息或改变列表高度、干扰贴底判断。 */}
      {!atBottom && scrollSlot && createPortal(
        <button
          type="button" title="回到底部" aria-label="回到底部"
          onClick={returnToBottom}
          className="return-to-bottom flex h-7 max-md:h-11 items-center justify-center gap-1.5 rounded-full px-3 text-xs text-primary hover:bg-accent"
        >
          <ArrowDown size={16} /> <span>回到底部</span>
        </button>,
        scrollSlot,
      )}
    </>
  );
}

// Markdown 和代码高亮可能把关键词拆到多个文本节点。Range 不改写 React 管理的 DOM。
function findMatch(root: HTMLElement, match: string) {
  for (const block of root.querySelectorAll('.md')) {
    const start = block.textContent.indexOf(match);
    if (start < 0) continue;
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let pos = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const end = pos + (node as Text).length;
      if (pos <= start && start < end) range.setStart(node, start - pos);
      if (start + match.length <= end) {
        range.setEnd(node, start + match.length - pos);
        return range;
      }
      pos = end;
    }
  }
}

function SearchTarget({ match, located, children }: { match: string; located: RefObject<boolean>; children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = root.current!;
    const scroller = el.closest<HTMLElement>('[data-virtuoso-scroller]');
    let frame = 0;
    function highlight() {
      const range = findMatch(el, match);
      if (range && CSS.highlights) CSS.highlights.set('search-match', new Highlight(range));
      if (located.current || !scroller) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(function locate() {
        // Virtuoso 会先隐藏列表测量高度，过早滚动会被它的初始定位覆盖。
        if (getComputedStyle(el).visibility === 'hidden') {
          frame = requestAnimationFrame(locate);
          return;
        }
        located.current = true;
        // 单条长回复可能超过一屏，只在第一次定位时向下移动到命中的段落。
        if (!range || !scroller || el.offsetHeight <= scroller.clientHeight) return;
        const top = range.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        if (top > scroller.clientHeight - 48) scroller.scrollTop += top - scroller.clientHeight / 3;
      });
    }
    highlight();
    const observer = new MutationObserver(highlight);
    observer.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      CSS.highlights?.delete('search-match');
    };
  }, [match, located]);
  return <div ref={root} data-search-target="" className="bg-primary/10 shadow-[inset_3px_0_var(--primary)]">{children}</div>;
}

function EmptyState({ hasChat }: { hasChat: boolean }) {
  const provider = useStore(s => s.provider);
  return (
    <div className="h-full overflow-y-auto text-muted-foreground select-none">
      <div className="min-h-full flex flex-col items-center justify-center gap-3 p-3 text-center">
        <ProviderIcon provider={provider} className="size-12 text-foreground" />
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
