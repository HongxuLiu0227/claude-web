/* 输入区：自适应高度（上限 240px）、Enter 发送 / Shift+Enter 换行 / 中文输入法保护、
 * hint 一行提示、生成中禁用发送并显示停止按钮。
 * 草稿按会话存（store.drafts[chatId]），draftRevs 记录用户输入代际——
 * 发送被拒/失败时 send() 只在草稿未被改动时还原原文，不会覆盖后来的输入。 */
import { useLayoutEffect, useRef, useState } from 'react';
import { ArrowUp, Square } from 'lucide-react';
import { useStore } from '@/lib/store';
import { send, stop } from '@/lib/stream';
import { cn } from '@/lib/utils';

export function Composer() {
  const status = useStore((s) => s.status);
  const hint = useStore((s) => s.hint);
  const chatId = useStore((s) => s.chatId);
  const draft = useStore((s) => s.drafts[s.chatId] || '');
  const [composing, setComposing] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);

  const running = status === 'running' || status === 'starting';

  const setDraft = (v: string) => {
    useStore.setState((s) => ({
      drafts: { ...s.drafts, [chatId]: v },
      draftRevs: { ...s.draftRevs, [chatId]: (s.draftRevs[chatId] || 0) + 1 },
    }));
  };

  /* 草稿清空（发送成功）、失败还原或切换会话时同步输入框高度 */
  useLayoutEffect(() => {
    const t = ref.current;
    if (!t) return;
    t.style.height = 'auto';
    t.style.height = Math.min(t.scrollHeight, 240) + 'px';
  }, [draft]);

  const doSend = async () => {
    const value = draft.trim();
    if (!value) return;
    // draft 由 send() 统一清空/恢复
    await send(value);
  };

  return (
    <div className="shrink-0 px-4 pb-4 pt-2">
      <div className="mx-auto max-w-[900px]">
        <div className={cn(
          'rounded-2xl border border-border bg-card transition-shadow',
          'focus-within:shadow-[0_0_0_2px_rgba(122,162,247,0.35)]',
        )}>
          <textarea
            ref={ref}
            value={draft}
            rows={1}
            placeholder="输入消息…（Enter 发送，Shift+Enter 换行）"
            className="w-full resize-none bg-transparent px-4 pt-3 text-[14.5px] leading-6 outline-none placeholder:text-muted-foreground"
            onChange={(e) => setDraft(e.target.value)}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !composing && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void doSend();
              }
            }}
          />
          <div className="flex items-center justify-end gap-2 px-3 pb-2.5">
            {running ? (
              <button
                type="button"
                onClick={() => void stop()}
                title="停止（interrupt，2.5 秒无响应则强制结束）"
                className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs text-destructive border border-destructive/40 hover:bg-destructive/10 transition-colors"
              >
                <Square size={12} fill="currentColor" /> 停止
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void doSend()}
                disabled={!draft.trim()}
                title="发送"
                className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs bg-primary text-primary-foreground disabled:opacity-30 hover:brightness-110 transition"
              >
                <ArrowUp size={13} strokeWidth={2.5} /> 发送
              </button>
            )}
          </div>
        </div>
        <div className={cn('mt-1.5 px-1 text-xs h-4 truncate', hint.isErr ? 'text-destructive' : 'text-muted-foreground')}>
          {hint.text}
        </div>
      </div>
    </div>
  );
}
