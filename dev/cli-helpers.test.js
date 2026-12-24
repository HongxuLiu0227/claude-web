'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { providers, probeProviders } = require('../server/providers');
const { readNativeSessions } = require('../server/cli-history');
const { readModelOptions } = require('../server/model-options');
const { shutdownAll } = require('../server/claude');

test('独立限制版本探测时间，关停时回收卡住的历史和模型查询及临时目录', { timeout: 16000 }, async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-helper-test-'));
  const mock = path.join(cwd, 'slow.cjs');
  const log = path.join(cwd, 'children.jsonl');
  const records = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [];
  const bins = Object.values(providers).map(p => p.bin);
  t.after(() => {
    Object.values(providers).forEach((p, i) => { p.bin = bins[i]; });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 4 });
  });
  fs.writeFileSync(mock, `
    process.on('SIGTERM', () => {});
    const fs = require('node:fs');
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, cwd: process.cwd() }) + '\\n');
    setTimeout(() => process.exit(1), 15000);
    process.stdin.resume();
  `);
  providers.claude.bin = providers.codex.bin = path.join(__dirname, 'mock-agent.js');
  providers.antigravity.bin = mock;
  const started = Date.now();
  const list = await probeProviders();
  assert.ok(Date.now() - started < 6000);
  assert.deepEqual(list.filter(p => p.version).map(p => p.id), ['claude', 'codex']);
  const alive = pid => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  const tasks = Promise.allSettled([
    readNativeSessions({ provider: 'antigravity', cwd, sessionId: 'terminal' }, AbortSignal.timeout(12000)),
    readModelOptions({ provider: 'antigravity' }, AbortSignal.timeout(12000)),
  ]);
  for (let i = 0; i < 100 && records().length < 3; i++) await delay(30);
  const [probe, ...helpers] = records();
  assert.equal(helpers.length, 2);
  assert.ok(!alive(probe.pid) && helpers.every(p => alive(p.pid)));
  const temporary = helpers.find(p => path.relative(fs.realpathSync(cwd), p.cwd));
  assert.ok(temporary && fs.existsSync(temporary.cwd));
  await shutdownAll();
  assert.ok(helpers.every(p => !alive(p.pid)));
  assert.equal(fs.existsSync(temporary.cwd), false);
  assert.equal(fs.existsSync(mock), true);
  assert.ok((await tasks).every(t => t.status === 'rejected'));
});
