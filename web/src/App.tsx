/* 应用骨架 + boot 逻辑：
 * 令牌初始化 → bootstrap → 恢复上次会话（LS cw.current）→ 会话列表 → 全局事件订阅 */
import { useEffect, useLayoutEffect, useState } from 'react';
import { api, initToken } from '@/lib/api';
import { initTheme } from '@/lib/theme';
import { applyBoot, LS, setState, settingsFor, useStore } from '@/lib/store';
import type { BootInfo, Provider } from '@/lib/types';
import { providerIcon, providerLabel } from '@/lib/providers';
import { loadSessions, openSession, setHint } from '@/lib/sessions';
import { closeChatSSE, connectChatSSE, send } from '@/lib/stream';
import { connectGlobalEvents } from '@/lib/globalevents';
import { Sidebar } from '@/components/Sidebar';
import { TopBar } from '@/components/TopBar';
import { ChatView } from '@/components/ChatView';
import { ApprovalPanel } from '@/components/ApprovalPanel';
import { Composer } from '@/components/Composer';
import { NewChatDialog } from '@/components/NewChatDialog';
import { SettingsDialog } from '@/components/SettingsDialog';
import { LoginDialog } from '@/components/LoginDialog';
import { ImageLightbox } from '@/components/ImageLightbox';
import { ErrorBoundary } from '@/components/ErrorBoundary';

function boot() {
  initToken();
  initTheme();

  api<BootInfo>('/api/bootstrap')
    .then((b) => {
      applyBoot(b);
      if (!b.claudeVersion && !b.providers?.some(p => p.version)) {
        setHint('未检测到可用的 CLI，请在主机终端运行 npm run doctor 查看诊断', true);
      }
    })
    .catch((e) => setHint('无法连接服务端：' + (e as Error).message, true));

  /* 恢复上次的会话状态 */
  const saved = LS.get<{
    provider?: Provider;
    chatId: string; cwd: string; sessionId: string | null; recordKey?: string;
    mode: string; model: string; effort?: string; extra: string; pendingApproval?: boolean;
  } | null>('current', null);
  if (saved && saved.chatId) {
    const provider = saved.provider ?? 'claude';
    const settings = settingsFor(null, provider);
    setState({ provider, settings, mode: saved.mode || settings.defPerm });
    if (saved.sessionId) {
      void openSession({
        id: saved.sessionId, cwd: saved.cwd, recordKey: saved.recordKey,
        restoreMode: saved.mode,
        pendingChatId: saved.pendingApproval ? saved.chatId : undefined,
      });
    } else {
      setState({ chatId: saved.chatId, cwd: saved.cwd });
      if (saved.pendingApproval || provider !== 'claude') void connectChatSSE();
    }
  }

  void loadSessions();

  /* 兜底轮询：WebSocket 推送之外，可见时每 60s 刷一次列表 */
  const poll = setInterval(() => {
    if (document.visibilityState === 'visible') void loadSessions();
  }, 60000);

  const onUnload = () => closeChatSSE();
  window.addEventListener('beforeunload', onUnload);
  return () => {
    clearInterval(poll);
    window.removeEventListener('beforeunload', onUnload);
    closeChatSSE();
  };
}

/* 调试/自动化测试钩子（纯本机工具，页面本来就只服务 127.0.0.1） */
(window as unknown as Record<string, unknown>).__cw = { useStore, send, reconnect: connectChatSSE };

// 软键盘可能只缩小可见区域，或把它向下平移。变量放在 html 上供弹窗 Portal 共用。
function trackViewport() {
  const viewport = window.visualViewport;
  if (!viewport) return;
  const style = document.documentElement.style;
  const sync = () => {
    if (Math.abs(viewport.scale - 1) > 0.01 || !viewport.height) return;
    style.setProperty('--view-height', viewport.height + 'px');
    style.setProperty('--view-top', viewport.offsetTop + 'px');
  };
  sync();
  viewport.addEventListener('resize', sync);
  viewport.addEventListener('scroll', sync);
  return () => {
    viewport.removeEventListener('resize', sync);
    viewport.removeEventListener('scroll', sync);
    style.removeProperty('--view-height');
    style.removeProperty('--view-top');
  };
}

function AppContent() {
  const [scrollSlot, setScrollSlot] = useState<HTMLDivElement | null>(null);
  const loginRequired = useStore(s => s.loginRequired);
  const provider = useStore(s => s.provider);
  useEffect(() => {
    const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (icon) icon.href = providerIcon[provider];
    document.title = providerLabel[provider] + ' Web';
  }, [provider]);
  useLayoutEffect(trackViewport, []);
  useEffect(boot, []);
  useEffect(() => {
    if (loginRequired) return;
    const globalEvents = connectGlobalEvents();
    return () => globalEvents.close();
  }, [loginRequired]);

  return (
    <div className="h-full flex text-foreground bg-background">
      <Sidebar />
      <main className="flex-1 min-w-0 flex flex-col [container:chat/size]">
        <TopBar />
        <div className="flex-1 min-h-0">
          <ChatView scrollSlot={scrollSlot} />
        </div>
        <ApprovalPanel />
        <Composer scrollSlotRef={setScrollSlot} />
      </main>
      <NewChatDialog />
      <SettingsDialog />
      <LoginDialog />
      <ImageLightbox />
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary message="页面暂时无法显示，请重试。">
      <AppContent />
    </ErrorBoundary>
  );
}
