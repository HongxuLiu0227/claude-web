import { useCallback, useEffect, useRef, useState } from 'react';
import { Gauge, RefreshCw } from 'lucide-react';
import { api } from '@/lib/api';
import { providerLabel } from '@/lib/providers';
import { useStore } from '@/lib/store';
import type { Provider } from '@/lib/types';
import { cn } from '@/lib/utils';
import { ProviderIcon } from './ProviderIcon';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from './ui/dialog';

interface QuotaWindow {
  id: string;
  label: string;
  modelScope?: string;
  remainingPercent?: number;
  remainingCount?: number;
  totalCount?: number;
  resetAt?: number;
  status?: 'allowed' | 'allowed_warning' | 'rejected';
}

interface Quota {
  provider: Provider;
  windows: QuotaWindow[];
  updatedAt: number;
  source?: 'event';
  message?: string;
  credits?: string;
  unlimited?: boolean;
}

function remaining(row: QuotaWindow) {
  if (row.status === 'rejected' && row.remainingPercent !== 0) return '已受限';
  if (row.remainingPercent != null) {
    const n = row.remainingPercent;
    return n > 0 && n < 0.1 ? '<0.1%' : Number(n.toFixed(1)) + '%';
  }
  if (row.remainingCount != null) {
    return row.remainingCount + (row.totalCount != null ? ' / ' + row.totalCount : '') + ' 次';
  }
  if (row.status === 'allowed_warning') return '接近上限';
  return '可用，未提供比例';
}

function claudeFamily(model: string) {
  return model.trim().toLowerCase().match(/^(?:claude[- ])?(?:\d+(?:[.-]\d+)*[- ])?(opus|sonnet|haiku|fable)\b/)?.[1];
}

// 不能拿另一模型组的额度代表当前模型。无法确认分组时只显示入口。
function applies(row: QuotaWindow, provider: Provider, model: string) {
  if (provider === 'antigravity') {
    if (/^gemini/i.test(model)) return row.id.startsWith('gemini-');
    if (/^(claude|gpt)/i.test(model)) return row.id.startsWith('3p-');
    return false;
  }
  if (provider === 'codex') return row.id === 'primary' || row.id === 'secondary';
  if (row.modelScope) {
    const family = claudeFamily(model);
    return !!family && claudeFamily(row.modelScope) === family;
  }
  return row.id === 'five_hour' || row.id === 'seven_day';
}

const dateTime = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});

function QuotaRow({ row }: { row: QuotaWindow }) {
  const percent = row.remainingPercent ?? (row.totalCount && row.totalCount > 0 && row.remainingCount != null
    ? row.remainingCount / row.totalCount * 100 : undefined);
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span className="min-w-0 break-words">{row.label}</span>
        <span className="shrink-0 font-medium tabular-nums">{remaining(row)}</span>
      </div>
      {percent != null && <div className="h-1.5 rounded-full overflow-hidden bg-secondary"
        role="meter" aria-label={row.label + '剩余比例'} aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
        <div className={cn('h-full rounded-full', percent <= 10 ? 'bg-destructive' : percent <= 25 ? 'bg-amber' : 'bg-primary')}
          style={{ width: percent + '%' }} />
      </div>}
      {row.resetAt && <div className="text-xs text-muted-foreground">{dateTime.format(row.resetAt)} 重置</div>}
    </div>
  );
}

// 父组件用 provider 作 key。切换 CLI 或退出登录时，取消旧页面的读取，避免串台。
export function QuotaButton({ provider }: { provider: Provider }) {
  const [data, setData] = useState<Quota>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(Date.now);
  const request = useRef<AbortController | null>(null);
  const busy = useStore(s => s.status === 'running' || s.status === 'starting');
  const wasBusy = useRef(busy);
  const [finishedAt, setFinishedAt] = useState(0);
  const model = useStore(s => s.modelId || s.settings.model);

  const load = useCallback(async (refresh = false) => {
    if (request.current) return;
    setNow(Date.now());
    if (document.hidden) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    try {
      const next = await api<Quota>('/api/cli/quota', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, refresh }), signal: controller.signal,
      });
      if (next.provider !== provider || !Array.isArray(next.windows)) throw new Error();
      if (!controller.signal.aborted) { setData(next); setFailed(false); setNow(Date.now()); }
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (request.current === controller) { request.current = null; setLoading(false); }
    }
  }, [provider]);

  useEffect(() => {
    const sync = () => { void load(); };
    sync();
    document.addEventListener('visibilitychange', sync);
    const timer = setInterval(sync, 5 * 60_000);
    return () => {
      document.removeEventListener('visibilitychange', sync);
      clearInterval(timer);
      request.current?.abort();
      request.current = null;
    };
  }, [load]);

  useEffect(() => {
    if (wasBusy.current && !busy) setFinishedAt(Date.now());
    wasBusy.current = busy;
  }, [busy]);

  // 对话可能比首次查询更早结束，等在途读取和服务端的短冷却结束后再刷新。
  useEffect(() => {
    if (!finishedAt || busy || loading) return;
    const timer = setTimeout(() => {
      setFinishedAt(0);
      void load(true);
    }, Math.max(0, finishedAt + 10_500 - Date.now()));
    return () => clearTimeout(timer);
  }, [busy, finishedAt, loading, load]);

  const rows = (data?.windows || []).filter(w => !w.resetAt || w.resetAt > now);
  const nextReset = Math.min(...rows.map(w => w.resetAt ?? Infinity));
  useEffect(() => {
    if (!Number.isFinite(nextReset)) return;
    const timer = setTimeout(() => void load(true), Math.min(2_147_483_647, Math.max(0, nextReset + 500 - Date.now())));
    return () => clearTimeout(timer);
  }, [nextReset, load]);

  const unknownGroup = provider === 'claude' && rows.some(w => w.modelScope) && !claudeFamily(model);
  const current = unknownGroup ? [] : rows.filter(w => applies(w, provider, model));
  const blocked = current.find(w => w.status === 'rejected');
  const lowest = current.filter(w => w.remainingPercent != null).sort((a, b) => a.remainingPercent! - b.remainingPercent!)[0];
  const selected = failed ? undefined : blocked || lowest;
  const summary = selected && remaining(selected);
  const caption = selected && (provider === 'codex' ? '通用额度 · ' : '') + selected.label;
  return (
    <Dialog onOpenChange={open => { if (open) void load(); }}>
      <DialogTrigger title={caption ? caption + ' · ' + summary : '查看剩余额度'}
        aria-label={'查看' + providerLabel[provider] + '剩余额度' + (summary || '')} data-quota={provider}
        className="flex h-10 items-center rounded-lg px-1 hover:bg-accent text-xs tabular-nums">
        <span className={cn('flex items-center gap-1', failed ? 'text-muted-foreground'
          : blocked || (lowest?.remainingPercent ?? 100) <= 10 ? 'text-destructive' : 'text-foreground')}>
          <Gauge size={15} className="max-sm:hidden" />
          额度{summary && <span>{summary}</span>}
        </span>
      </DialogTrigger>
      <DialogContent className="sm:max-w-sm gap-5">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ProviderIcon provider={provider} className="size-5" />{providerLabel[provider]} 剩余额度
          </DialogTitle>
          <DialogDescription className="text-xs text-left">
            {unknownGroup ? '暂时无法确定当前模型组，请查看各组明细。'
              : caption ? '顶栏显示' + caption + '的剩余情况。' : '按账号可用的额度周期显示。'}
            时间按当前设备时区显示。
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4" aria-live="polite">
          {failed && <p className="text-sm text-amber">{data ? '刷新失败，以下是上次读取的结果。' : '暂时无法读取额度，请检查主机上的 CLI 版本和登录状态。'}</p>}
          {!data && loading && <p className="text-sm text-muted-foreground">正在读取额度…</p>}
          {rows.map(row => <QuotaRow key={row.id} row={row} />)}
          {(data?.credits != null || data?.unlimited) && <div className="flex justify-between text-sm">
            <span>剩余点数</span><span className="tabular-nums">{data.unlimited ? '不限' : data.credits}</span>
          </div>}
          {data && !rows.length && !data.unlimited && data.credits == null &&
            <p className="text-sm text-muted-foreground">{data.message || '当前账号未提供额度数据。'}</p>}
        </div>
        <div className="flex items-center justify-between gap-2 border-t border-border pt-2 text-xs text-muted-foreground">
          <span>{data && (data.source === 'event' ? '对话报告于 ' : '更新于 ') + dateTime.format(data.updatedAt)}</span>
          <button type="button" className="flex items-center gap-1.5 h-10 px-2 rounded-lg hover:bg-accent disabled:opacity-60"
            disabled={loading} onClick={() => void load(true)}>
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />{loading ? '刷新中' : '刷新'}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
