/* 代码块：头部条（语言名 + 复制按钮）+ shiki 高亮，高亮未完成前渲染纯文本兜底。
 * 亮暗主题跟随全局：暗色 tokyo-night / 亮色 github-light。 */
import { useEffect, useState } from 'react';
import { getHighlighter, normLang, shikiTheme } from '@/lib/shiki';
import { useStore } from '@/lib/store';

export function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const theme = useStore((s) => s.theme);
  const [html, setHtml] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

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

  const copy = async () => {
    try { await navigator.clipboard.writeText(code); } catch { /* ignore */ }
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };

  return (
    <div className="code">
      <div className="code-head">
        <span>{lang || 'text'}</span>
        <button type="button" className="code-copy" onClick={copy}>
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      {html
        ? <div dangerouslySetInnerHTML={{ __html: html }} />
        : <pre><code>{code}</code></pre>}
    </div>
  );
}
