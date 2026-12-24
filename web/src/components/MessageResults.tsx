import { useEffect, useRef, useState } from 'react';
import { LoaderCircle, RefreshCw } from 'lucide-react';
import { api } from '@/lib/api';
import { openSession } from '@/lib/sessions';
import { providerLabel } from '@/lib/providers';
import { ProviderIcon } from '@/components/ProviderIcon';
import type { MessageHit } from '@/lib/types';
import { cn } from '@/lib/utils';

interface Page {
  hits: MessageHit[];
  hasMore: boolean;
  skipped: number;
}

const keyOf = (hit: MessageHit) => hit.recordKey + ':' + hit.index;

// 父组件以关键词和筛选条件为 key。条件变化立即卸载旧结果，并取消还在途的请求。
export function MessageResults({ query, favoritesOnly }: { query: string; favoritesOnly: boolean }) {
  const [page, setPage] = useState<Page>({ hits: [], hasMore: false, skipped: 0 });
  const [request, setRequest] = useState({ offset: 0, delay: 300 });
  const [nextOffset, setNextOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState('');
  const [openError, setOpenError] = useState('');
  const selection = useRef<AbortController | null>(null);
  const [opening, setOpening] = useState(false);

  useEffect(() => () => selection.current?.abort(), []);

  useEffect(() => {
    if (!query || query.length > 120) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const result = await api<Page>('/api/sessions/search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query, favoritesOnly, offset: request.offset }),
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setNextOffset(request.offset + result.hits.length);
        setPage(previous => {
          if (!request.offset) return result;
          // 翻页期间其他设备可能追加消息，避免重复显示前一页的条目。
          const seen = new Set(previous.hits.map(keyOf));
          return { ...result, hits: [...previous.hits, ...result.hits.filter(h => !seen.has(keyOf(h)))] };
        });
      } catch (e) {
        if (!controller.signal.aborted) setError((e as Error).message);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, request.delay);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, favoritesOnly, request]);

  function load(offset: number) {
    if (offset === 0) {
      selection.current?.abort();
      setOpening(false);
      setPage({ hits: [], hasMore: false, skipped: 0 });
    }
    setOpenError('');
    setError('');
    setLoading(true);
    setRequest({ offset, delay: 0 });
  }

  async function select(hit: MessageHit) {
    selection.current?.abort();
    const controller = new AbortController();
    selection.current = controller;
    setSelected(keyOf(hit));
    setOpening(true);
    setOpenError('');
    const message = await openSession(hit, controller.signal);
    if (controller.signal.aborted) return;
    setOpening(false);
    setOpenError(message || '');
  }

  if (!query || query.length > 120) {
    return (
      <p className="px-3 py-7 text-center text-xs leading-6 text-muted-foreground" role="status">
        {!query ? <>输入关键词，搜索{favoritesOnly ? '收藏会话中的' : ''}历史消息<br />包括你的提问和助手的回复</> : '请将关键词缩短到 120 个字符以内'}
      </p>
    );
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-2 pb-2" aria-label="消息搜索结果">
      <div className="search-summary flex items-center justify-between px-2 text-xs text-muted-foreground">
        <span role="status">{loading ? '正在搜索…' : error ? '搜索失败' : page.hits.length
          ? `已显示 ${page.hits.length} 条消息` : '没有匹配的消息'}</span>
        <button type="button" title="刷新搜索结果" aria-label="刷新搜索结果" disabled={loading}
          className="grid size-8 max-lg:size-11 place-items-center rounded-lg hover:bg-accent"
          onClick={() => load(0)}>
          {loading ? <LoaderCircle size={14} className="animate-spin" /> : <RefreshCw size={14} />}
        </button>
      </div>
      {page.skipped > 0 && (
        <p className="px-2 pb-2 text-xs text-muted-foreground">已跳过 {page.skipped} 个有冲突或无法读取的会话</p>
      )}
      {page.hits.map(hit => {
        const key = keyOf(hit);
        const active = selected === key;
        return (
          <div key={key}>
            <button type="button" data-search-hit={hit.id + ':' + hit.index}
              onClick={() => void select(hit)}
              className={cn('search-hit block w-full rounded-lg px-3 py-2.5 mb-1 text-left hover:bg-accent/60',
                active && 'bg-accent')}>
              <span className="flex items-center gap-2 text-xs text-muted-foreground">
                <span className="flex shrink-0 items-center gap-1 font-medium text-primary">
                  {hit.role === 'user' ? '你' : <>
                    <ProviderIcon provider={hit.provider ?? 'claude'} className="size-3.5" />
                    {providerLabel[hit.provider ?? 'claude']}
                  </>}
                </span>
                <span className="truncate" title={hit.cwd}>{hit.title}</span>
                {active && opening && <LoaderCircle size={13} className="shrink-0 animate-spin" aria-label="打开中" />}
              </span>
              <span className="block mt-1 text-[13px] leading-5 wrap-anywhere">
                {hit.before}<mark className="rounded-sm bg-amber/25 text-foreground">{hit.match}</mark>{hit.after}
              </span>
            </button>
            {active && openError && <p role="alert" className="px-3 pb-2 text-xs text-destructive">{openError}</p>}
          </div>
        );
      })}
      {error && <p role="alert" className="px-2 py-2 text-xs text-destructive">{error}</p>}
      {(page.hasMore || error) && (
        <button type="button" disabled={loading}
          className="w-full rounded-lg py-3 text-xs text-primary hover:bg-accent disabled:opacity-60"
          onClick={() => load(error ? request.offset : nextOffset)}>
          {loading ? '正在搜索…' : error ? '重试' : '加载更多'}
        </button>
      )}
    </div>
  );
}
