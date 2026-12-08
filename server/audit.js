'use strict';
/* 审计日志：谁、什么时候、从哪个 IP、在哪个会话发了什么。
 * 追加写入 ~/.claude-web/audit.jsonl，出事后能回溯。 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = path.join(os.homedir(), '.claude-web');
const FILE = path.join(DIR, 'audit.jsonl');

let ready = false;
function ensureDir() {
  if (ready) return;
  try { fs.mkdirSync(DIR, { recursive: true }); } catch { /* ignore */ }
  ready = true;
}

function audit(event, fields) {
  ensureDir();
  const line = JSON.stringify({ ts: new Date().toISOString(), event, ...fields }) + '\n';
  try { fs.appendFileSync(FILE, line); } catch { /* ignore */ }
}

module.exports = audit;
