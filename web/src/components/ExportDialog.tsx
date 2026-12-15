import { useEffect, useRef, useState } from 'react';
import { Copy, Download, FileText, LoaderCircle, RotateCw, TextSelect, X } from 'lucide-react';
import { api, ApiError } from '@/lib/api';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle,
} from '@/components/ui/dialog';

export interface ExportTarget {
  id: string;
  recordKey: string;
  trigger: HTMLButtonElement | null;
}

interface ExportData {
  filename: string;
  markdown: string;
  messageCount: number;
  imageCount: number;
}

function Preview({ file }: { file: ExportData }) {
  const preview = useRef<HTMLTextAreaElement>(null);
  const link = useRef<HTMLAnchorElement>(null);
  const [notice, setNotice] = useState('');
  const canCopy = typeof navigator.clipboard?.writeText === 'function';

  useEffect(() => {
    // 在用户点击前备好链接，手机浏览器可以直接处理真实的下载手势。
    const url = URL.createObjectURL(new Blob([file.markdown], { type: 'text/markdown;charset=utf-8' }));
    link.current!.href = url;
    return () => URL.revokeObjectURL(url);
  }, [file]);

  async function copy() {
    if (canCopy) {
      try {
        await navigator.clipboard.writeText(file.markdown);
        setNotice('已复制 Markdown 全文');
        return;
      } catch { /* 浏览器拒绝剪贴板权限时仍可手动复制 */ }
    }
    preview.current?.focus();
    preview.current?.select();
    setNotice('已全选，请使用系统的复制功能。');
  }

  return (
    <>
      <div className="min-w-0 overflow-hidden rounded-xl border border-border bg-background">
        <div className="flex items-center gap-2 border-b border-border bg-secondary px-3 py-2.5 text-xs">
          <FileText size={15} className="shrink-0 text-primary" />
          <span className="truncate" title={file.filename}>{file.filename}</span>
          <span className="ml-auto shrink-0 text-muted-foreground">{file.messageCount} 条消息</span>
        </div>
        <textarea ref={preview} readOnly aria-label="Markdown 预览" value={file.markdown}
          className="block w-full h-[clamp(5rem,calc(var(--view-height)-18rem),24rem)] resize-none overscroll-contain bg-transparent p-3 font-mono text-[13px] leading-relaxed outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/70" />
      </div>
      <p className="text-xs leading-5 text-muted-foreground" role="status">
        {notice || (file.imageCount ? `${file.imageCount} 张图片已用文字占位。` : '') + '分享前请检查正文中的个人信息。'}
      </p>
      <div className="flex gap-2 justify-end">
        <Button type="button" variant="outline" className="border-border max-sm:flex-1 max-lg:min-h-11" onClick={copy}>
          {canCopy ? <><Copy /> 复制全文</> : <><TextSelect /> 全选正文</>}
        </Button>
        <Button asChild className="max-sm:flex-1 max-lg:min-h-11">
          <a ref={link} download={file.filename}><Download /> 下载 .md</a>
        </Button>
      </div>
    </>
  );
}

export function ExportDialog({ target, onClose }: { target: ExportTarget; onClose: () => void }) {
  const [file, setFile] = useState<ExportData | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const { id, recordKey, trigger } = target;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    api<ExportData>('/api/session/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, recordKey }),
      signal,
    }).then(data => {
      if (!signal.aborted) setFile(data);
    }).catch(err => {
      if (!signal.aborted) setError(err instanceof ApiError ? err.message : '无法读取会话，请检查网络连接后重试。');
    });
    return () => controller.abort();
  }, [id, recordKey, attempt]);

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent showCloseButton={false} className="gap-3 rounded-2xl bg-card text-foreground border-border sm:max-w-xl"
        onCloseAutoFocus={event => {
          if (trigger?.isConnected) {
            event.preventDefault();
            trigger.focus({ preventScroll: true });
          }
        }}>
        <div className="flex items-center justify-between">
          <DialogTitle>导出 Markdown</DialogTitle>
          <DialogClose aria-label="关闭导出"
            className="-my-2 -mr-2 grid size-9 max-lg:size-11 place-items-center rounded-lg text-muted-foreground hover:bg-accent">
            <X size={18} />
          </DialogClose>
        </div>
        <DialogDescription className="text-xs leading-5 text-muted-foreground">
          仅导出已保存的提问和回复，保留代码块，省略思考过程和工具记录。
        </DialogDescription>
        {file ? <Preview file={file} /> : error ? (
          <div className="grid justify-items-start gap-3">
            <p role="alert" className="text-sm text-destructive">{error}</p>
            <Button type="button" className="max-lg:min-h-11" onClick={() => { setError(''); setAttempt(n => n + 1); }}>
              <RotateCw /> 重试
            </Button>
          </div>
        ) : (
          <div role="status" className="flex h-32 items-center justify-center gap-2 text-sm text-muted-foreground">
            <LoaderCircle size={16} className="animate-spin" /> 正在准备预览…
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
