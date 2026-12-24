'use strict';
/* 默认在独立空目录中查询 CLI。导入终端历史时使用已核验的项目目录。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { buildEnv, command } = require('./providers');
const { createRpc } = require('./rpc');
const { trackHelper } = require('./cli-helpers');

async function withCliRpc(provider, signal = AbortSignal.timeout(20000), callback, { project, handler } = {}) {
  if (!['antigravity', 'codex'].includes(provider)) throw new Error('不支持此 CLI');
  signal.throwIfAborted();
  const acp = provider === 'antigravity';
  const { cmd, args } = command(provider, [acp ? 'acp' : 'app-server']);
  const cwd = project ?? fs.mkdtempSync(path.join(os.tmpdir(), 'cw-probe-'));
  const cleanup = project != null ? undefined : () => fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 2 });
  let proc;
  try {
    proc = trackHelper(spawn(cmd, args, { cwd, env: buildEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }), cleanup);
  } catch (err) {
    await cleanup?.();
    throw err;
  }
  const rpc = createRpc(acp, frame => {
    if (!proc.stdin.writable) return false;
    proc.stdin.write(JSON.stringify(frame) + '\n');
    return true;
  });
  const reader = createInterface({ input: proc.stdout });
  const receiver = handler ?? { notify() {}, request: () => false };
  reader.on('line', line => {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    rpc.receive(frame, receiver);
  });
  proc.once('error', rpc.close);
  proc.stdin.on('error', rpc.close);
  proc.once('close', rpc.close);
  signal.addEventListener('abort', rpc.close, { once: true });
  try {
    const init = await rpc.initialize();
    const result = await callback(rpc, init, cwd);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener('abort', rpc.close);
    rpc.close();
    reader.close();
    proc.stdin.end();
    const force = setTimeout(() => proc.kill('SIGKILL'), 2000);
    force.unref();
    proc.once('close', () => clearTimeout(force));
  }
}

module.exports = { withCliRpc };
