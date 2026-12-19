/* 运行指示：脉冲圆点 + 秒数 + 思考 token 数（1 秒一跳） */
import { useEffect, useState } from 'react';
import { useStore } from '@/lib/store';
import { providerLabel } from '@/lib/providers';

export function RunningIndicator() {
  const provider = useStore(s => s.provider);
  const info = useStore((s) => s.approvals.length ? null : s.runningInfo);
  const startedAt = info?.startedAt ?? null;
  const [now, setNow] = useState<number | null>(null);

  useEffect(() => {
    if (startedAt === null) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [startedAt]);

  if (!info) return null;
  const secs = now !== null ? Math.max(0, Math.round((now - info.startedAt) / 1000)) : 0;
  let label = providerLabel[provider] + ' 正在工作…';
  if (secs >= 2) label += ` ${secs}s`;
  if (info.thinkingTokens) label += ` · 思考 ${info.thinkingTokens.toLocaleString()} tokens`;

  return (
    <div className="flex items-center gap-2 py-1 text-xs text-muted-foreground">
      <span className="run-dot" />
      <span>{label}</span>
    </div>
  );
}
