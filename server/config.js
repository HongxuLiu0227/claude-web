'use strict';
/* 集中配置：启动参数、路径、常量。所有模块共享这一份。 */
const os = require('os');
const path = require('path');
const crypto = require('crypto');

function parseArgv(list) {
  const out = {};
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (!a.startsWith('--')) continue;
    const inlineRoot = a.startsWith('--browse-root=');
    const key = inlineRoot ? 'browse-root' : a.slice(2);
    const next = list[i + 1];
    const value = inlineRoot ? a.slice('--browse-root='.length)
      : next && !next.startsWith('--') ? list[++i] : true;
    if (key === 'browse-root') {
      if (value === true || !value.trim()) throw new Error('--browse-root 需要一个目录路径');
      (out[key] ??= []).push(value);
    } else out[key] = value;
  }
  return out;
}

const argv = parseArgv(process.argv.slice(2));

const ROOT = path.join(__dirname, '..');
const WEB_DIST = path.join(ROOT, 'web', 'dist');
const CLAUDE_HOME = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const PROJECTS_DIR = path.join(CLAUDE_HOME, 'projects');
const DATA_DIR = path.join(os.homedir(), '.claude-web');

const PORT = Number(argv.port || process.env.PORT || 7788);
/** 监听地址：默认仅本机。--host 0.0.0.0 暴露到局域网（公网访问请用 --tunnel） */
const HOST = String(argv.host || process.env.HOST || '127.0.0.1');

/** 空闲多少分钟后挂起 claude 子进程（下次发消息用 --resume 无痕接回）；0 = 不挂起 */
const IDLE_TIMEOUT_MIN = argv['idle-timeout'] !== undefined ? Number(argv['idle-timeout']) : 15;

const PERMISSION_MODES = ['manual', 'bypassPermissions', 'acceptEdits', 'default', 'plan'];

/** 访问令牌：--token 参数 > CLAUDE_WEB_TOKEN 环境变量 > 启动时随机生成 */
const TOKEN = String(argv.token || process.env.CLAUDE_WEB_TOKEN || crypto.randomBytes(24).toString('base64url'));

/** 登录密码：--password > CLAUDE_WEB_PASSWORD > 与 TOKEN 相同（随机 token 即密码） */
const PASSWORD = String(argv.password || process.env.CLAUDE_WEB_PASSWORD || TOKEN);

/** 远程加固：开了隧道就认为存在远程访问，默认把「全自动」降级（--allow-remote-bypass 解除）。
 * 'none' 是不拉起隧道的测试值，但同样启用加固语义；
 * 其他部署方式（自建反代、--host 0.0.0.0 等）可用 --secure-remote 显式启用同一策略。 */
const REMOTE_CAP = !!argv.tunnel || !!argv['secure-remote'];
const ALLOW_REMOTE_BYPASS = !!argv['allow-remote-bypass'];

/** 只信任明确配置的本机代理。普通直连不读转发头；Cloudflare 专用头不能用于其他代理。 */
const tunnelProvider = argv.tunnel && argv.tunnel !== 'none' ? String(argv.tunnel).toLowerCase() : '';
const TRUST_PROXY = String(argv['trust-proxy'] || (tunnelProvider
  ? (tunnelProvider.startsWith('local') ? 'loopback' : 'cloudflare') : 'none')).toLowerCase();
if (!['none', 'loopback', 'cloudflare'].includes(TRUST_PROXY)) {
  throw new Error('--trust-proxy 必须为 none、loopback 或 cloudflare');
}

module.exports = {
  argv, ROOT, WEB_DIST, CLAUDE_HOME, PROJECTS_DIR, DATA_DIR,
  PORT, HOST, IDLE_TIMEOUT_MIN, PERMISSION_MODES, TOKEN, PASSWORD,
  REMOTE_CAP, ALLOW_REMOTE_BYPASS, TRUST_PROXY,
};
