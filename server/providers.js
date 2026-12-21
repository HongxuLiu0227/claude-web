'use strict';
/* 只信任主机启动时配置的可执行文件。浏览器只能选择已知的 CLI。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { argv, PERMISSION_MODES, REMOTE_CAP, ALLOW_REMOTE_BYPASS } = require('./config');

const windows = process.platform === 'win32';
const home = os.homedir();
const bins = [
  path.join(home, '.local', 'bin'),
  path.join(home, '.npm-global', 'bin'),
  ...(windows ? [
    path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'agy', 'bin'),
    path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'npm'),
    path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Programs', 'claude'),
  ] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']),
];

function buildEnv() {
  const env = { ...process.env, FORCE_COLOR: '0' };
  // 网页凭据不属于 CLI 登录配置，也不应传给工具子进程。
  delete env.CLAUDE_WEB_PASSWORD;
  delete env.CLAUDE_WEB_TOKEN;
  if (!windows) env.PATH = [...bins, env.PATH || ''].join(path.delimiter);
  return env;
}

function available(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch { return false; }
}

// Windows npm 的 .cmd 需要 shell。直接启动已知入口，避免命令转义和残留的 cmd 进程。
function npmEntry(dir, name) {
  if (name === 'codex') {
    const pkg = path.join(dir, 'node_modules', '@openai', 'codex');
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    const vendor = path.join(pkg, 'node_modules', '@openai', 'codex-win32-' + process.arch,
      'vendor', arch + '-pc-windows-msvc');
    for (const sub of ['bin', 'codex']) {
      const exe = path.join(vendor, sub, 'codex.exe');
      if (available(exe)) return exe;
    }
    return path.join(pkg, 'bin', 'codex.js');
  }
  if (name === 'claude') return path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
}

function findBin(name, override) {
  let executable = name;
  if (override) {
    if (typeof override !== 'string') throw new Error('请提供 ' + name + ' 可执行文件路径');
    if (windows && /[\\/]/.test(override) && /\.cmd$/i.test(override)) {
      const entry = npmEntry(path.dirname(path.resolve(override)), name);
      if (entry && available(entry)) return entry;
    }
    if (/[\\/]/.test(override) || /\.(cjs|mjs|js)$/i.test(override)) return path.resolve(override);
    executable = windows ? override.replace(/\.(exe|cmd)$/i, '') : override;
  }

  const dirs = [...bins, ...(process.env.PATH || '').split(path.delimiter)];
  if (name === 'claude') {
    for (const root of [path.join(home, '.npm-global'), process.env.APPDATA && path.join(process.env.APPDATA, 'npm')]) {
      if (root) dirs.push(path.join(root, 'node_modules', '@anthropic-ai', 'claude-code', 'bin'));
    }
  }
  for (const dir of new Set(dirs)) {
    if (!path.isAbsolute(dir)) continue;
    const exe = path.join(dir, windows ? executable + '.exe' : executable);
    if (available(exe)) return exe;
    if (windows && executable === name && available(path.join(dir, name + '.cmd'))) {
      const entry = npmEntry(dir, name);
      if (entry && available(entry)) return entry;
    }
  }
  // 不把未解析的命令交给 spawn，以免在用户选择的工作目录里找到同名程序。
  return null;
}

const rpcModes = ['manual', 'acceptEdits', 'plan', 'bypassPermissions'];
const providers = {
  claude: { name: 'Claude Code', bin: findBin('claude', argv.claude || process.env.CLAUDE_EXE), modes: PERMISSION_MODES },
  codex: { name: 'Codex CLI', bin: findBin('codex', argv.codex || process.env.CODEX_EXE), modes: rpcModes },
  antigravity: { name: 'Antigravity CLI', bin: findBin('agy',
    argv.agy || argv.antigravity || process.env.AGY_EXE || process.env.ANTIGRAVITY_EXE), modes: rpcModes },
};

function command(provider, args) {
  const { bin } = providers[provider];
  if (!bin) throw new Error('未检测到 ' + providers[provider].name + '，请运行 npm run doctor');
  return /\.(cjs|mjs|js)$/i.test(bin) ? { cmd: process.execPath, args: [bin, ...args] } : { cmd: bin, args };
}

function probeVersion(provider) {
  if (!providers[provider].bin) return null;
  const { cmd, args } = command(provider, ['--version']);
  return new Promise(resolve => {
    execFile(cmd, args, { windowsHide: true, env: buildEnv(), timeout: 10000, maxBuffer: 8192 },
      (err, stdout) => resolve(err ? null : stdout.trim() || null));
  });
}

let probes;
function probeProviders() {
  return probes ??= Promise.all(Object.entries(providers).map(async ([id, p]) => ({
    id, name: p.name, bin: p.bin || (id === 'antigravity' ? 'agy' : id), version: await probeVersion(id),
    permissionModes: p.modes.filter(m => m !== 'bypassPermissions' || !REMOTE_CAP || ALLOW_REMOTE_BYPASS),
  })));
}

module.exports = { providers, buildEnv, command, probeProviders };
