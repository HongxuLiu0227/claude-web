import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUp, ChevronRight, Folder, Folders, LoaderCircle, Search } from 'lucide-react';
import { api, ApiError } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';

type Root = { id: string; label: string; path: string };
type Page = { path: string; folders: string[]; total: number; nextOffset: number | null };
type Request = { root: Root | null; parts: string[]; query?: string; offset?: number; select?: boolean };

function fetchFolders<T>(body: object, signal: AbortSignal) {
  return api<T>('/api/folders', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal,
  });
}

export function RemoteFolderPicker({ onSelect, onCancel }: {
  onSelect: (path: string) => void;
  onCancel: () => void;
}) {
  const [request, setRequest] = useState<Request>({ root: null, parts: [] });
  const { root, parts, query = '' } = request;
  const [roots, setRoots] = useState<Root[]>([]);
  const [page, setPage] = useState<Page | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const crumbs = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const selected = useEffectEvent(onSelect);

  function load(next: Request) {
    setLoading(true);
    setError('');
    if (!next.offset && !next.select) {
      // 筛选只替换子目录，避免输入时路径忽隐忽现，导致弹窗上下跳动。
      setPage(prev => prev && next.parts === parts ? { ...prev, folders: [] } : null);
      if (list.current) list.current.scrollTop = 0;
    }
    setRequest(next);
  }

  useLayoutEffect(() => {
    if (crumbs.current) crumbs.current.scrollLeft = crumbs.current.scrollWidth;
  }, [parts]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const { root, parts, query, offset, select } = request;
    // 切换层级、继续输入或退出选择器时，取消上次查询，迟到的结果不得回填。
    const timer = setTimeout(async () => {
      try {
        if (!root) {
          const data = await fetchFolders<{ roots: Root[] }>({}, signal);
          if (!signal.aborted) setRoots(data.roots);
        } else if (select) {
          const data = await fetchFolders<{ path: string }>({ rootId: root.id, parts, select }, signal);
          if (!signal.aborted) selected(data.path);
        } else {
          const data = await fetchFolders<Page>({ rootId: root.id, parts, query, offset }, signal);
          if (!signal.aborted) {
            setPage(prev => offset && prev
              ? { ...data, folders: [...new Set([...prev.folders, ...data.folders])] }
              : data);
          }
        }
      } catch (e) {
        if (!signal.aborted) setError(e instanceof ApiError ? e.message : '无法连接远程电脑，请重试。');
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    }, query && !offset && !select ? 180 : 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [request]);

  function goTo(depth: number) {
    load(depth < 0 ? { root: null, parts: [] } : { root, parts: parts.slice(0, depth) });
  }

  const empty = root ? !page?.folders.length : !roots.length;
  const nextOffset = page?.nextOffset;
  const row = 'flex items-center gap-3 w-full text-left px-3 py-2.5 min-h-11 hover:bg-accent focus-visible:bg-accent';
  const crumb = 'flex items-center shrink-0 gap-1.5 px-1.5 h-9 max-lg:h-11 rounded-md hover:bg-accent hover:text-foreground';
  return (
    <div data-folder-picker className="grid grid-cols-1 gap-3 min-w-0">
      <DialogHeader className="text-left">
        <DialogTitle className="pr-6">选择工作目录</DialogTitle>
        <DialogDescription className="text-xs">
          {root ? '点文件夹进入下一级，选好后返回新建对话。' : '从远程电脑上的以下位置开始浏览。'}
        </DialogDescription>
      </DialogHeader>
      {root && (
        <>
          <nav aria-label="目录路径" className="flex items-center gap-1 min-w-0">
            <Button type="button" variant="outline" size="icon" aria-label="返回上一级"
              className="shrink-0 max-lg:size-11" onClick={() => goTo(parts.length - 1)}>
              <ArrowUp />
            </Button>
            <div ref={crumbs} className="flex items-center overflow-x-auto overscroll-contain text-sm text-muted-foreground">
              <button type="button" data-folder-breadcrumb="-1" className={crumb} onClick={() => goTo(-1)}>
                <Folders className="size-4" />全部位置
              </button>
              {[root.label, ...parts].map((name, depth) => (
                <button type="button" key={depth} data-folder-breadcrumb={depth}
                  aria-current={depth === parts.length ? 'location' : undefined}
                  className={crumb + ' aria-[current=location]:text-foreground'} onClick={() => goTo(depth)}>
                  <ChevronRight className="size-3.5 text-muted-foreground" />
                  <span className="max-w-40 truncate" title={name}>{name}</span>
                </button>
              ))}
            </div>
          </nav>
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 size-4 text-muted-foreground" />
            <Input type="search" aria-label="筛选当前目录" placeholder="筛选当前目录…" autoComplete="off"
              className="pl-9 max-lg:h-11" value={query} maxLength={255}
              onChange={e => load({ root, parts, query: e.target.value })} />
          </div>
        </>
      )}
      <div ref={list} aria-busy={loading}
        className="h-[clamp(7rem,calc(var(--view-height)-20rem),17rem)] overflow-y-auto overscroll-contain rounded-xl border border-border bg-background/40 text-sm">
        {!root && !loading && roots.map(item => (
          <button type="button" key={item.id} data-folder-root={item.id} className={row}
            onClick={() => load({ root: item, parts: [] })}>
            <Folder className="size-5 shrink-0 text-primary" />
            <span className="flex-1 min-w-0 wrap-anywhere">
              <span className="font-medium">{item.label}</span>
              <span className="block text-xs font-mono text-muted-foreground whitespace-pre-wrap">{item.path}</span>
            </span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
          </button>
        ))}
        {page?.folders.map(name => (
          <button type="button" key={name} data-folder-name={name} className={row}
            onClick={() => load({ root, parts: [...parts, name] })}>
            <Folder className="size-4.5 shrink-0 text-primary" />
            <span className="flex-1 min-w-0 wrap-anywhere whitespace-pre-wrap">{name}</span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
          </button>
        ))}
        {loading && (
          <div role="status" className="flex items-center justify-center p-5 gap-2 text-muted-foreground">
            <LoaderCircle className="size-4 animate-spin" />{request.select ? '正在确认目录…' : '正在读取目录…'}
          </div>
        )}
        {!loading && !error && empty && (
          <div role="status" className="grid place-items-center h-full p-3 text-center text-muted-foreground">
            {!root ? '暂无可浏览的位置，取消后可手动填写路径。' : query ? '没有匹配的文件夹' : '没有可浏览的子目录'}
          </div>
        )}
        {!loading && !error && nextOffset != null && (
          <Button type="button" variant="ghost" className="w-full text-primary max-lg:h-11"
            onClick={() => load({ root, parts, query, offset: nextOffset })}>加载更多</Button>
        )}
      </div>
      {error && (
        <div role="alert" className="flex items-center gap-2 text-destructive text-sm">
          <span className="flex-1 wrap-anywhere">{error}</span>
          <Button type="button" variant="outline" className="max-lg:h-11" onClick={() => load({ ...request })}>重试</Button>
        </div>
      )}
      {page && (
        <div data-folder-path className="max-h-16 overflow-y-auto text-muted-foreground font-mono text-xs wrap-anywhere whitespace-pre-wrap">
          {page.path}
        </div>
      )}
      <div className="flex items-center justify-end gap-2">
        {page && !loading && !error && <span className="mr-auto text-xs text-muted-foreground">{page.total} 个文件夹</span>}
        <Button type="button" variant="ghost" className="max-lg:h-11" onClick={onCancel}>取消</Button>
        <Button type="button" className="max-lg:h-11" disabled={!page || loading || !!error}
          onClick={() => load({ root, parts, query, select: true })}>选择当前目录</Button>
      </div>
    </div>
  );
}
