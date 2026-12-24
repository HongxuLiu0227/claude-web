'use strict';
/* 版本、模型、额度和终端历史的短期进程。即使请求已经返回，也跟踪到管道关闭。 */
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const children = new Set();
const pending = new Set();
let stopping = false;

function follow(task) {
  pending.add(task);
  const done = () => pending.delete(task);
  task.then(done, done);
  return task;
}

function kill(child) {
  if (child.exitCode == null && child.signalCode == null) {
    try { child.kill('SIGKILL'); } catch { /* 等待 close 或关停期限 */ }
  }
}

function trackHelper(child, cleanup) {
  children.add(child);
  follow(new Promise(resolve => child.once('close', () => {
    children.delete(child);
    resolve(cleanup?.());
  })));
  if (stopping) kill(child);
  return child;
}

function inTempDir(prefix, callback) {
  return follow((async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    try {
      if (stopping) throw new Error('服务正在退出');
      return await callback(cwd);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
    }
  })());
}

function execHelper(cmd, args, { timeout, ...options }, input) {
  return new Promise((resolve, reject) => {
    if (stopping) return reject(new Error('服务正在退出'));
    const child = trackHelper(execFile(cmd, args, { ...options, windowsHide: true, killSignal: 'SIGKILL' },
      (err, stdout) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(stdout);
      }));
    // execFile 内置超时只发信号，回调还会等进程及其管道关闭。单独限制请求等待时间。
    const timer = setTimeout(() => {
      kill(child);
      reject(new Error('等待 CLI 响应超时'));
    }, timeout);
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

async function shutdownHelpers() {
  stopping = true;
  for (const child of children) kill(child);
  let timer;
  await Promise.race([
    Promise.allSettled([...pending]),
    new Promise(resolve => { timer = setTimeout(resolve, 2600); }),
  ]);
  clearTimeout(timer);
}

module.exports = { execHelper, inTempDir, trackHelper, shutdownHelpers };
