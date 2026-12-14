/* 顶栏：☰(移动端)、cwd、会话/模型元信息、状态 pill、成本 pill、权限模式下拉、设置按钮 */
import { LogOut, Menu, Moon, Power, Settings as SettingsIcon, Sun } from 'lucide-react';
import { setState, useStore } from '@/lib/store';
import { persist, setHint } from '@/lib/sessions';
import { closeChatSSE, closeProcess } from '@/lib/stream';
import { toggleTheme } from '@/lib/theme';
import { cn } from '@/lib/utils';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select';

const STATUS_TEXT: Record<string, string> = {
  idle: '空闲',
  starting: '启动中',
  running: '生成中',
  error: '出错',
};

const MODE_LABEL: Record<string, string> = {
  bypassPermissions: '全自动',
  acceptEdits: '自动改文件',
  default: '默认（受限）',
  plan: '只读规划',
};

/* 常量放组件外：zustand selector 必须返回稳定引用，否则每次渲染产生新数组会死循环 */
const DEFAULT_PERMS = ['bypassPermissions', 'acceptEdits', 'default', 'plan'];

function resolveContextWindow(modelId: string, specifiedModel: string, tokens: number, reported: number): number {
  if (reported > 0 && reported >= tokens) return reported;
  const tag = `${modelId} ${specifiedModel}`.toLowerCase();
  if (tag.includes('[1m]') || /\b1m\b/.test(tag) || tokens > 200_000) return 1_000_000;
  return 200_000;
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(2).replace(/\.?0+$/, '') + 'M';
  if (n >= 10_000) return (n / 1_000).toFixed(1).replace(/\.0$/, '') + 'k';
  if (n >= 1_000) return (n / 1_000).toFixed(1) + 'k';
  return String(n);
}

export function TopBar() {
  const cwd = useStore((s) => s.cwd);
  const sessionId = useStore((s) => s.sessionId);
  const modelId = useStore((s) => s.modelId);
  const specifiedModel = useStore((s) => s.settings.model);
  const status = useStore((s) => s.status);
  const procAlive = useStore((s) => s.procAlive);
  const cost = useStore((s) => s.cost);
  const contextTokens = useStore((s) => s.contextTokens);
  const contextWindow = useStore((s) => s.contextWindow);
  const mode = useStore((s) => s.mode);
  const theme = useStore((s) => s.theme);
  const permModes = useStore((s) => s.boot?.permissionModes ?? DEFAULT_PERMS);
  const cookieAuth = useStore((s) => !!s.boot?.cookieAuth);

  const logout = async () => {
    setState({ loginRequired: true });
    closeChatSSE();
    try { await fetch('/api/logout', { method: 'POST' }); } catch { /* ignore */ }
  };

  const busy = status === 'running' || status === 'starting';
  const ctxLimit = resolveContextWindow(modelId, specifiedModel, contextTokens, contextWindow);
  const ctxPct = contextTokens > 0 ? Math.min(100, Math.max(1, Math.round((contextTokens / ctxLimit) * 100))) : 0;

  const metaBits = [
    sessionId ? `会话 ${sessionId.slice(0, 8)}` : '',
    modelId ? `模型 ${modelId}` : '',
    specifiedModel ? `指定 ${specifiedModel}` : '',
  ].filter(Boolean).join(' · ');

  return (
    <header className="shrink-0 h-14 flex items-center gap-3 px-4 border-b border-border bg-card/60 backdrop-blur">
      <button
        type="button"
        className="md:hidden text-muted-foreground hover:text-foreground"
        onClick={() => setState({ sidebarOpen: true })}
        title="会话列表"
      >
        <Menu size={18} />
      </button>

      <div className="flex-1 min-w-0">
        <div className="font-mono text-xs truncate" title={cwd}>{cwd || '未选择工作目录'}</div>
        <div className="text-xs text-muted-foreground truncate">{metaBits}</div>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        <span className={cn(
          'text-xs px-2 py-1 rounded-full border',
          status === 'idle' && 'text-green border-green/30',
          busy && 'text-primary border-primary/30 animate-pulse',
          status === 'error' && 'text-destructive border-destructive/30',
        )}>
          {STATUS_TEXT[status] || '空闲'}
        </span>
        <span className="text-xs px-2 py-1 rounded-full border border-border text-muted-foreground font-mono">
          ${(cost || 0).toFixed(4)}
        </span>
        {contextTokens > 0 && (
          <span
            title={`当前上下文约 ${contextTokens.toLocaleString()} / ${ctxLimit.toLocaleString()} tokens (${ctxPct}%)${ctxPct >= 80 ? ' · 接近上限，建议发 /compact 压缩' : ''}`}
            className={cn(
              'text-xs px-2 py-1 rounded-full border font-mono transition-colors',
              ctxPct >= 85
                ? 'border-destructive/45 text-destructive bg-destructive/10'
                : ctxPct >= 65
                  ? 'border-amber/40 text-amber bg-amber/5'
                  : 'border-border text-muted-foreground',
            )}
          >
            {formatCompactTokens(contextTokens)} · {ctxPct}%
          </span>
        )}

        <Select
          value={mode}
          onValueChange={(v) => {
            // modeUserSet：用户显式选择后，state 广播不再覆盖（广播的是进程实际配置）
            setState({ mode: v, modeUserSet: true });
            persist();
            setHint('权限模式已切换，下一条消息生效');
          }}
        >
          <SelectTrigger className="h-8 w-[110px] text-xs border-border bg-transparent">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {permModes.map((m) => (
              <SelectItem key={m} value={m} className="text-xs">
                {MODE_LABEL[m] || m}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {procAlive && (
          <button
            type="button"
            className="text-muted-foreground hover:text-amber transition-colors"
            onClick={() => void closeProcess()}
            title="释放后台 claude 进程（保留对话记录，下次发消息自动恢复）"
          >
            <Power size={16} />
          </button>
        )}

        <button
          type="button"
          className="text-muted-foreground hover:text-foreground transition-colors"
          onClick={toggleTheme}
          title={theme === 'dark' ? '切换亮色主题' : '切换暗色主题'}
        >
          {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
        </button>

        <button
          type="button"
          className="text-muted-foreground hover:text-foreground transition-colors"
          onClick={() => setState({ settingsOpen: true })}
          title="设置（模型 / 额外参数 / 默认权限）"
        >
          <SettingsIcon size={16} />
        </button>

        {cookieAuth && (
          <button
            type="button"
            className="text-muted-foreground hover:text-destructive transition-colors"
            onClick={() => void logout()}
            title="退出登录"
          >
            <LogOut size={16} />
          </button>
        )}
      </div>
    </header>
  );
}
