/* 顶栏：☰(移动端)、cwd、会话/模型元信息、状态 pill、成本 pill、权限模式下拉、设置按钮 */
import { ChevronDown, Ellipsis, LogOut, Menu, Moon, Power, Settings as SettingsIcon, Sun } from 'lucide-react';
import { DropdownMenu } from 'radix-ui';
import { setState, useStore } from '@/lib/store';
import { persist, setHint } from '@/lib/sessions';
import { effortLabel, permissionLabel, providerLabel } from '@/lib/providers';
import { ProviderIcon } from '@/components/ProviderIcon';
import { QuotaButton } from '@/components/QuotaButton';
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

const DEFAULT_PERMS = ['bypassPermissions', 'manual', 'acceptEdits', 'default', 'plan'];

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
  const activeEffort = useStore(s => s.activeEffort);
  const specifiedEffort = useStore(s => s.settings.effort);
  const status = useStore((s) => s.status);
  const waiting = useStore((s) => !!s.approvals.length);
  const procAlive = useStore((s) => s.procAlive);
  const cost = useStore((s) => s.cost);
  const contextTokens = useStore((s) => s.contextTokens);
  const contextWindow = useStore((s) => s.contextWindow);
  const mode = useStore((s) => s.mode);
  const theme = useStore((s) => s.theme);
  const boot = useStore((s) => s.boot);
  const provider = useStore(s => s.provider);
  const cli = boot?.providers?.find(p => p.id === provider);
  const loggedOut = useStore(s => s.loginRequired);
  const showQuota = !!(boot?.quota && cli?.version && !loggedOut);
  const permModes = cli?.permissionModes ?? boot?.permissionModes ?? DEFAULT_PERMS;
  const cookieAuth = boot?.cookieAuth;

  const logout = async () => {
    setState({ loginRequired: true });
    closeChatSSE();
    try { await fetch('/api/logout', { method: 'POST' }); } catch { /* ignore */ }
  };

  const busy = status === 'running' || status === 'starting';
  const ctxLimit = provider === 'claude' ? resolveContextWindow(modelId, specifiedModel, contextTokens, contextWindow) : contextWindow;
  const estimate = contextWindow === ctxLimit ? '' : '约 ';
  const ctxPct = contextTokens > 0 && ctxLimit > 0 ? Math.min(100, Math.max(1, Math.round((contextTokens / ctxLimit) * 100))) : 0;
  const usage = [
    provider === 'claude' && '$' + (cost || 0).toFixed(4),
    contextTokens > 0 && '上下文 ' + formatCompactTokens(contextTokens) + (ctxLimit ? ' / ' + estimate + formatCompactTokens(ctxLimit) : ''),
  ].filter(Boolean).join(' · ');

  const effort = effortLabel(activeEffort || specifiedEffort || '');
  const mobileDetails = [effort, ctxPct && `上下文 ${estimate}${ctxPct}%`].filter(Boolean).join(' · ');
  const metaBits = [
    cli?.name ?? providerLabel[provider],
    effort ? `思考 ${effort}` : boot?.modelOptions ? '思考 默认' : '',
    activeEffort && activeEffort !== specifiedEffort ? `下轮 ${specifiedEffort ? effortLabel(specifiedEffort) : 'CLI 默认'}` : '',
    modelId ? `模型 ${modelId}` : '',
    specifiedModel && specifiedModel !== modelId ? `指定 ${specifiedModel}` : '',
    sessionId ? `会话 ${sessionId.split(':').at(-1)?.slice(0, 8)}` : '',
  ].filter(Boolean).join(' · ');
  const folder = cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd || '未选择工作目录';
  const actions = [
    ...(procAlive ? [{
      label: '释放后台进程', title: '释放后台进程（保留对话记录，下次发消息自动恢复）',
      icon: Power, run: () => void closeProcess(), color: 'hover:text-amber',
    }] : []),
    { label: theme === 'dark' ? '切换亮色主题' : '切换暗色主题',
      icon: theme === 'dark' ? Sun : Moon, run: toggleTheme },
    { label: '设置', title: provider === 'claude' ? '设置（模型 / 思考强度 / 额外参数 / 默认权限）' : '设置（模型 / 思考强度 / 默认权限）',
      icon: SettingsIcon, run: () => setState({ settingsOpen: true }) },
    ...(cookieAuth ? [{
      label: '退出登录', icon: LogOut, run: () => void logout(), color: 'hover:text-destructive',
    }] : []),
  ];

  return (
    <header className="shrink-0 h-14 flex items-center gap-1 px-2 lg:gap-3 lg:px-4 border-b border-border bg-card/60 backdrop-blur">
      <button
        type="button"
        className="lg:hidden size-10 inline-flex items-center justify-center text-muted-foreground hover:text-foreground"
        onClick={() => setState({ sidebarOpen: true })}
        title="会话列表"
      >
        <Menu size={18} />
      </button>

      <button type="button" className="flex-1 min-w-0 text-left group py-1.5"
        title="选择模型和思考强度" onClick={() => setState({ settingsOpen: true })}>
        <span className="block font-mono text-xs truncate" title={cwd}>
          <span className="lg:hidden">{folder}</span>
          <span className="hidden lg:inline">{cwd || '未选择工作目录'}</span>
        </span>
        <span className="flex items-center gap-1 text-xs text-muted-foreground group-hover:text-foreground">
          <ProviderIcon provider={provider} className="size-3.5 shrink-0" />
          <span className="hidden lg:block truncate" title={metaBits}>{metaBits}</span>
          {showQuota && status !== 'idle' ? (
            <span className={cn('lg:hidden truncate', status === 'error' ? 'text-destructive' : waiting ? 'text-amber' : 'text-primary')}>
              {waiting ? '等待审批' : STATUS_TEXT[status]}
            </span>
          ) : <span className={cn('lg:hidden truncate', ctxPct >= 85 && 'text-destructive')}>
            <span className={cn(mobileDetails && 'max-sm:sr-only')}>{providerLabel[provider]}{mobileDetails && ' · '}</span>
            {mobileDetails}
          </span>}
          <ChevronDown size={12} className="shrink-0" />
        </span>
      </button>

      <div className="flex items-center gap-1 lg:gap-2 shrink-0">
        {showQuota && <QuotaButton key={provider} provider={provider} />}
        <span className={cn(
          'text-xs px-2 py-1 rounded-full border',
          showQuota && 'max-lg:sr-only',
          status === 'idle' && 'text-green border-green/30',
          busy && !waiting && 'text-primary border-primary/30 animate-pulse',
          waiting && 'text-amber border-amber/40 bg-amber/10',
          status === 'error' && 'text-destructive border-destructive/30',
        )}>
          {waiting ? '等待审批' : STATUS_TEXT[status] || '空闲'}
        </span>
        {provider === 'claude' && <span className="hidden lg:inline text-xs px-2 py-1 rounded-full border border-border text-muted-foreground font-mono">
          ${(cost || 0).toFixed(4)}
        </span>}
        {contextTokens > 0 && (
          <span
            title={ctxLimit ? `当前上下文 ${contextTokens.toLocaleString()} / ${estimate}${ctxLimit.toLocaleString()} tokens (${ctxPct}%)${ctxPct >= 80 && !estimate && provider === 'claude' ? ' · 接近上限，建议发 /compact 压缩' : ''}` : usage}
            className={cn(
              'hidden lg:inline text-xs px-2 py-1 rounded-full border font-mono transition-colors',
              ctxPct >= 85
                ? 'border-destructive/45 text-destructive bg-destructive/10'
                : ctxPct >= 65
                  ? 'border-amber/40 text-amber bg-amber/5'
                  : 'border-border text-muted-foreground',
            )}
          >
            {estimate}{formatCompactTokens(contextTokens)}{ctxPct ? ` · ${ctxPct}%` : ' tokens'}
          </span>
        )}

        <Select
          disabled={!boot}
          value={mode}
          onValueChange={(v) => {
            // modeUserSet：用户显式选择后，state 广播不再覆盖（广播的是进程实际配置）
            setState({ mode: v, modeUserSet: true });
            persist();
            setHint('权限模式已切换，下一条消息生效');
          }}
        >
          <SelectTrigger className="h-8 w-[110px] max-sm:w-[96px] max-sm:px-2 max-sm:gap-1 text-xs border-border bg-transparent">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {permModes.map((m) => (
              <SelectItem key={m} value={m} className="text-xs">
                {permissionLabel(provider, m)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {actions.map(({ label, title, icon: Icon, run, color }) => (
          <button
            key={label}
            type="button"
            className={cn('hidden lg:block text-muted-foreground transition-colors', color || 'hover:text-foreground')}
            onClick={run}
            title={title || label}
          >
            <Icon size={16} />
          </button>
        ))}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger
            className="lg:hidden size-10 inline-flex items-center justify-center rounded-lg hover:bg-accent"
            title="更多操作" aria-label="更多操作"
          >
            <Ellipsis size={19} />
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content align="end" sideOffset={6} collisionPadding={8}
              className="z-50 w-64 max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto rounded-xl border bg-popover p-1.5 text-popover-foreground shadow-lg">
              <DropdownMenu.Label className="px-3 py-2 text-xs leading-5 text-muted-foreground break-all">
                <div>{cwd}</div>
                <div>{metaBits}</div>
                {usage && <div>{usage}</div>}
              </DropdownMenu.Label>
              <DropdownMenu.Separator className="my-1 h-px bg-border" />
              {actions.map(({ label, icon: Icon, run }) => (
                <DropdownMenu.Item key={label} onSelect={run}
                  className="flex min-h-11 items-center gap-3 rounded-lg px-3 text-sm outline-none data-highlighted:bg-accent">
                  <Icon size={16} /> {label}
                </DropdownMenu.Item>
              ))}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>
    </header>
  );
}
