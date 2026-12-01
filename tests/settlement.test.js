'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Platform } = require('../server/app.js');

const CLOCK_START = '2026-10-01T00:00:00.000Z';

function makePlatform(nowIso = CLOCK_START) {
  let current = new Date(nowIso);
  const p = new Platform({ clock: () => current });
  p.setNow = (iso) => { current = new Date(iso); };
  return p;
}

const call = (p, method, path, body) => p.handle(method, path, body ?? null);

function expectError(fn, status, code) {
  try {
    fn();
  } catch (err) {
    assert.equal(err.status, status, `期望 HTTP ${status}，实际 ${err.status}: ${err.message}`);
    if (code) assert.equal(err.code, code);
    return err;
  }
  assert.fail('期望抛出错误，但没有抛出');
}

const reqOf = (p, chargeId) => call(p, 'GET', `/api/charges/${chargeId}`).body.paymentRequestId;

/** M001 在 2026-11 的一张新账单（默认为 subj_old），返回其付款请求 ID。 */
function newM001Charge(p, { period = '2026-11', key = `bill-${period}` } = {}) {
  const out = call(p, 'POST', '/api/projects/P-A/bill', {
    cycle: 'monthly',
    subscriptions: [{ subscriptionId: p.s1.subscriptionId, period }],
    idempotencyKey: key,
  });
  assert.equal(out.status, 201);
  return out.body.charges[0].chargeId;
}

/** 构造一笔 M001 的两账合并结账申请：一张带补助，一张纯自付。 */
function twoBillBody(p, { c1 = p.seededChargeIds.M001, c2, subsidy = 8000, poolId, settlementNo = 'SET-1', channel = 'wechat', asOf } = {}) {
  const charges = [
    { requestId: reqOf(p, c1), poolId: poolId || p.seededPoolIds.oldGeneral, subsidyAmount: subsidy },
    { requestId: reqOf(p, c2) },
  ];
  return {
    settlementNo,
    memberId: 'M001',
    paymentChannel: channel,
    ...(asOf ? { asOf } : {}),
    charges,
  };
}

// ---------------------------------------------------------------------------
// 建单、幂等与占用
// ---------------------------------------------------------------------------

test('合并结账可跨结算主体，一次锁定全部账单与补助额度', () => {
  const p = makePlatform();
  // 迁移 M001 到新主体，2026-11 账单归 subj_new
  call(p, 'POST', '/api/migrations', {
    fromSubjectId: 'subj_old', toSubjectId: 'subj_new', effectiveFrom: '2026-10',
    projects: [{ projectId: 'P-A' }],
    subscriptions: [{ subscriptionId: p.s1.subscriptionId }],
    asOf: '2026-09-25T00:00:00Z',
  });
  const newCharge = newM001Charge(p);
  const oldCharge = p.seededChargeIds.M001;

  const body = {
    settlementNo: 'SN-CROSS',
    memberId: 'M001',
    paymentChannel: 'wechat',
    charges: [
      { requestId: reqOf(p, oldCharge), poolId: p.seededPoolIds.oldGeneral, subsidyAmount: 8000 },
      { requestId: reqOf(p, newCharge), poolId: p.seededPoolIds.newGeneral, subsidyAmount: 5000 },
    ],
  };
  const res = call(p, 'POST', '/api/settlements', body);
  assert.equal(res.status, 201);
  const st = res.body.settlement;
  assert.equal(st.status, 'OPEN');
  assert.deepEqual(new Set(st.subjectIds), new Set(['subj_old', 'subj_new']));
  assert.equal(st.subsidyTotal, 13000);
  assert.equal(st.selfPayTotal, (20000 - 8000) + (20000 - 5000));
  assert.equal(st.bills.find((b) => b.chargeId === oldCharge).subjectId, 'subj_old');
  assert.equal(st.bills.find((b) => b.chargeId === newCharge).subjectId, 'subj_new');

  // 占用：账款全部 LOCKED，池额度被占用而不是被消耗
  assert.equal(call(p, 'GET', `/api/charges/${oldCharge}`).body.status, 'LOCKED');
  assert.equal(call(p, 'GET', `/api/charges/${newCharge}`).body.status, 'LOCKED');
  const oldPool = call(p, 'GET', `/api/subsidy-pools/${p.seededPoolIds.oldGeneral}/balance`).body;
  assert.equal(oldPool.lockedAmount, 8000);
  assert.equal(oldPool.allocatableAmount, 100000 - 8000);
  assert.equal(oldPool.usedAmount, 0);
  assert.equal(oldPool.lockedBy.length, 1);
  assert.equal(oldPool.lockedBy[0].settlementId, st.settlementId);
});

test('同一结账号重送同一申请返回原单，账单顺序无关；换内容则冲突', () => {
  const p = makePlatform();
  const c2 = newM001Charge(p);
  const body = twoBillBody(p, { c2 });
  const first = call(p, 'POST', '/api/settlements', body);
  assert.equal(first.status, 201);

  const reversed = {
    ...body,
    charges: [body.charges[1], body.charges[0]],
  };
  const again = call(p, 'POST', '/api/settlements', reversed);
  assert.equal(again.status, 200);
  assert.equal(again.body.replayed, true);
  assert.equal(again.body.settlement.settlementId, first.body.settlement.settlementId);

  expectError(
    () => call(p, 'POST', '/api/settlements', {
      ...body,
      charges: [
        { ...body.charges[0], subsidyAmount: 9000 },
        body.charges[1],
      ],
    }),
    409,
    'SETTLEMENT_NO_CONFLICT',
  );
});

test('任一账单不合格或补助池余额不足时整单不产生占用', () => {
  const p = makePlatform();
  const c1 = p.seededChargeIds.M001;
  const c2 = newM001Charge(p);
  const poolId = p.seededPoolIds.oldGeneral;

  // 余额不足：新建一个仅 1000 分的池，却要承担 2000 分
  const small = call(p, 'POST', '/api/billing-subjects/subj_old/subsidy-pools', {
    name: '小额池', availableAmount: 1000,
  }).body;
  const tooMuch = {
    settlementNo: 'SN-POOR', memberId: 'M001', paymentChannel: 'wechat',
    charges: [
      { requestId: reqOf(p, c1), poolId: small.poolId, subsidyAmount: 2000 },
      { requestId: reqOf(p, c2) },
    ],
  };
  expectError(() => call(p, 'POST', '/api/settlements', tooMuch), 409, 'SUBSIDY_POOL_INSUFFICIENT');
  assert.equal(call(p, 'GET', `/api/charges/${c1}`).body.status, 'PENDING');
  assert.equal(call(p, 'GET', `/api/subsidy-pools/${small.poolId}`).body.lockedAmount, 0);

  // 池主体不匹配：subj_new 的池不能承担 subj_old 的账单
  const mismatch = {
    settlementNo: 'SN-MISMATCH', memberId: 'M001', paymentChannel: 'wechat',
    charges: [
      { requestId: reqOf(p, c1), poolId: p.seededPoolIds.newGeneral, subsidyAmount: 1000 },
      { requestId: reqOf(p, c2) },
    ],
  };
  expectError(() => call(p, 'POST', '/api/settlements', mismatch), 409, 'SUBSIDY_POOL_MISMATCH');
  assert.equal(call(p, 'GET', `/api/charges/${c1}`).body.status, 'PENDING');

  // 已有账单已支付 → 整单失败，另一张也不被占用
  call(p, 'POST', `/api/charges/${c2}/pay`, { channel: 'alipay', externalRef: 'ali-paid' });
  const withPaid = {
    settlementNo: 'SN-PAID', memberId: 'M001', paymentChannel: 'wechat',
    charges: [
      { requestId: reqOf(p, c1), poolId, subsidyAmount: 1000 },
      { requestId: reqOf(p, c2) },
    ],
  };
  expectError(() => call(p, 'POST', '/api/settlements', withPaid), 409, 'CHARGE_ALREADY_PAID');
  assert.equal(call(p, 'GET', `/api/charges/${c1}`).body.status, 'PENDING');
  assert.equal(call(p, 'GET', `/api/subsidy-pools/${poolId}`).body.lockedAmount, 0);

  // 少于两张付款请求
  expectError(() => call(p, 'POST', '/api/settlements', {
    settlementNo: 'SN-ONE', memberId: 'M001', paymentChannel: 'wechat',
    charges: [{ requestId: reqOf(p, c1) }],
  }), 400);
});

test('整单必须同时含补助与自付', () => {
  const p = makePlatform();
  const c1 = p.seededChargeIds.M001;
  const c2 = newM001Charge(p);
  expectError(() => call(p, 'POST', '/api/settlements', {
    settlementNo: 'SN-ALLSUB', memberId: 'M001', paymentChannel: 'wechat',
    charges: [
      { requestId: reqOf(p, c1), poolId: p.seededPoolIds.oldGeneral, subsidyAmount: 20000 },
      { requestId: reqOf(p, c2), poolId: p.seededPoolIds.oldGeneral, subsidyAmount: 20000 },
    ],
  }), 400);
});

test('等待付款期间其他结账与单笔支付都不能占用这些付款请求', () => {
  const p = makePlatform();
  const c1 = p.seededChargeIds.M001;
  const c2 = newM001Charge(p);
  const st = call(p, 'POST', '/api/settlements', twoBillBody(p, { c2 })).body.settlement;

  expectError(
    () => call(p, 'POST', `/api/charges/${c1}/pay`, { channel: 'wechat', externalRef: 'wx-early' }),
    409,
    'PAYMENT_REQUEST_OCCUPIED',
  );

  const c3 = newM001Charge(p, { period: '2026-12', key: 'bill-dec' });
  expectError(() => call(p, 'POST', '/api/settlements', {
    settlementNo: 'SN-2', memberId: 'M001', paymentChannel: 'wechat',
    charges: [
      { requestId: reqOf(p, c1), poolId: p.seededPoolIds.oldGeneral, subsidyAmount: 1000 },
      { requestId: reqOf(p, c3) },
    ],
  }), 409, 'PAYMENT_REQUEST_OCCUPIED');
  assert.equal(st.status, 'OPEN');
  assert.equal(call(p, 'GET', `/api/charges/${c3}`).body.status, 'PENDING');
});

// ---------------------------------------------------------------------------
// 到账
// ---------------------------------------------------------------------------

test('有效期内到账：全部账单一次结清、各归原主体，详情可查同一现金回执', () => {
  const p = makePlatform();
  const c1 = p.seededChargeIds.M001;
  const c2 = newM001Charge(p);
  const st = call(p, 'POST', '/api/settlements', twoBillBody(p, { c2 })).body.settlement;

  // 渠道/金额不符被拒绝
  expectError(() => call(p, 'POST', `/api/settlements/${st.settlementId}/pay`, {
    channel: 'alipay', externalRef: 'wx-1', amount: st.selfPayTotal,
  }), 409, 'PAYMENT_CHANNEL_MISMATCH');
  expectError(() => call(p, 'POST', `/api/settlements/${st.settlementId}/pay`, {
    channel: 'wechat', externalRef: 'wx-1', amount: st.selfPayTotal - 1,
  }), 409, 'PAYMENT_AMOUNT_MISMATCH');

  const paid = call(p, 'POST', `/api/settlements/${st.settlementId}/pay`, {
    channel: 'wechat', externalRef: 'wx-set-1', amount: st.selfPayTotal,
    paidAt: '2026-10-01T00:05:00Z',
  });
  assert.equal(paid.status, 200);
  const done = paid.body.settlement;
  assert.equal(done.status, 'PAID');
  assert.ok(done.cashReceipt);

  // 每张账单按原收款主体入账
  for (const bill of done.bills) {
    const charge = call(p, 'GET', `/api/charges/${bill.chargeId}`).body;
    assert.equal(charge.status, 'PAID');
    assert.equal(charge.payeeSubjectId, bill.subjectId);
    assert.equal(charge.settlementId, st.settlementId);
  }
  const oldLedger = call(p, 'GET', '/api/ledger?subjectId=subj_old').body;
  const newLedger = call(p, 'GET', '/api/ledger?subjectId=subj_new').body;
  // 两张账单均归 subj_old（本用例未迁移），按账单实际结清金额计入，每笔一次
  assert.equal(oldLedger.totals.settlementSettledAmount, 40000);
  assert.equal(oldLedger.totals.settlementCashAmount, 32000);
  assert.equal(newLedger.totals.settlementSettledAmount, 0);
  assert.equal(newLedger.totals.paidAmount, 0);

  // 同一笔现金回执 + 各账单补助/自付明细
  const detail = call(p, 'GET', `/api/settlements/${st.settlementId}`).body;
  assert.equal(detail.cashReceipt.receiptId, done.cashReceipt.receiptId);
  assert.equal(new Set(detail.bills.map((b) => b.cashReceiptId)).size, 1);
  assert.equal(detail.bills[0].subsidyAmount, 8000);
  assert.equal(detail.bills[0].selfPayAmount, 12000);

  // 补助池：占用转消耗
  const pool = call(p, 'GET', `/api/subsidy-pools/${p.seededPoolIds.oldGeneral}/balance`).body;
  assert.equal(pool.lockedAmount, 0);
  assert.equal(pool.usedAmount, 8000);
  assert.equal(pool.availableAmount, 92000);

  // 重复通知不再次入账
  const again = call(p, 'POST', `/api/settlements/${st.settlementId}/pay`, {
    channel: 'wechat', externalRef: 'wx-set-1', amount: st.selfPayTotal,
  });
  assert.equal(again.body.replayed, true);
  assert.equal(call(p, 'GET', '/api/ledger?subjectId=subj_old').body.totals.settlementSettledAmount, 40000);
});

test('外部流水号在合并结账与单笔支付之间不得复用', () => {
  const p = makePlatform();
  const c2 = newM001Charge(p);
  const st = call(p, 'POST', '/api/settlements', twoBillBody(p, { c2, subsidy: 1000 })).body.settlement;
  call(p, 'POST', `/api/settlements/${st.settlementId}/pay`, {
    channel: 'wechat', externalRef: 'wx-shared', amount: st.selfPayTotal,
  });

  const c3 = newM001Charge(p, { period: '2026-12', key: 'bill-dec' });
  expectError(() => call(p, 'POST', `/api/charges/${c3}/pay`, {
    channel: 'wechat', externalRef: 'wx-shared',
  }), 409, 'PAYMENT_REF_REUSED');

  // 反向：单笔支付已用的流水号不能用于结账到账（待付账单改用尚未支付的账款）
  call(p, 'POST', `/api/charges/${c3}/pay`, { channel: 'alipay', externalRef: 'ali-x' });
  const cPaid1 = c3;
  const c4 = newM001Charge(p, { period: '2027-01', key: 'bill-jan' });
  const c5 = newM001Charge(p, { period: '2027-02', key: 'bill-feb' });
  const st2 = call(p, 'POST', '/api/settlements', twoBillBody(p, {
    c1: c4, c2: c5, subsidy: 1000, settlementNo: 'SN-2',
    asOf: '2026-10-01T00:00:00.000Z',
  })).body.settlement;
  expectError(() => call(p, 'POST', `/api/settlements/${st2.settlementId}/pay`, {
    channel: 'wechat', externalRef: 'ali-x', amount: st2.selfPayTotal,
  }), 409, 'PAYMENT_REF_REUSED');
  assert.equal(call(p, 'GET', `/api/charges/${cPaid1}`).body.status, 'PAID');
});

// ---------------------------------------------------------------------------
// 取消 / 到期 / 迟到扣款
// ---------------------------------------------------------------------------

test('到期释放全部占用，截止时刻即视为到期，且过期后立即可再次结账/单笔支付', () => {
  const p = makePlatform('2026-10-01T00:00:00.000Z');
  const c1 = p.seededChargeIds.M001;
  const c2 = newM001Charge(p);
  const st = call(p, 'POST', '/api/settlements', twoBillBody(p, {
    c2,
    asOf: '2026-10-01T00:00:00.000Z',
    settlementNo: 'SN-EXPIRE',
  })).body.settlement;
  assert.equal(st.expiresAt, '2026-10-01T00:10:00.000Z');

  // 截止时刻前一刻仍 OPEN
  p.setNow('2026-10-01T00:09:59.999Z');
  assert.equal(call(p, 'GET', `/api/settlements/${st.settlementId}`).body.status, 'OPEN');
  // 截止时刻即到期
  p.setNow('2026-10-01T00:10:00.000Z');
  const expired = call(p, 'GET', `/api/settlements/${st.settlementId}`).body;
  assert.equal(expired.status, 'EXPIRED');
  assert.equal(call(p, 'GET', `/api/charges/${c1}`).body.status, 'PENDING');
  const pool = call(p, 'GET', `/api/subsidy-pools/${p.seededPoolIds.oldGeneral}/balance`).body;
  assert.equal(pool.lockedAmount, 0);
  assert.equal(pool.allocatableAmount, 100000);

  // 过期后单笔支付立即可用
  assert.equal(call(p, 'POST', `/api/charges/${c1}/pay`, {
    channel: 'wechat', externalRef: 'wx-after-expire',
  }).status, 200);
});

test('取消释放全部占用，且重复取消幂等', () => {
  const p = makePlatform();
  const c1 = p.seededChargeIds.M001;
  const c2 = newM001Charge(p);
  const st = call(p, 'POST', '/api/settlements', twoBillBody(p, { c2 })).body.settlement;

  const cancel = call(p, 'POST', `/api/settlements/${st.settlementId}/cancel`, { reason: '会员取消' });
  assert.equal(cancel.body.status, 'CANCELLED');
  assert.equal(call(p, 'GET', `/api/charges/${c1}`).body.status, 'PENDING');
  assert.equal(call(p, 'GET', `/api/subsidy-pools/${p.seededPoolIds.oldGeneral}`).body.lockedAmount, 0);

  const again = call(p, 'POST', `/api/settlements/${st.settlementId}/cancel`, {});
  assert.equal(again.body.replayed, true);

  // 已取消后仍可重新结账
  const re = call(p, 'POST', '/api/settlements', twoBillBody(p, { c2, settlementNo: 'SN-RE' }));
  assert.equal(re.status, 201);
});

test('取消/到期后迟到的成功通知：整笔自付款原路退回并保留回执，账单与补助池不受影响', () => {
  const p = makePlatform();
  const c1 = p.seededChargeIds.M001;
  const c2 = newM001Charge(p);
  const st = call(p, 'POST', '/api/settlements', twoBillBody(p, { c2 })).body.settlement;
  call(p, 'POST', `/api/settlements/${st.settlementId}/cancel`, {});

  const late = call(p, 'POST', `/api/settlements/${st.settlementId}/pay`, {
    channel: 'wechat', externalRef: 'wx-late-1', amount: st.selfPayTotal,
  });
  assert.equal(late.status, 200);
  const done = late.body.settlement;
  assert.equal(done.status, 'CANCELLED');
  assert.ok(done.lateCash);
  assert.equal(done.lateCash.amount, st.selfPayTotal);
  assert.equal(done.lateCash.refund.amount, st.selfPayTotal);
  assert.equal(done.lateCash.channel, 'wechat');

  // 账单与补助池未被这笔迟到扣款影响
  assert.equal(call(p, 'GET', `/api/charges/${c1}`).body.status, 'PENDING');
  assert.equal(call(p, 'GET', `/api/subsidy-pools/${p.seededPoolIds.oldGeneral}`).body.usedAmount, 0);
  // 迟到现金不计入主体已收
  assert.equal(call(p, 'GET', '/api/ledger?subjectId=subj_old').body.totals.paidAmount, 0);

  // 关联回执可查（原扣款 + 原路退款）
  const payReceipt = call(p, 'GET', `/api/receipts/${done.lateCash.receiptId}`).body;
  assert.equal(payReceipt.kind, 'PAYMENT');
  assert.equal(payReceipt.late, true);
  const refundReceipt = call(p, 'GET', `/api/receipts/${done.lateCash.refund.receiptId}`).body;
  assert.equal(refundReceipt.kind, 'REFUND');
  assert.equal(refundReceipt.originalReceiptId, payReceipt.receiptId);

  // 重复通知不再次入账/退款
  const again = call(p, 'POST', `/api/settlements/${st.settlementId}/pay`, {
    channel: 'wechat', externalRef: 'wx-late-1', amount: st.selfPayTotal,
  });
  assert.equal(again.body.settlement.lateCash.receiptId, done.lateCash.receiptId);
  assert.equal(again.body.settlement.lateCash.refund.receiptId, done.lateCash.refund.receiptId);

  // 另一流水号不能造成第二笔扣款/退款
  expectError(() => call(p, 'POST', `/api/settlements/${st.settlementId}/pay`, {
    channel: 'wechat', externalRef: 'wx-late-2', amount: st.selfPayTotal,
  }), 409, 'SETTLEMENT_ALREADY_CLOSED');
  // 回执可按结账单与账单定位
  const bySettlement = call(p, 'GET', `/api/receipts?settlementId=${st.settlementId}`).body.items;
  assert.equal(bySettlement.length, 2);
  assert.equal(bySettlement.filter((r) => r.kind === 'PAYMENT').length, 1);
});

// ---------------------------------------------------------------------------
// 退款
// ---------------------------------------------------------------------------

test('财务按账单全额退款：补助回原池、自付沿原渠道，只影响该账单且重试幂等', () => {
  const p = makePlatform();
  const c1 = p.seededChargeIds.M001;
  const c2 = newM001Charge(p);
  const st = call(p, 'POST', '/api/settlements', twoBillBody(p, { c2 })).body.settlement;
  call(p, 'POST', `/api/settlements/${st.settlementId}/pay`, {
    channel: 'wechat', externalRef: 'wx-refund-set', amount: st.selfPayTotal,
  });

  // 渠道不符被拒绝
  expectError(() => call(p, 'POST', `/api/charges/${c1}/refund`, {
    channel: 'alipay',
  }), 409, 'REFUND_CHANNEL_MISMATCH');

  const refund = call(p, 'POST', `/api/charges/${c1}/refund`, {
    channel: 'wechat', originalExternalRef: 'wx-refund-set',
  });
  assert.equal(refund.status, 200);
  assert.equal(refund.body.refund.subsidyRefundAmount, 8000);
  assert.equal(refund.body.refund.cashRefundAmount, 12000);
  assert.equal(refund.body.refund.billId, st.bills.find((b) => b.chargeId === c1).billId);
  assert.equal(refund.body.receipt.scope, 'SETTLEMENT_BILL');
  assert.equal(refund.body.receipt.originalExternalRef, 'wx-refund-set');
  assert.equal(refund.body.subsidyReceipt.poolId, p.seededPoolIds.oldGeneral);

  // 补助回池
  const pool = call(p, 'GET', `/api/subsidy-pools/${p.seededPoolIds.oldGeneral}/balance`).body;
  assert.equal(pool.availableAmount, 100000);
  assert.equal(pool.usedAmount, 0);
  assert.equal(pool.refundedAmount, 8000);

  // 只影响该账单：另一张仍已结清
  assert.equal(call(p, 'GET', `/api/charges/${c1}`).body.status, 'REFUNDED');
  assert.equal(call(p, 'GET', `/api/charges/${c2}`).body.status, 'PAID');

  // 重试返回同一退款结果
  const again = call(p, 'POST', `/api/charges/${c1}/refund`, {});
  assert.equal(again.body.replayed, true);
  assert.equal(again.body.refund.refundId, refund.body.refund.refundId);
  assert.equal(call(p, 'GET', '/api/ledger?subjectId=subj_old').body.totals.refundedAmount, 20000);
});

test('已结清的结账单不能取消，只能按账单退款', () => {
  const p = makePlatform();
  const c1 = p.seededChargeIds.M001;
  const c2 = newM001Charge(p);
  const st = call(p, 'POST', '/api/settlements', twoBillBody(p, { c2, subsidy: 1000 })).body.settlement;
  call(p, 'POST', `/api/settlements/${st.settlementId}/pay`, {
    channel: 'wechat', externalRef: 'wx-paid-cancel', amount: st.selfPayTotal,
  });
  expectError(() => call(p, 'POST', `/api/settlements/${st.settlementId}/cancel`, {}), 409, 'SETTLEMENT_ALREADY_PAID');
});

// ---------------------------------------------------------------------------
// 查询与既有能力
// ---------------------------------------------------------------------------

test('补助池余额与结账状态查询接口齐全，普通收款/退款仍可用', () => {
  const p = makePlatform();
  assert.equal(call(p, 'GET', '/api/subsidy-pools').status, 200);
  assert.equal(call(p, 'GET', `/api/subsidy-pools/${p.seededPoolIds.oldGeneral}`).status, 200);
  assert.equal(call(p, 'GET', `/api/subsidy-pools/${p.seededPoolIds.oldGeneral}/balance`).status, 200);
  assert.equal(call(p, 'GET', '/api/settlements').status, 200);

  // 普通单笔收款与退款不受影响
  const c = p.seededChargeIds.M003;
  assert.equal(call(p, 'POST', `/api/charges/${c}/pay`, {
    channel: 'wechat', externalRef: 'wx-normal', paidAt: '2026-10-02T00:00:00Z',
  }).status, 200);
  const r = call(p, 'POST', `/api/charges/${c}/refund`, {});
  assert.equal(r.body.refund.cashRefundAmount, undefined);
  assert.equal(r.body.refund.amount, 15000);
  assert.equal(r.body.refund.subjectId, 'subj_old');

  // 创建专用池并校验项目限制
  const created = call(p, 'POST', '/api/billing-subjects/subj_old/subsidy-pools', {
    name: 'P-B 专项', availableAmount: 10000, coveredProjectIds: ['P-B'],
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.body.coveredProjectIds, ['P-B']);
  // P-B 池不能用于 P-A 的账单
  const paCharge = newM001Charge(p);
  expectError(() => call(p, 'POST', '/api/settlements', {
    settlementNo: 'SN-SCOPE', memberId: 'M001', paymentChannel: 'wechat',
    charges: [
      { requestId: reqOf(p, paCharge), poolId: created.body.poolId, subsidyAmount: 1000 },
      { requestId: reqOf(p, p.seededChargeIds.M001) },
    ],
  }), 409, 'SUBSIDY_POOL_MISMATCH');
  assert.equal(call(p, 'GET', `/api/charges/${paCharge}`).body.status, 'PENDING');
});
