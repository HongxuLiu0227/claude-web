'use strict';
/* 在独立空目录中查询 CLI，不发送提示词或批准工具请求。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { buildEnv, command } = require('./providers');
const { createRpc } = require('./rpc');

async function withCliRpc(provider, signal = AbortSignal.timeout(20000), callback) {
  if (!['antigravity', 'codex'].includes(provider)) throw new Error('不支持此 CLI');
  signal.throwIfAborted();
  const acp = provider === 'antigravity';
  const { cmd, args } = command(provider, [acp ? 'acp' : 'app-server']);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-probe-'));
  const proc = spawn(cmd, args, { cwd, env: buildEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const rpc = createRpc(acp, frame => {
    if (!proc.stdin.writable) return false;
    proc.stdin.write(JSON.stringify(frame) + '\n');
    return true;
  });
  const reader = createInterface({ input: proc.stdout });
  const handler = { notify() {}, request: () => false };
  reader.on('line', line => {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    rpc.receive(frame, handler);
  });
  proc.once('error', rpc.close);
  proc.stdin.on('error', rpc.close);
  proc.once('close', () => {
    rpc.close();
    fs.rmdir(cwd, () => {}); // 只移除本次创建的空目录。
  });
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
