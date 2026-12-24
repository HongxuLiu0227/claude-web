import type { Provider } from './types';

export const providerLabel = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
export const providerIcon: Record<Provider, string> = {
  claude: '/cli/claude.svg', codex: '/cli/codex.svg', antigravity: '/cli/antigravity.svg',
};

const effortNames: Record<string, string> = {
  none: '关闭', minimal: '最低', low: '低', medium: '中', high: '高',
  xhigh: '超高', max: '最高', ultra: '极高', persistent: '持续',
};

export function effortLabel(id: string) {
  return Object.hasOwn(effortNames, id) ? effortNames[id] : id;
}

export function permissionLabel(provider: Provider, mode: string, detail = false) {
  if (mode === 'manual') return detail ? '人工审批（由 CLI 请求确认）' : '人工审批';
  if (mode === 'bypassPermissions') return detail ? '全自动（读写执行都不问）' : '全自动';
  if (mode === 'default') return detail ? '默认（受限，大部分工具被拒）' : '默认（受限）';
  if (mode === 'acceptEdits') {
    if (provider === 'codex') return detail ? '工作区写入（沙箱内执行，不申请提权）' : '工作区写入';
    return detail ? '自动改文件（需确认的命令被拒）' : '自动改文件';
  }
  if (mode === 'plan') {
    if (provider === 'codex') return detail ? '只读沙箱（不申请提权）' : '只读沙箱';
    if (provider === 'antigravity') return detail ? '规划模式（遵循 agy 的本机规则）' : '规划模式';
    return detail ? '只读规划（只出方案不动手）' : '只读规划';
  }
  return mode;
}
