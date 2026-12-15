'use strict';
const { randomUUID } = require('node:crypto');

/* 同一编号只允许第一次到达的请求决定投递结果。查询先到时直接记为拒绝，
 * 这样即使原 POST 还在上传，调用方也可以安全地换新编号重试。
 * 回执只保留标识和状态，容量用完时整批换代，旧编号不会当成新消息。 */
function createDeliveryLedger(limit = 4096) {
  let epoch = randomUUID();
  const entries = new Map();

  function reserve({ chatId, requestId, deliveryEpoch }) {
    if (typeof chatId !== 'string' || !chatId || chatId.length > 256
        || typeof requestId !== 'string' || !requestId.trim() || requestId.length > 128
        || typeof deliveryEpoch !== 'string' || !deliveryEpoch) return { status: 'invalid' };
    if (deliveryEpoch !== epoch) return { status: 'unknown' };
    const key = JSON.stringify([chatId, requestId]);
    const existing = entries.get(key);
    if (existing) return existing;
    if (entries.size >= limit) {
      epoch = randomUUID();
      entries.clear();
      return { status: 'unknown' };
    }
    const receipt = { status: 'rejected' };
    entries.set(key, receipt);
    return { status: 'new', receipt };
  }

  return { get epoch() { return epoch; }, reserve };
}

module.exports = { createDeliveryLedger };
