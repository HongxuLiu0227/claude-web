import { useEffect, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, FolderOpen, ShieldQuestion, X } from 'lucide-react';
import { ApiError } from '@/lib/api';
import { useStore } from '@/lib/store';
import { decideApproval } from '@/lib/stream';
import type { Approval } from '@/lib/types';
import { Button } from './ui/button';
import { ErrorBoundary } from './ErrorBoundary';

const code = 'whitespace-pre-wrap wrap-anywhere font-mono text-xs leading-5';

// 用纯文本完整展示待执行内容，保留换行。Edit 是替换片段，Write 是写入全文。
function Preview({ approval }: { approval: Approval }) {
  const { toolName, input } = approval;
  const description = approval.description || (typeof input.description === 'string' && input.description);
  const raw = <pre className={code}>{JSON.stringify(input, null, 2)}</pre>;
  const path = typeof input.file_path === 'string' && input.file_path;
  let content;
  if (toolName === 'Bash' && typeof input.command === 'string') {
    content = <pre className={code}>{input.command}</pre>;
  } else if (toolName === 'Edit' && path && typeof input.old_string === 'string' && typeof input.new_string === 'string') {
    content = (
      <>
        <div className="mb-1 font-mono wrap-anywhere">{path}</div>
        {input.replace_all === true && <div className="mb-1 text-amber">替换所有匹配项</div>}
        <div className="flex gap-2 rounded-t-md bg-destructive/10 px-2 py-1" aria-label="替换前">
          <span className="text-destructive">−</span><pre className={code}>{input.old_string}</pre>
        </div>
        <div className="flex gap-2 rounded-b-md bg-green/10 px-2 py-1" aria-label="替换后">
          <span className="text-green">+</span><pre className={code}>{input.new_string}</pre>
        </div>
      </>
    );
  } else if (toolName === 'Write' && path && typeof input.content === 'string') {
    content = (
      <>
        <div className="mb-1 wrap-anywhere">写入全文 · <span className="font-mono">{path}</span></div>
        <pre className={code}>{input.content}</pre>
      </>
    );
  }
  return (
    <>
      <div className="rounded-lg bg-background px-3 py-2">{content ?? raw}</div>
      {description && <div className="mt-2 wrap-anywhere text-muted-foreground">{description}</div>}
      {content && (
        <details className="mt-1">
          <summary className="w-fit cursor-pointer py-1 text-muted-foreground hover:text-foreground">完整参数</summary>
          {raw}
        </details>
      )}
    </>
  );
}

interface CardProps {
  approval: Approval;
  index: number;
  count: number;
  select: (index: number) => void;
}

function ApprovalCard({ approval, index, count, select }: CardProps) {
  const chatId = useStore(s => s.chatId);
  const [ready, setReady] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const locked = useRef(false);

  // 两条审批可能出现在相同位置。换卡后暂缓启用按钮，防止双击或连点批准下一项。
  useEffect(() => {
    const delay = setTimeout(() => setReady(true), 450);
    return () => clearTimeout(delay);
  }, []);

  const submit = async (decision: 'allow' | 'deny') => {
    if (!ready || locked.current) return;
    locked.current = true;
    setSending(true);
    setError('');
    try {
      await decideApproval(chatId, approval.id, decision);
      // 成功后保留锁，等待服务端推送的审批列表移除此项。
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '未收到审批结果，请核对当前状态后再试。');
      locked.current = false;
      setSending(false);
    }
  };

  return (
    <article data-approval-id={approval.id}
      className="flex min-h-0 flex-col rounded-2xl border border-amber/40 bg-card text-xs leading-5 shadow-sm">
      <div className="min-h-0 overflow-y-auto overscroll-contain px-3 pt-2 pb-1.5 md:px-4">
        <div className="mb-1 flex items-center justify-between gap-2 font-medium">
          <div className="flex min-w-0 items-center gap-2" role="status">
            <ShieldQuestion size={17} className="shrink-0 text-amber" />
            <span className="shrink-0 text-sm">等待审批</span>
            <span className="rounded-md bg-amber/10 px-1.5 font-mono wrap-anywhere">{approval.toolName}</span>
          </div>
          {count > 1 && (
            <div className="flex shrink-0 items-center text-muted-foreground tabular-nums">
              <Button variant="ghost" size="icon-sm" className="max-md:size-11" aria-label="上一项审批"
                disabled={sending || index === 0} onClick={() => select(index - 1)}><ChevronLeft /></Button>
              {index + 1} / {count}
              <Button variant="ghost" size="icon-sm" className="max-md:size-11" aria-label="下一项审批"
                disabled={sending || index === count - 1} onClick={() => select(index + 1)}><ChevronRight /></Button>
            </div>
          )}
        </div>
        {approval.commandCwd !== undefined && (
          <div className="mb-1 flex items-start gap-1.5 font-medium">
            <FolderOpen size={14} className="mt-0.5 shrink-0" />
            <span className="shrink-0">命令目录</span>
            <span className="font-mono whitespace-pre-wrap wrap-anywhere">{approval.commandCwd ?? 'CLI 未提供'}</span>
          </div>
        )}
        {approval.sessionCwd && approval.commandCwd !== approval.sessionCwd && (
          <div className="mb-1 flex items-start gap-1.5 text-muted-foreground">
            <FolderOpen size={14} className="mt-0.5 shrink-0" />
            <span className="shrink-0">会话目录</span>
            <span className="font-mono whitespace-pre-wrap wrap-anywhere">{approval.sessionCwd}</span>
          </div>
        )}
        <Preview approval={approval} />
      </div>
      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-3 py-2 md:px-4">
        {error && <span role="alert" className="min-w-0 max-h-11 flex-1 overflow-y-auto wrap-anywhere text-destructive">{error}</span>}
        {sending && <span role="status" className="mr-auto text-muted-foreground">提交中…</span>}
        <Button type="button" data-approval-decision="deny" disabled={!ready || sending}
          variant="outline" className="max-md:min-h-11" onClick={() => void submit('deny')}>
          <X /> 拒绝
        </Button>
        <Button type="button" data-approval-decision="allow" disabled={!ready || sending}
          className="max-md:min-h-11" onClick={() => void submit('allow')}>
          <Check /> 允许本次
        </Button>
      </div>
    </article>
  );
}

/** 固定在输入区上方，虚拟列表滚动、重新挂载和历史重读都不会生成审批卡片。 */
export function ApprovalPanel() {
  const items = useStore(s => s.approvals);
  const loginRequired = useStore(s => s.loginRequired);
  const [selected, setSelected] = useState('');
  if (!items.length || loginRequired) return null;
  const index = Math.max(0, items.findIndex(a => a.id === selected));
  const active = items[index];
  return (
    <div data-approvals className="mx-auto flex max-h-[min(50cqh,26rem)] min-h-0 w-full max-w-[932px] flex-col px-2.5 md:px-4">
      <ErrorBoundary key={active.id} message="无法显示审批内容，请停止本轮操作。">
        <ApprovalCard approval={active} index={index} count={items.length} select={i => setSelected(items[i].id)} />
      </ErrorBoundary>
    </div>
  );
}
