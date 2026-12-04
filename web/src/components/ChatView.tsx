/* 消息区：react-virtuoso 虚拟滚动（长会话秒开），贴底自动跟随（阈值 160px，与旧版一致） */
import { Virtuoso } from 'react-virtuoso';
import { useStore } from '@/lib/store';
import { MessageItem } from './MessageItem';

export function ChatView() {
  const messages = useStore((s) => s.messages);
  const running = useStore((s) => s.runningInfo !== null);
  const chatId = useStore((s) => s.chatId);

  if (!messages.length) return <EmptyState />;

  return (
    <Virtuoso
      /* key=chatId：切换会话时强制重挂载，让 initialTopMostItemIndex 重新生效（跳到最底部）；
       * 同一会话内的增量刷新不重挂载 → 滚动位置天然保持 */
      key={chatId}
      className="h-full"
      data={messages}
      initialTopMostItemIndex={messages.length - 1}
      followOutput="auto"
      atBottomThreshold={160}
      itemContent={(index, msg) => (
        <MessageItem msg={msg} live={running && index === messages.length - 1} />
      )}
    />
  );
}

function EmptyState() {
  return (
    <div className="h-full flex flex-col items-center justify-center gap-3 text-muted-foreground select-none">
      <div className="text-5xl text-primary drop-shadow-[0_0_24px_rgba(122,162,247,0.45)]">✦</div>
      <div className="text-base font-medium">开始一个新的对话</div>
      <div className="text-xs">点右上角 ＋ 选择工作目录 · Enter 发送 / Shift+Enter 换行</div>
    </div>
  );
}
