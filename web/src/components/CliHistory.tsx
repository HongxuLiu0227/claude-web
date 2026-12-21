import { useEffect, useRef, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import { api } from '@/lib/api';
import { providerLabel } from '@/lib/providers';
import { ProviderIcon } from '@/components/ProviderIcon';
import { openSession } from '@/lib/sessions';
import { getState, setState } from '@/lib/store';
import type { Provider } from '@/lib/types';
import { Button } from './ui/button';
import { DialogHeader, DialogTitle, DialogDescription, DialogFooter } from './ui/dialog';

interface Page {
  sessions: { id: string; title: string; mtime: number | null }[];
  nextCursor?: string;
}

export function CliHistory({ provider, cwd, back }: { provider: Provider; cwd: string; back: () => void }) {
  const [page, setPage] = useState<Page>();
  const [cursor, setCursor] = useState<string>();
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  const [opening, setOpening] = useState('');
  const controller = useRef<AbortController | null>(null);

  useEffect(() => {
    const request = new AbortController();
    controller.current = request;
    api<Page>('/api/cli/sessions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider, cwd, cursor }), signal: request.signal,
    }).then(data => {
      if (!request.signal.aborted) setPage(data);
    }).catch(e => {
      if (!request.signal.aborted) setError(e.message);
    });
    return () => request.abort();
  }, [cursor, cwd, provider, retry]);

  const load = (next?: string) => {
    setPage(undefined);
    setError('');
    setCursor(next);
    setRetry(n => n + 1);
  };

  const choose = async (sessionId: string) => {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || opening) return;
    setError('');
    setOpening(sessionId);
    try {
      const ref = await api<{ id: string; recordKey: string }>('/api/cli/sessions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, cwd, cursor, sessionId }), signal,
      });
      if (signal.aborted) return;
      await openSession({ ...ref, cwd }, signal);
      if (!signal.aborted && getState().sessionId === ref.id) setState({ newChatOpen: false });
    } catch (e) {
      if (!signal.aborted) setError((e as Error).message);
    } finally {
      if (!signal.aborted) setOpening('');
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2 max-sm:justify-center">
          <ProviderIcon provider={provider} className="size-5 shrink-0" />
          {providerLabel[provider]} 终端会话
        </DialogTitle>
        <DialogDescription>选择一条会话导入对话文字并继续。已导入的会话会打开网页记录。</DialogDescription>
      </DialogHeader>
      <div className="font-mono text-xs text-muted-foreground truncate" title={cwd}>{cwd}</div>
      <div className="min-h-16 max-h-[min(50dvh,22rem)] overflow-y-auto overscroll-contain">
        {!page && !error && <p role="status" className="flex items-center gap-2 text-sm"><LoaderCircle className="size-4 animate-spin" />正在读取…</p>}
        {page?.sessions.length === 0 && <p className="text-sm text-muted-foreground">没有找到此目录的终端会话。</p>}
        {page?.sessions.map(s => (
          <button key={s.id} type="button" disabled={!!opening} onClick={() => void choose(s.id)}
            className="flex w-full items-center gap-3 text-left text-sm px-2 py-3 rounded-lg hover:bg-accent disabled:opacity-70">
            <span className="min-w-0 flex-1 truncate">{s.title}</span>
            {opening === s.id ? <LoaderCircle className="size-4 animate-spin" /> :
              <span className="text-xs text-muted-foreground">{s.mtime ? new Date(s.mtime).toLocaleDateString() : ''}</span>}
          </button>
        ))}
      </div>
      {error && <p role="alert" className="text-xs text-destructive wrap-anywhere">{error}</p>}
      <DialogFooter className="flex-row">
        <Button type="button" variant="ghost" onClick={back}>返回</Button>
        {(cursor || error) && <Button type="button" variant="outline" disabled={!!opening} onClick={() => load()}>{error ? '重试' : '回到首页'}</Button>}
        {page?.nextCursor && <Button type="button" disabled={!!opening} onClick={() => load(page.nextCursor)}>下一页</Button>}
      </DialogFooter>
    </>
  );
}
