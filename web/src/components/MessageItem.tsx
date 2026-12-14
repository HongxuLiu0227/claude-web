/* 单条消息渲染：用户气泡 / 助手块序列 / 系统通知。
 * live 表示这是正在进行的流式回合（工具卡片显示「执行中…」而非「已完成」）。 */
import { memo } from 'react';
import type { Msg } from '@/lib/types';
import { Markdown } from './Markdown';
import { ThinkingBlock } from './ThinkingBlock';
import { ToolCard } from './ToolCard';
import { RunningIndicator } from './RunningIndicator';
import { cn } from '@/lib/utils';

const BlockView = memo(function BlockView({
  block,
  live,
}: {
  block: NonNullable<Msg['blocks']>[number];
  live: boolean;
}) {
  if (block.type === 'thinking') return <ThinkingBlock text={block.text} />;
  if (block.type === 'tool_use') return <ToolCard block={block} pending={live} />;
  /* 流式中的 text 块（done 显式为 false）渲染纯文本（便宜），之后 markdown 重渲染。
   * 历史会话的块没有 done 字段（undefined），视为已完成，直接 markdown——
   * 不能用 !done 判断，否则历史会被误判为流式而显示源码。 */
  if (block.done === false) {
    return <div className="whitespace-pre-wrap text-[14.5px] leading-[1.75]">{block.text}</div>;
  }
  return <Markdown text={block.text} />;
});

export const MessageItem = memo(function MessageItem({ msg, live }: { msg: Msg; live: boolean }) {
  if (msg.role === 'system') {
    return (
      <div className={cn('mx-auto max-w-[900px] px-6 py-1 text-center text-xs', msg.isError ? 'text-destructive' : 'text-muted-foreground')}>
        {msg.text}
      </div>
    );
  }

  if (msg.role === 'user') {
    const text = (msg.blocks || [])
      .map((b) => (b.type === 'text' ? b.text : ''))
      .filter(Boolean)
      .join('\n\n');
    return (
      <div className="mx-auto max-w-[900px] px-6 py-2 flex justify-end">
        <div className={cn(
          'max-w-[85%] rounded-[14px_14px_4px_14px] px-4 py-2.5 bg-gradient-to-br from-primary/25 to-primary/10 border',
          msg.failed ? 'border-destructive/50' : 'border-primary/20',
        )}>
          {msg.failed && (
            <div className="text-[11px] text-destructive mb-1">未发送 · 可复制后重发</div>
          )}
          <Markdown text={text} />
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-[900px] px-6 py-2">
      {live && <RunningIndicator />}
      {(msg.blocks || []).map((b, i) => (
        <BlockView key={i} block={b} live={live && !!b && b.type === 'tool_use'} />
      ))}
    </div>
  );
});
