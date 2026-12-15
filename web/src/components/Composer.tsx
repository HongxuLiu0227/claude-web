/* 输入区：自适应高度（上限 240px）、Enter 发送 / Shift+Enter 换行 / 中文输入法保护、
 * 支持粘贴截图（Cmd+V / Ctrl+V）、拖拽图片与点击选图（移动端相册友好）、
 * hint 一行提示、生成中禁用发送并显示停止按钮。
 * 草稿与待发图片均按会话存（store.drafts / draftImages），draftRevs 记录用户输入代际——
 * 发送被拒/失败时 send() 只在草稿未被改动时还原原文与图片，不会覆盖后来的输入。 */
import { useLayoutEffect, useRef, useState } from 'react';
import { ArrowUp, ImagePlus, Square, X } from 'lucide-react';
import { fileToImageAttachment, imageDataUrl, MAX_IMAGES } from '@/lib/image';
import { setHint } from '@/lib/sessions';
import { getState, setState, useStore } from '@/lib/store';
import { send, stop } from '@/lib/stream';
import type { ImageAttachment } from '@/lib/types';
import { cn } from '@/lib/utils';

const EMPTY_IMAGES: ImageAttachment[] = [];

export function Composer() {
  const status = useStore((s) => s.status);
  const hint = useStore((s) => s.hint);
  const chatId = useStore((s) => s.chatId);
  const draft = useStore((s) => s.drafts[s.chatId] || '');
  const images = useStore((s) => s.draftImages[s.chatId] ?? EMPTY_IMAGES);
  const pending = useStore((s) => s.pendingImages[s.chatId] || 0);
  const [composing, setComposing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const running = status === 'running' || status === 'starting';
  const canSend = !pending && Boolean(draft.trim() || images.length);

  const setDraft = (v: string) => {
    useStore.setState((s) => ({
      drafts: { ...s.drafts, [chatId]: v },
      draftRevs: { ...s.draftRevs, [chatId]: (s.draftRevs[chatId] || 0) + 1 },
    }));
  };

  const removeImage = (id: string) => {
    useStore.setState((s) => {
      const prev = s.draftImages[chatId] || [];
      return {
        draftImages: { ...s.draftImages, [chatId]: prev.filter((im) => im.id !== id) },
        draftRevs: { ...s.draftRevs, [chatId]: (s.draftRevs[chatId] || 0) + 1 },
      };
    });
  };

  const attachFiles = async (files: File[]) => {
    if (!files.length) return;
    if (!getState().chatId || !getState().cwd) {
      setState({ newChatOpen: true });
      setHint('请先选择工作目录，再添加图片');
      return;
    }
    const targetChatId = getState().chatId;
    const existing = getState().draftImages[targetChatId] || [];
    const remain = MAX_IMAGES - existing.length - (getState().pendingImages[targetChatId] || 0);
    if (remain <= 0) {
      setHint(`单条消息最多附加 ${MAX_IMAGES} 张图片`, true);
      return;
    }
    const slice = files.slice(0, remain);
    if (files.length > remain) {
      setHint(`已达上限（最多 ${MAX_IMAGES} 张），其余图片已忽略`, true);
    }
    const added: ImageAttachment[] = [];
    useStore.setState((s) => ({
      pendingImages: { ...s.pendingImages, [targetChatId]: (s.pendingImages[targetChatId] || 0) + slice.length },
    }));
    for (const f of slice) {
      try {
        added.push(await fileToImageAttachment(f));
      } catch (e) {
        if (targetChatId === getState().chatId) setHint((e as Error).message, true);
      }
    }
    useStore.setState((s) => {
      const pendingImages = { ...s.pendingImages };
      pendingImages[targetChatId] -= slice.length;
      if (!pendingImages[targetChatId]) delete pendingImages[targetChatId];
      if (!added.length) return { pendingImages };
      const cur = s.draftImages[targetChatId] || [];
      const merged = [...cur, ...added].slice(0, MAX_IMAGES);
      return {
        pendingImages,
        draftImages: { ...s.draftImages, [targetChatId]: merged },
        draftRevs: { ...s.draftRevs, [targetChatId]: (s.draftRevs[targetChatId] || 0) + 1 },
      };
    });
  };

  /* 草稿清空（发送成功）、失败还原或切换会话时同步输入框高度 */
  useLayoutEffect(() => {
    const t = ref.current;
    if (!t) return;
    t.style.height = 'auto';
    t.style.height = Math.min(t.scrollHeight, 240) + 'px';
  }, [draft]);

  const doSend = async () => {
    if (chatId !== getState().chatId || !canSend) return;
    // draft 与 draftImages 由 send() 统一清空/恢复
    await send(draft.trim());
  };

  return (
    <div className="shrink-0 px-4 pb-4 pt-2">
      <div className="mx-auto max-w-[900px]">
        <div
          onDragOver={(e) => {
            if (Array.from(e.dataTransfer?.types || []).includes('Files')) {
              e.preventDefault();
              if (!dragging) setDragging(true);
            }
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDragging(false);
            }
          }}
          onDrop={(e) => {
            setDragging(false);
            const imgFiles = Array.from(e.dataTransfer?.files || []).filter((f) => f.type.startsWith('image/'));
            if (imgFiles.length) {
              e.preventDefault();
              void attachFiles(imgFiles);
            }
          }}
          className={cn(
            'rounded-2xl border bg-card transition-all',
            dragging
              ? 'border-primary bg-primary/5 shadow-[0_0_0_2px_rgba(122,162,247,0.45)]'
              : 'border-border focus-within:shadow-[0_0_0_2px_rgba(122,162,247,0.35)]',
          )}
        >
          {images.length > 0 && (
            <div className="flex flex-wrap gap-2 px-4 pt-3">
              {images.map((im) => {
                const src = imageDataUrl(im);
                return (
                  <div key={im.id} className="group relative h-14 w-14 shrink-0">
                    <img
                      src={src}
                      alt={im.name || '待发送图片'}
                      onClick={() => setState({ previewImage: src })}
                      className="h-full w-full rounded-lg border border-border object-cover cursor-zoom-in hover:brightness-105 transition"
                    />
                    <button
                      type="button"
                      onClick={() => removeImage(im.id)}
                      title="移除图片"
                      className="absolute -top-1.5 -right-1.5 flex h-4.5 w-4.5 items-center justify-center rounded-full bg-popover text-muted-foreground border border-border shadow-xs hover:text-destructive hover:border-destructive/50 transition"
                    >
                      <X size={11} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          <textarea
            ref={ref}
            value={draft}
            rows={1}
            placeholder={
              images.length
                ? '添加说明，或直接按 Enter 发送图片…'
                : '输入消息…（Enter 发送，Shift+Enter 换行，支持粘贴/拖拽图片）'
            }
            className="w-full resize-none bg-transparent px-4 pt-3 text-[14.5px] leading-6 outline-none placeholder:text-muted-foreground"
            onChange={(e) => setDraft(e.target.value)}
            onPaste={(e) => {
              const imgFiles = Array.from(e.clipboardData?.items || [])
                .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
                .map((it) => it.getAsFile())
                .filter((f): f is File => f !== null);
              if (imgFiles.length) {
                e.preventDefault();
                void attachFiles(imgFiles);
              }
            }}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !composing && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void doSend();
              }
            }}
          />

          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            multiple
            className="hidden"
            onChange={(e) => {
              const files = Array.from(e.target.files || []);
              e.target.value = ''; // 允许连续选同一张图
              void attachFiles(files);
            }}
          />

          <div className="flex items-center justify-between gap-2 px-3 pb-2.5">
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              title="添加图片（也支持直接 Ctrl/Cmd+V 粘贴或拖拽图片）"
              className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-muted-foreground hover:text-foreground hover:bg-accent/60 transition-colors"
            >
              <ImagePlus size={15} />
            </button>

            {pending > 0 && (
              <span role="status" className="text-xs text-muted-foreground">正在处理 {pending} 张图片…</span>
            )}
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
                disabled={!canSend}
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
