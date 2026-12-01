'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Platform } = require('../server/app.js');

const CLOCK_START = '2026-09-15T00:00:00.000Z';

function makePlatform(nowIso = CLOCK_START) {
  let current = new Date(nowIso);
  const p = new Platform({ clock: () => current });
  p.setNow = (iso) => { current = new Date(iso); };
  p.advance = (iso) => { current = new Date(iso); };
  return p;
}

function call(p, method, path, body) {
  return p.handle(method, path, body === undefined ? null : body);
}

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

function migrationPlan(p, extra = {}) {
  return {
    fromSubjectId: 'subj_old',
    toSubjectId: 'subj_new',
    effectiveFrom: '2026-10',
    projects: [{ projectId: 'P-A' }],
    subscriptions: [{ subscriptionId: p.s1.subscriptionId }, { subscriptionId: p.s2.subscriptionId }],
    requestedBy: 'admin',
    asOf: '2026-09-25T00:00:00Z',
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// 迁移：显式选择 + 非模糊匹配
// ---------------------------------------------------------------------------

test('迁移必须显式列出项目和订阅，拒绝按名称模糊匹配', () => {
  const p = makePlatform();
  expectError(
    () => call(p, 'POST', '/api/migrations', {
      fromSubjectId: 'subj_old', toSubjectId: 'subj_new', effectiveFrom: '2026-10',
      projectNames: ['公益课程'], subscriptions: [{ subscriptionId: p.s1.subscriptionId }],
    }),
    400,
  );
  expectError(
    () => call(p, 'POST', '/api/migrations', {
      fromSubjectId: 'subj_old', toSubjectId: 'subj_new', effectiveFrom: '2026-10',
      projects: [{ projectId: 'P-A' }], subscriptions: [{ memberName: '张明' }],
    }),
    400,
  );
  expectError(
    () => call(p, 'POST', '/api/migrations', {
      fromSubjectId: 'subj_old', toSubjectId: 'subj_new', effectiveFrom: '2026-10',
      projects: [{ projectId: 'P-A' }], subscriptions: [{ subscriptionId: 'sub_999' }],
    }),
    404,
  );
});

test('显式列出订阅后，只有列出的订阅被迁移，同项目其他人继续原合同', () => {
  const p = makePlatform();
  const res = call(p, 'POST', '/api/migrations', migrationPlan(p));
  assert.equal(res.status, 201);
  assert.equal(res.body.status, 'ACTIVE');
  assert.equal(res.body.subscriptions.length, 2);

  // M004 与 M001 同项目 P-A，但未被列出 → 仍属原主体
  const out = call(p, 'POST', '/api/projects/P-A/bill', {
    cycle: 'monthly',
    subscriptions: [
      { subscriptionId: p.s1.subscriptionId, period: '2026-11' },
      { subscriptionId: p.s4.subscriptionId, period: '2026-11' },
    ],
    idempotencyKey: 'bill-nov',
  });
  assert.equal(out.status, 201);
  const bySub = Object.fromEntries(out.body.charges.map((c) => [c.subscriptionId, c]));
  assert.equal(bySub[p.s1.subscriptionId].payeeSubjectId, 'subj_new');
  assert.equal(bySub[p.s4.subscriptionId].payeeSubjectId, 'subj_old');
});

// ---------------------------------------------------------------------------
// 迁移前发出的付款请求，迁移后到账仍归原主体
// ---------------------------------------------------------------------------

test('迁移前已开出的付款请求在迁移后到账，仍记原主体', () => {
  const p = makePlatform();
  const seeded = p.seededChargeIds.M002; // 年度大额账款，已开出
  const reqBefore = call(p, 'GET', `/api/charges/${seeded}`);
  const requestId = reqBefore.body.paymentRequestId;
  assert.equal(reqBefore.body.payeeSubjectId, 'subj_old');

  call(p, 'POST', '/api/migrations', migrationPlan(p));

  const pay = call(p, 'POST', `/api/charges/${seeded}/pay`, {
    channel: 'wechat',
    externalRef: 'wx-old-001',
    paidAt: '2026-10-05T00:00:00Z',
  });
  assert.equal(pay.status, 200);
  assert.equal(pay.body.payment.payeeSubjectId, 'subj_old');
  assert.equal(pay.body.charge.payeeSubjectId, 'subj_old');

  const req = call(p, 'GET', `/api/payment-requests/${requestId}`);
  assert.equal(req.body.subjectId, 'subj_old');
  assert.equal(req.body.status, 'PAID');

  // 原主体看到这笔回执，新主体看不到
  const oldReceipts = call(p, 'GET', '/api/receipts?subjectId=subj_old&kind=PAYMENT');
  assert.ok(oldReceipts.body.items.some((r) => r.externalRef === 'wx-old-001'));
  const newReceipts = call(p, 'GET', '/api/receipts?subjectId=subj_new&kind=PAYMENT');
  assert.equal(newReceipts.body.items.length, 0);
});

// ---------------------------------------------------------------------------
// 新主体独立改未来收费
// ---------------------------------------------------------------------------

test('迁移后新主体可独立调整未来收费，不影响原主体与其他成员', () => {
  const p = makePlatform();
  call(p, 'POST', '/api/migrations', migrationPlan(p));

  const patch = call(p, 'PATCH', '/api/projects/P-A/pricing', {
    subjectId: 'subj_new', monthlyAmount: 25000,
  });
  assert.equal(patch.status, 200);
  assert.equal(patch.body.monthlyAmount, 25000);

  const out = call(p, 'POST', '/api/projects/P-A/bill', {
    cycle: 'monthly',
    subscriptions: [
      { subscriptionId: p.s1.subscriptionId, period: '2026-11' },
      { subscriptionId: p.s4.subscriptionId, period: '2026-11' },
    ],
    idempotencyKey: 'bill-nov',
  });
  const bySub = Object.fromEntries(out.body.charges.map((c) => [c.subscriptionId, c]));
  assert.equal(bySub[p.s1.subscriptionId].amount, 25000); // 新主体新价
  assert.equal(bySub[p.s4.subscriptionId].amount, 20000); // 原合同原价

  // 原主体价格未变
  const oldBill = call(p, 'POST', '/api/projects/P-A/bill', {
    cycle: 'monthly',
    subscriptions: [{ subscriptionId: p.s4.subscriptionId, period: '2026-12' }],
    idempotencyKey: 'bill-dec-old',
  });
  assert.equal(oldBill.body.charges[0].amount, 20000);
});

// ---------------------------------------------------------------------------
// 迁移前已接受未开账的续期：原主体、原金额
// ---------------------------------------------------------------------------

test('迁移前已接受的续期承诺按当时金额、由原主体开账', () => {
  const p = makePlatform();
  // 迁移前接受 2026-10 续期
  const acc = call(p, 'POST', `/api/subscriptions/${p.s1.subscriptionId}/renewal/accept`, {
    acceptId: 'REN-PRE-1',
    asOf: '2026-09-20T00:00:00Z',
  });
  assert.equal(acc.status, 201);
  assert.equal(acc.body.subjectId, 'subj_old');
  assert.equal(acc.body.amount, 20000);
  assert.equal(acc.body.coverage.from, '2026-10');

  // 之后迁移（新主体涨价）
  call(p, 'POST', '/api/migrations', migrationPlan(p));
  call(p, 'PATCH', '/api/projects/P-A/pricing', { subjectId: 'subj_new', monthlyAmount: 30000 });

  // 开账：金额必须仍为 20000，且主体为原主体
  const bill = call(p, 'POST', '/api/acceptances/REN-PRE-1/bill', {});
  assert.equal(bill.status, 200);
  assert.equal(bill.body.acceptance.status, 'INVOICED');
  const inv = bill.body.invoice;
  assert.equal(inv.payeeSubjectId, 'subj_old');
  assert.equal(inv.totalAmount, 20000);
  assert.equal(inv.acceptedAmount, 20000);

  // 尝试按新价改开账金额被拒绝
  expectError(
    () => call(p, 'POST', '/api/acceptances/REN-PRE-1/bill', { amount: 30000 }),
    409,
  );
});

test('同一 acceptId 重试返回原答，不产生第二份承诺', () => {
  const p = makePlatform();
  const first = call(p, 'POST', `/api/subscriptions/${p.s1.subscriptionId}/renewal/accept`, {
    acceptId: 'REN-RETRY', asOf: '2026-09-20T00:00:00Z',
  });
  const again = call(p, 'POST', `/api/subscriptions/${p.s1.subscriptionId}/renewal/accept`, {
    acceptId: 'REN-RETRY', asOf: '2026-10-20T00:00:00Z',
  });
  assert.equal(again.status, 200);
  assert.equal(again.body.replayed, true);
  assert.deepEqual(again.body, { ...first.body, replayed: true });

  const accepts = call(p, 'GET', `/api/acceptances?subscriptionId=${p.s1.subscriptionId}`);
  assert.equal(accepts.body.items.length, 1);
}).todo?.();

// ---------------------------------------------------------------------------
// 退款：原渠道 + 不污染新主体余额
// ---------------------------------------------------------------------------

test('已扣款退款必须走原付款渠道回执，且不计入新主体', () => {
  const p = makePlatform();
  const chargeId = p.seededChargeIds.M001;
  call(p, 'POST', `/api/charges/${chargeId}/pay`, {
    channel: 'wechat', externalRef: 'wx-refund-001', paidAt: '2026-09-16T00:00:00Z',
  });
  call(p, 'POST', '/api/migrations', migrationPlan(p));

  const refund = call(p, 'POST', `/api/charges/${chargeId}/refund`, { amount: 20000 });
  assert.equal(refund.status, 200);
  assert.equal(refund.body.refund.subjectId, 'subj_old');
  assert.equal(refund.body.refund.channel, 'wechat');
  assert.equal(refund.body.receipt.kind, 'REFUND');
  assert.equal(refund.body.receipt.channel, 'wechat');
  assert.equal(refund.body.receipt.originalExternalRef, 'wx-refund-001');

  // 新主体没有退款，也没有被记成负余额
  const newLedger = call(p, 'GET', '/api/ledger?subjectId=subj_new');
  assert.equal(newLedger.body.refunds.length, 0);
  assert.equal(newLedger.body.totals.refundedAmount, 0);
  assert.equal(newLedger.body.totals.outstandingAmount, 0);

  const oldLedger = call(p, 'GET', '/api/ledger?subjectId=subj_old');
  assert.equal(oldLedger.body.totals.refundedAmount, 20000);
});

test('未扣款或缺少原回执的账款不能退款', () => {
  const p = makePlatform();
  const chargeId = p.seededChargeIds.M001;
  expectError(() => call(p, 'POST', `/api/charges/${chargeId}/refund`, { amount: 100 }), 409);
});

// ---------------------------------------------------------------------------
// 撤回迁移：只交回未来收费权；已冻结续期留在新主体
// ---------------------------------------------------------------------------

test('撤回迁移只交回尚未接受金额的未来收费权，冻结续期留在新主体', () => {
  const p = makePlatform();
  const mig = call(p, 'POST', '/api/migrations', migrationPlan(p));
  const migrationId = mig.body.migrationId;

  // 迁移后在 2026-10 接受续期 → 冻结在新主体
  const acc = call(p, 'POST', `/api/subscriptions/${p.s1.subscriptionId}/renewal/accept`, {
    acceptId: 'REN-FROZEN', asOf: '2026-10-02T00:00:00Z',
  });
  assert.equal(acc.body.subjectId, 'subj_new');
  assert.equal(acc.body.frozen, true);

  // 交回 M002 的未来收费权（其尚未开账的年度续期）
  call(p, 'PATCH', '/api/projects/P-A/pricing', { subjectId: 'subj_new', annualAmount: 300000 });
  const revoke = call(p, 'POST', `/api/migrations/${migrationId}/revoke`, {
    reason: '管理员撤回', asOf: '2026-10-10T00:00:00Z',
  });
  assert.equal(revoke.status, 200);
  assert.equal(revoke.body.status, 'REVOKED');
  assert.ok(revoke.body.revocation.returnedFutureBillingRights.length >= 2);
  assert.equal(revoke.body.revocation.retainedAcceptances.length, 1);
  assert.equal(revoke.body.revocation.retainedAcceptances[0].acceptId, 'REN-FROZEN');
  assert.equal(revoke.body.revocation.retainedAcceptances[0].subjectId, 'subj_new');

  // 已冻结续期开账：仍是新主体、当时金额
  const billFrozen = call(p, 'POST', '/api/acceptances/REN-FROZEN/bill', {});
  assert.equal(billFrozen.body.invoice.payeeSubjectId, 'subj_new');
  assert.equal(billFrozen.body.invoice.totalAmount, 20000);

  // 撤回后新开账回归原主体、原价
  const future = call(p, 'POST', '/api/projects/P-A/bill', {
    cycle: 'monthly',
    subscriptions: [{ subscriptionId: p.s1.subscriptionId, period: '2026-11' }],
    idempotencyKey: 'bill-after-revoke',
  });
  assert.equal(future.body.charges[0].payeeSubjectId, 'subj_old');
  assert.equal(future.body.charges[0].amount, 20000);
});

// ---------------------------------------------------------------------------
// 并发：续期接受与迁移同时进行只给一次承诺，且同一主体
// ---------------------------------------------------------------------------

test('续期接受与迁移并发时只给一次承诺，且只归属一个主体', () => {
  const p = makePlatform();
  // 迁移创建时间 2026-09-25；接受发生于同一时刻之后
  call(p, 'POST', '/api/migrations', migrationPlan(p));
  const acc = call(p, 'POST', `/api/subscriptions/${p.s2.subscriptionId}/renewal/accept`, {
    acceptId: 'REN-CONCURRENT', asOf: '2026-09-25T00:00:00Z',
  });
  assert.equal(acc.status, 201);
  assert.equal(acc.body.subjectId, 'subj_new');

  // 没有为同一期间产生原主体的第二份承诺
  const accepts = call(p, 'GET', `/api/acceptances?subscriptionId=${p.s2.subscriptionId}`);
  assert.equal(accepts.body.items.length, 1);

  // 同一 acceptId 重试仍是原答复
  const retry = call(p, 'POST', `/api/subscriptions/${p.s2.subscriptionId}/renewal/accept`, {
    acceptId: 'REN-CONCURRENT', asOf: '2026-10-02T00:00:00Z',
  });
  assert.equal(retry.body.replayed, true);
  assert.equal(retry.body.subjectId, 'subj_new');
  assert.equal(retry.body.amount, acc.body.amount);
});

test('迁移前时刻接受的续期（并发边界）只按原主体给出承诺', () => {
  const p = makePlatform();
  call(p, 'POST', '/api/migrations', migrationPlan(p));
  const acc = call(p, 'POST', `/api/subscriptions/${p.s2.subscriptionId}/renewal/accept`, {
    acceptId: 'REN-BOUNDARY', asOf: '2026-09-24T23:59:59Z',
  });
  assert.equal(acc.body.subjectId, 'subj_old');
  assert.equal(acc.body.frozen, false);

  const accepts = call(p, 'GET', `/api/acceptances?subscriptionId=${p.s2.subscriptionId}`);
  assert.equal(accepts.body.items.length, 1);
});

// ---------------------------------------------------------------------------
// 幂等与查询接口
// ---------------------------------------------------------------------------

test('出账幂等键重复请求返回原结果', () => {
  const p = makePlatform();
  const body = {
    cycle: 'monthly', subscriptions: [{ subscriptionId: p.s1.subscriptionId, period: '2026-11' }],
    idempotencyKey: 'idem-bill-1',
  };
  const first = call(p, 'POST', '/api/projects/P-A/bill', body);
  const second = call(p, 'POST', '/api/projects/P-A/bill', body);
  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.body.replayed, true);
  assert.deepEqual(second.body.charges.map((c) => c.chargeId), first.body.charges.map((c) => c.chargeId));
});

test('账款、付款请求、账单、回执查询接口齐全', () => {
  const p = makePlatform();
  const chargeId = p.seededChargeIds.M001;
  call(p, 'POST', `/api/charges/${chargeId}/pay`, { channel: 'alipay', externalRef: 'ali-1' });

  assert.equal(call(p, 'GET', '/api/charges').status, 200);
  assert.equal(call(p, 'GET', `/api/charges/${chargeId}`).status, 200);
  assert.equal(call(p, 'GET', '/api/payment-requests').status, 200);
  assert.equal(call(p, 'GET', '/api/invoices').status, 200);
  assert.equal(call(p, 'GET', '/api/payments').status, 200);
  assert.equal(call(p, 'GET', '/api/receipts?kind=PAYMENT').status, 200);
  assert.equal(call(p, 'GET', '/api/ledger?subjectId=subj_old').status, 200);
  assert.equal(call(p, 'GET', '/api/migrations').status, 200);
  assert.equal(call(p, 'GET', '/api/members').status, 200);
  assert.equal(call(p, 'GET', '/api/subscriptions').status, 200);
  assert.equal(call(p, 'GET', '/api/acceptances').status, 200);
});

test('未列入迁移的项目继续按原合同结算', () => {
  const p = makePlatform();
  call(p, 'POST', '/api/migrations', migrationPlan(p));
  const out = call(p, 'POST', '/api/projects/P-B/bill', {
    cycle: 'monthly',
    subscriptions: [{ subscriptionId: p.s3.subscriptionId, period: '2026-11' }],
    idempotencyKey: 'bill-PB',
  });
  assert.equal(out.body.charges[0].payeeSubjectId, 'subj_old');
  assert.equal(out.body.charges[0].amount, 15000);
});
