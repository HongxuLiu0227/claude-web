/* 运行指示：脉冲圆点 + 秒数 + 思考 token 数（1 秒一跳） */
import { useEffect, useState } from 'react';
import { useStore } from '@/lib/store';

export function RunningIndicator() {
  const info = useStore((s) => s.runningInfo);
  const [, tick] = useState(0);

  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);

  if (!info) return null;
  const secs = Math.round((Date.now() - info.startedAt) / 1000);
  let label = 'Claude 正在工作…';
  if (secs >= 2) label += ` ${secs}s`;
  if (info.thinkingTokens) label += ` · 思考 ${info.thinkingTokens.toLocaleString()} tokens`;

  return (
    <div className="flex items-center gap-2 py-1 text-xs text-muted-foreground">
      <span className="run-dot" />
      <span>{label}</span>
    </div>
  );
}
