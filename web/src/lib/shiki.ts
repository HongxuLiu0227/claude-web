/* Shiki 高亮：VS Code 同款引擎，tokyo-night 主题与本站配色一致。
 * createHighlighter 的注册表形式让各语言成为懒加载 chunk：
 * 主包只有 shiki 核心，语言按需加载（已验证比静态 import 全部语言的主包小 4 倍）。 */
import { createHighlighter, type Highlighter } from 'shiki';

const LANGS = [
  'javascript', 'typescript', 'jsx', 'tsx', 'json', 'jsonc',
  'bash', 'shell', 'zsh', 'powershell',
  'python', 'html', 'css', 'scss', 'markdown',
  'yaml', 'toml', 'xml', 'sql', 'dockerfile', 'makefile',
  'go', 'rust', 'java', 'c', 'cpp', 'csharp',
  'ruby', 'php', 'swift', 'kotlin', 'lua', 'perl', 'r',
  'diff', 'vue', 'text',
];

const ALIAS: Record<string, string> = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript',
  ts: 'typescript', mts: 'typescript', cts: 'typescript',
  py: 'python', sh: 'bash', yml: 'yaml', md: 'markdown',
  'c++': 'cpp', 'c#': 'csharp', cs: 'csharp',
  golang: 'go', rs: 'rust', kt: 'kotlin', ps1: 'powershell',
  docker: 'dockerfile', mk: 'makefile',
};

let promise: Promise<Highlighter> | null = null;

export function getHighlighter(): Promise<Highlighter> {
  if (!promise) {
    // 亮暗双主题：暗色沿用 Tokyo Night（与本站暗色一致），亮色用 GitHub Light
    promise = createHighlighter({ themes: ['tokyo-night', 'github-light'], langs: LANGS });
  }
  return promise;
}

export function shikiTheme(mode: 'light' | 'dark'): string {
  return mode === 'dark' ? 'tokyo-night' : 'github-light';
}

export function normLang(lang: string): string {
  const l = (lang || '').toLowerCase();
  const mapped = ALIAS[l] || l || 'text';
  return LANGS.includes(mapped) ? mapped : 'text';
}
