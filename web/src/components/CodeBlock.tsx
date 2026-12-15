/* 代码块：头部条（语言名 + 复制按钮）+ shiki 高亮，高亮未完成前渲染纯文本兜底。
 * 亮暗主题跟随全局：暗色 tokyo-night / 亮色 github-light。 */
import { useEffect, useState } from 'react';
import { getHighlighter, normLang, shikiTheme } from '@/lib/shiki';
import { useStore } from '@/lib/store';
import { CopyButton } from './CopyButton';

export function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const theme = useStore((s) => s.theme);
  const [html, setHtml] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    getHighlighter()
      .then((h) => {
        try {
          const out = h.codeToHtml(code, { lang: normLang(lang), theme: shikiTheme(theme) });
          if (alive) setHtml(out);
        } catch { /* 高亮失败就用兜底纯文本 */ }
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [code, lang, theme]);

  return (
    <div className="code">
      <div className="code-head">
        <span className="truncate">{lang || 'text'}</span>
        <CopyButton label="复制代码" caption="复制" text={code} />
      </div>
      {html
        ? <div dangerouslySetInnerHTML={{ __html: html }} />
        : <pre><code>{code}</code></pre>}
    </div>
  );
}
