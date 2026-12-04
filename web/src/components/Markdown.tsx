/* Markdown 渲染：react-markdown + GFM（表格/删除线/任务列表），替代旧版 140 行自研引擎 */
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { CodeBlock } from './CodeBlock';

export function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          /* 块级代码交给 CodeBlock（自带 pre 和头部条），剥掉默认 pre 包装 */
          pre: ({ children }) => <>{children}</>,
          code: ({ className, children }) => {
            const m = /language-([\w+#.-]+)/.exec(className || '');
            const text = String(children);
            if (m || text.includes('\n')) {
              return <CodeBlock lang={m?.[1] || ''} code={text.replace(/\n$/, '')} />;
            }
            return <code>{children}</code>;
          },
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
