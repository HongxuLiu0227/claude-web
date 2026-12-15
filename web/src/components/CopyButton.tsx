import { useEffect, useState } from 'react';
import { Check, CircleAlert, Copy } from 'lucide-react';
import { cn } from '@/lib/utils';

async function copyText(text: string) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);

  // 局域网 HTTP 页面可能没有 Clipboard API。临时选中纯文本，复制后恢复原焦点和选区。
  const active = document.activeElement;
  const selection = window.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px';
  document.body.append(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    if (!document.execCommand('copy')) throw new Error('复制失败');
  } finally {
    field.remove();
    if (active instanceof HTMLElement) active.focus({ preventScroll: true });
    if (range && selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
  }
}

interface CopyButtonProps {
  label: string;
  text: string | (() => string);
  caption?: string;
}

export function CopyButton({ label, text, caption }: CopyButtonProps) {
  const [status, setStatus] = useState<'idle' | 'pending' | 'done' | 'error'>('idle');
  const feedback = status === 'done' ? '已复制' : status === 'error' ? '复制失败' : '';
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setStatus('idle'), 1800);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  if (!text) return null;
  async function copy() {
    if (status === 'pending') return;
    setStatus('pending');
    try {
      await copyText(typeof text === 'function' ? text() : text);
      setStatus('done');
    } catch {
      setStatus('error');
    }
  }

  const Icon = status === 'done' ? Check : status === 'error' ? CircleAlert : Copy;
  return (
    <button type="button" aria-label={label} title={feedback || label}
      onMouseDown={e => e.preventDefault()} onClick={copy}
      className={cn(
        'inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg text-xs whitespace-nowrap select-none',
        'text-muted-foreground hover:bg-accent hover:text-primary focus-visible:outline-2 focus-visible:outline-ring',
        caption ? 'h-8 px-2 max-md:h-11' : 'size-8 max-md:size-11',
        status === 'done' && 'text-green hover:text-green',
        status === 'error' && 'text-destructive hover:text-destructive',
      )}>
      <Icon size={15} aria-hidden="true" />
      {caption && !feedback && <span>{caption}</span>}
      <span role="status" className={cn((!caption || !feedback) && 'sr-only')}>{feedback}</span>
    </button>
  );
}
