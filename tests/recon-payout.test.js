'use strict';

/**
 * 渠道对账 + 模拟批次划款 —— 完整规则测试。
 * 运行：node --test tests/recon-payout.test.js  或  npm test
 *
 * 覆盖：
 *  - 对账批次版本规则（高版本替换/作废、旧版本拒绝、同版本幂等/冲突、批次原子性）
 *  - (channel,direction,externalRef) 有效行唯一约束
 *  - MATCHED / NO_RECEIPT / AMOUNT_MISMATCH 三态与「任一先到」即时反映
 *  - 归属：普通收款→原主体；合并结账一笔实收按账单自付额拆分；迟到退回款不参与
 *  - 退款即时扣减、待抵扣与后续入账冲抵；退款对账不重复扣
 *  - 更正/作废红字撤回入账（即便已划款）；已发出划款不被撤销
 *  - 划款批次整批校验/整批发出/占用/幂等/冲突/防重复占用
 *  - 渠道按行乱序回报：成功计实付、失败解除占用、重报幂等、异结果冲突、负余额不拒收
 *  - 主体账户查询字段与来源；HTTP 层；与既有结账/退款/签到规则共存
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { Platform, createServer } = require('../server/app.js');

const CLOCK_START = '2026-12-01T00:00:00.000Z';

function makePlatform(nowIso = CLOCK_START) {
  let current = new Date(nowIso);
  const p = new Platform({ clock: () => current });
  p.setNow = (iso) => { current = new Date(iso); };
  return p;
}

const call = (p, method, urlPath, body) => p.handle(method, urlPath, body ?? null);

function expectError(fn, status, code) {
  try {
    fn();
  } catch (err) {
    assert.equal(err.status, status, `期望 HTTP ${status}，实际 ${err.status}: ${err.message}`);
    if (code) assert.equal(err.code, code, `期望错误码 ${code}，实际 ${err.code}: ${err.message}`);
    return err;
  }
  assert.fail(`期望抛出 ${status}/${code}，但调用成功`);
}

const reconRow = (over = {}) => ({
  channel: 'wechat',
  lineNo: 'L1',
  version: 1,
  direction: 'PAYMENT',
  externalRef: 'wx-1',
  amount: 20000,
  ...over,
});

const submitRecon = (p, rows, extra = {}) =>
  call(p, 'POST', '/api/recon/batches', { asOf: '2026-12-01T11:00:00Z', rows, ...extra });

const payCharge = (p, chargeId, ref, channel = 'wechat', paidAt = '2026-12-01T09:00:00Z') =>
  call(p, 'POST', `/api/charges/${chargeId}/pay`, { channel, externalRef: ref, paidAt });

const account = (p, subjectId = 'subj_old') =>
  call(p, 'GET', `/api/settlement-accounts/${subjectId}`).body;

const reconLines = (p, filter = {}) =>
  call(p, 'GET', `/api/recon/lines?${new URLSearchParams(filter).toString()}`).body;

/** 跨 subj_old / subj_new 的合并结账：旧账单补助 8000（自付 12000），新账单补助 5000（自付 15000）。 */
function setupCrossSubjectSettlement(p, { settlementNo = 'SET-RC', oldSubsidy = 8000, newSubsidy = 5000 } = {}) {
  call(p, 'POST', '/api/migrations', {
    fromSubjectId: 'subj_old',
    toSubjectId: 'subj_new',
    effectiveFrom: '2026-10',
    projects: [{ projectId: 'P-A' }],
    subscriptions: [{ subscriptionId: p.s1.subscriptionId }],
    asOf: '2026-09-25T00:00:00Z',
  });
  const newCharge = call(p, 'POST', '/api/projects/P-A/bill', {
    cycle: 'monthly',
    subscriptions: [{ subscriptionId: p.s1.subscriptionId, period: '2026-11' }],
    idempotencyKey: 'bill-nov-new',
  }).body.charges[0];
  const reqOld = call(p, 'GET', `/api/charges/${p.seededChargeIds.M001}`).body.paymentRequestId;
  const reqNew = call(p, 'GET', `/api/charges/${newCharge.chargeId}`).body.paymentRequestId;
  const created = call(p, 'POST', '/api/settlements', {
    settlementNo,
    memberId: 'M001',
    paymentChannel: 'wechat',
    asOf: '2026-12-01T12:00:00Z',
    charges: [
      { requestId: reqOld, poolId: p.seededPoolIds.oldGeneral, subsidyAmount: oldSubsidy },
      { requestId: reqNew, poolId: p.seededPoolIds.newGeneral, subsidyAmount: newSubsidy },
    ],
  });
  assert.equal(created.status, 201);
  return { settlement: created.body.settlement, newCharge };
}

const paySettlement = (p, settlementId, ref, amount) =>
  call(p, 'POST', `/api/settlements/${settlementId}/pay`, {
    channel: 'wechat',
    externalRef: ref,
    ...(amount === undefined ? {} : { amount }),
    paidAt: '2026-12-01T12:05:00Z',
  });

// ---------------------------------------------------------------------------
// 1. 对账批次：版本、幂等、冲突、原子性
// ---------------------------------------------------------------------------

test('对账批次提交后按 channel+lineNo 建档，批次与明细均可查询', () => {
  const p = makePlatform();
  const res = submitRecon(p, [reconRow()], { batchNo: 'RCB-001', operator: 'channel-bot' });
  assert.equal(res.status, 201);
  assert.equal(res.body.replayed, false);
  const batch = res.body.reconBatch;
  assert.equal(batch.reconBatchId, 'rcb_0001');
  assert.equal(batch.batchNo, 'RCB-001');
  assert.equal(batch.rowCount, 1);
  assert.equal(batch.rows[0].outcome, 'INSERTED');
  assert.equal(batch.rows[0].matchStatus, 'NO_RECEIPT'); // 尚无回执

  const gotBatch = call(p, 'GET', '/api/recon/batches/RCB-001').body;
  assert.equal(gotBatch.reconBatchId, 'rcb_0001');
  const lines = reconLines(p);
  assert.equal(lines.items.length, 1);
  assert.equal(lines.items[0].reconLineId, 'rln_00001');
  assert.equal(lines.items[0].channel, 'wechat');
  assert.equal(lines.items[0].lineNo, 'L1');
  assert.equal(lines.summary.byMatchStatus.NO_RECEIPT, 1);
});

test('同版本同内容重送（含批次号重放）幂等，不产生重复行或重复入账', () => {
  const p = makePlatform();
  payCharge(p, p.seededChargeIds.M003, 'wx-15000');
  const body = [reconRow({ externalRef: 'wx-15000', amount: 15000, lineNo: 'L1' })];
  const first = submitRecon(p, body, { batchNo: 'RCB-IDEM' });
  assert.equal(first.status, 201);
  const entriesAfterFirst = account(p).entries.length;

  // 同批次号同内容 → 返回原批次
  const replayBatch = submitRecon(p, body, { batchNo: 'RCB-IDEM' });
  assert.equal(replayBatch.status, 200);
  assert.equal(replayBatch.body.replayed, true);
  assert.equal(replayBatch.body.reconBatch.reconBatchId, 'rcb_0001');

  // 无批次号、逐行重送同样内容 → 行 outcome=REPLAY，不新增版本/入账
  const replayRows = submitRecon(p, body);
  assert.equal(replayRows.status, 201); // 新的提交批次记录
  assert.equal(replayRows.body.reconBatch.rows[0].outcome, 'REPLAY');
  const line = reconLines(p, { externalRef: 'wx-15000' }).items[0];
  assert.equal(line.versionHistory.length, 1);
  assert.equal(account(p).entries.length, entriesAfterFirst); // 只有一条 RECON_CREDIT
  assert.equal(account(p).creditedAmount, 15000);
});

test('同版本改内容 → 409 RECON_VERSION_CONTENT_CONFLICT，整批零写入', () => {
  const p = makePlatform();
  submitRecon(p, [reconRow({ amount: 20000 })]);
  const before = reconLines(p).items[0];

  const err = expectError(
    () => submitRecon(p, [reconRow({ amount: 19999 })], { batchNo: 'RCB-CHG' }),
    409, 'RECON_VERSION_CONTENT_CONFLICT',
  );
  assert.match(err.message, /同版本/);
  // 失败批次未登记批次号
  assert.throws(() => call(p, 'GET', '/api/recon/batches/RCB-CHG'), (e) => e.status === 404);
  // 原行内容不变
  const after = reconLines(p).items[0];
  assert.equal(after.amount, 20000);
  assert.equal(after.version, 1);
  assert.equal(after.versionHistory.length, 1);
  assert.equal(before.reconLineId, after.reconLineId);
});

test('旧版本不能覆盖新版本 → 409 RECON_VERSION_STALE，零写入', () => {
  const p = makePlatform();
  submitRecon(p, [reconRow({ version: 2, externalRef: 'wx-v2', amount: 20000 })]);
  expectError(
    () => submitRecon(p, [reconRow({ version: 1, externalRef: 'wx-v1', amount: 20000 })]),
    409, 'RECON_VERSION_STALE',
  );
  const line = reconLines(p, { lineNo: 'L1' }).items[0];
  assert.equal(line.version, 2);
  assert.equal(line.externalRef, 'wx-v2');
});

test('更高版本可替换原行，版本历史完整；作废行变为 VOID 且不再是有效行', () => {
  const p = makePlatform();
  submitRecon(p, [reconRow({ version: 1, externalRef: 'wx-a', amount: 20000 })]);
  const replaced = submitRecon(p, [reconRow({ version: 2, externalRef: 'wx-b', amount: 21000 })]);
  assert.equal(replaced.body.reconBatch.rows[0].outcome, 'REPLACED');
  let line = reconLines(p, { lineNo: 'L1' }).items[0];
  assert.equal(line.version, 2);
  assert.equal(line.externalRef, 'wx-b');
  assert.equal(line.amount, 21000);
  assert.equal(line.status, 'ACTIVE');
  assert.equal(line.versionHistory.map((h) => h.version).join(','), '1,2');

  const voided = submitRecon(p, [reconRow({ version: 3, action: 'VOID', externalRef: 'wx-b', amount: 21000 })]);
  assert.equal(voided.body.reconBatch.rows[0].outcome, 'VOIDED');
  line = reconLines(p, { lineNo: 'L1' }).items[0];
  assert.equal(line.status, 'VOID');
  assert.equal(line.effective, false);
  assert.equal(line.versionHistory.length, 3);
  const summary = reconLines(p).summary;
  assert.equal(summary.activeLines, 0);
});

test('批次结构非法（缺字段/坏方向/坏金额/重复行号）整体 400 且零写入', () => {
  const p = makePlatform();
  expectError(() => submitRecon(p, [{ lineNo: 'L1', version: 1, direction: 'PAYMENT', externalRef: 'x' }]), 400); // 缺 amount/channel
  expectError(() => submitRecon(p, [reconRow({ direction: 'WITHDRAW' })]), 400);
  expectError(() => submitRecon(p, [reconRow({ amount: -1 })]), 400);
  expectError(() => submitRecon(p, [reconRow({ version: 0 })]), 400);
  expectError(() => submitRecon(p, []), 400);
  expectError(() => submitRecon(p, 'not-array'), 400);
  assert.equal(reconLines(p).items.length, 0);
  assert.equal(call(p, 'GET', '/api/recon/batches').body.items.length, 0);

  // 批次级默认 channel 可被行继承
  const ok = submitRecon(p, [{ lineNo: 'L9', version: 1, direction: 'REFUND', externalRef: 'r1', amount: 10 }],
    { channel: 'alipay' });
  assert.equal(ok.status, 201);
  assert.equal(reconLines(p, { channel: 'alipay' }).items[0].channel, 'alipay');
});

test('同一批次内同一行号按顺序应用多个版本', () => {
  const p = makePlatform();
  const res = submitRecon(p, [
    reconRow({ lineNo: 'L1', version: 1, externalRef: 'wx-1', amount: 100 }),
    reconRow({ lineNo: 'L1', version: 2, externalRef: 'wx-2', amount: 200 }),
  ]);
  assert.equal(res.body.reconBatch.rows.map((r) => r.outcome).join(','), 'INSERTED,REPLACED');
  const line = reconLines(p, { lineNo: 'L1' }).items[0];
  assert.equal(line.version, 2);
  assert.equal(line.amount, 200);
});

test('同一渠道+方向+外部流水只允许一条有效行：跨行/批内重复均拒绝，作废后释放', () => {
  const p = makePlatform();
  submitRecon(p, [reconRow({ lineNo: 'L1', externalRef: 'wx-dup', amount: 100 })]);
  const err = expectError(
    () => submitRecon(p, [reconRow({ lineNo: 'L2', externalRef: 'wx-dup', amount: 100 })]),
    409, 'RECON_DUPLICATE_EXTERNAL_REF',
  );
  assert.equal(err.details.duplicateLineKey, 'wechat::L2');
  assert.equal(err.details.existingLineKey, 'wechat::L1');

  // 同批次内两条不同行号同流水
  expectError(
    () => submitRecon(p, [
      reconRow({ lineNo: 'L3', externalRef: 'wx-batch-dup', amount: 100 }),
      reconRow({ lineNo: 'L4', externalRef: 'wx-batch-dup', amount: 100 }),
    ]),
    409, 'RECON_DUPLICATE_EXTERNAL_REF',
  );
  assert.equal(reconLines(p, { externalRef: 'wx-batch-dup' }).items.length, 0);

  // 渠道或方向不同不算重复
  submitRecon(p, [reconRow({ lineNo: 'L5', channel: 'alipay', externalRef: 'wx-dup', amount: 100 })]);
  submitRecon(p, [reconRow({ lineNo: 'L6', direction: 'REFUND', externalRef: 'wx-dup', amount: 100 })]);

  // 原行作废后，同流水可由另一行重新成为有效行
  submitRecon(p, [reconRow({ lineNo: 'L1', version: 2, action: 'VOID', externalRef: 'wx-dup', amount: 100 })]);
  const again = submitRecon(p, [reconRow({ lineNo: 'L7', externalRef: 'wx-dup', amount: 100 })]);
  assert.equal(again.status, 201);
});

test('对账批次号换内容 → 409 RECON_BATCH_NO_CONFLICT', () => {
  const p = makePlatform();
  submitRecon(p, [reconRow({ lineNo: 'L1', amount: 100 })], { batchNo: 'RB-X' });
  expectError(
    () => submitRecon(p, [reconRow({ lineNo: 'L1', amount: 200 })], { batchNo: 'RB-X' }),
    409, 'RECON_BATCH_NO_CONFLICT',
  );
});

// ---------------------------------------------------------------------------
// 2. 匹配三态与到达顺序
// ---------------------------------------------------------------------------

test('金额不符行可查询且不入账，升版本改对后立即匹配入账', () => {
  const p = makePlatform();
  payCharge(p, p.seededChargeIds.M003, 'wx-mm-1', 'wechat'); // 15000 -> subj_old
  submitRecon(p, [reconRow({ lineNo: 'MM', externalRef: 'wx-mm-1', amount: 14999 })]);
  let line = reconLines(p, { lineNo: 'MM' }).items[0];
  assert.equal(line.matchStatus, 'AMOUNT_MISMATCH');
  assert.equal(line.receiptAmount, 15000);
  assert.equal(line.amountDifference, -1);
  assert.equal(line.matched, false);
  assert.equal(account(p).creditedAmount, 0);
  assert.equal(reconLines(p, { matchStatus: 'AMOUNT_MISMATCH' }).items.length, 1);
  assert.equal(reconLines(p, { matchStatus: 'NO_RECEIPT' }).items.length, 0);

  // 缺回执态
  submitRecon(p, [reconRow({ lineNo: 'NR', externalRef: 'wx-nope', amount: 100 })]);
  assert.equal(reconLines(p, { matchStatus: 'NO_RECEIPT' }).items[0].lineNo, 'NR');

  // 高版本更正金额 → 匹配并入账
  submitRecon(p, [reconRow({ lineNo: 'MM', version: 2, externalRef: 'wx-mm-1', amount: 15000 })]);
  line = reconLines(p, { lineNo: 'MM' }).items[0];
  assert.equal(line.matchStatus, 'MATCHED');
  assert.equal(line.allocatable, true);
  assert.equal(account(p).creditedAmount, 15000);
});

test('明细先到、回执后到：支付完成后查询状态与可划款额度立即反映', () => {
  const p = makePlatform();
  submitRecon(p, [reconRow({ lineNo: 'FIRST', externalRef: 'wx-later', amount: 20000 })]);
  assert.equal(reconLines(p, { externalRef: 'wx-later' }).items[0].matchStatus, 'NO_RECEIPT');
  const balBefore = account(p).ledgerBalanceAmount;

  const payRes = payCharge(p, p.seededChargeIds.M001, 'wx-later', 'wechat'); // 20000 subj_old
  assert.equal(payRes.status, 200);

  const line = reconLines(p, { externalRef: 'wx-later' }).items[0];
  assert.equal(line.matchStatus, 'MATCHED');
  assert.equal(line.posted.creditEntryIds.length, 1);
  const acc = account(p);
  assert.equal(acc.ledgerBalanceAmount - balBefore, 20000);
  assert.equal(acc.availableAmount, 20000);
});

test('渠道与方向隔离：不同渠道/方向的同流水不匹配', () => {
  const p = makePlatform();
  payCharge(p, p.seededChargeIds.M001, 'wx-iso', 'wechat');
  submitRecon(p, [
    reconRow({ lineNo: 'A', channel: 'alipay', externalRef: 'wx-iso', amount: 20000 }), // 渠道不符
    reconRow({ lineNo: 'B', direction: 'REFUND', externalRef: 'wx-iso', amount: 20000 }), // 方向不符
    reconRow({ lineNo: 'C', channel: 'wechat', direction: 'PAYMENT', externalRef: 'wx-iso', amount: 20000 }),
  ]);
  const byLine = (ln) => reconLines(p, { lineNo: ln }).items[0];
  assert.equal(byLine('A').matchStatus, 'NO_RECEIPT');
  assert.equal(byLine('B').matchStatus, 'NO_RECEIPT');
  assert.equal(byLine('C').matchStatus, 'MATCHED');
});

test('退款对账行匹配退款回执只核实流水，不产生第二次扣减', () => {
  const p = makePlatform();
  payCharge(p, p.seededChargeIds.M001, 'wx-ref-1', 'wechat');
  const refund = call(p, 'POST', `/api/charges/${p.seededChargeIds.M001}/refund`, {
    amount: 20000, channel: 'wechat', originalExternalRef: 'wx-ref-1', asOf: '2026-12-01T10:00:00Z',
  }).body;
  const refundSerial = refund.receipt.externalRef;
  assert.ok(refundSerial.startsWith('wx-ref-1-REFUND-'));

  // 退款发生即扣减
  let acc = account(p);
  assert.equal(acc.refundDebitedAmount, 20000);
  assert.equal(acc.ledgerBalanceAmount, -20000);
  assert.equal(acc.pendingDeductionAmount, 20000);

  submitRecon(p, [
    reconRow({ lineNo: 'P', direction: 'PAYMENT', externalRef: 'wx-ref-1', amount: 20000 }),
    reconRow({ lineNo: 'R', direction: 'REFUND', externalRef: refundSerial, amount: 20000 }),
  ]);
  const lines = reconLines(p);
  assert.equal(lines.items.find((x) => x.lineNo === 'R').matchStatus, 'MATCHED');
  acc = account(p);
  const debitEntries = acc.entries.filter((e) => e.kind === 'REFUND_DEBIT');
  assert.equal(debitEntries.length, 1); // 渠道退款对账没有再扣一次
  assert.equal(acc.refundDebitedAmount, 20000);
  // 收款入账冲抵待抵扣
  assert.equal(acc.creditedAmount, 20000);
  assert.equal(acc.ledgerBalanceAmount, 0);
  assert.equal(acc.pendingDeductionAmount, 0);
});

// ---------------------------------------------------------------------------
// 3. 归属规则
// ---------------------------------------------------------------------------

test('普通收款匹配后归原回执的收款主体', () => {
  const p = makePlatform();
  // M003 的 P-B 种子账款始终归 subj_old
  payCharge(p, p.seededChargeIds.M003, 'wx-m3', 'wechat');
  submitRecon(p, [reconRow({ lineNo: 'M3', externalRef: 'wx-m3', amount: 15000 })]);
  const oldAcc = account(p, 'subj_old');
  const newAcc = account(p, 'subj_new');
  assert.equal(oldAcc.creditedAmount, 15000);
  assert.equal(newAcc.creditedAmount, 0);
  const credit = oldAcc.entries.find((e) => e.kind === 'RECON_CREDIT');
  assert.equal(credit.source.attribution, 'CHARGE_RECEIPT_SUBJECT');
  assert.equal(credit.source.chargeId, p.seededChargeIds.M003);
  assert.equal(credit.source.reconLineId, 'rln_00001');
  assert.equal(credit.source.receiptId, 'rcpt_00001');
});

test('合并结账一笔实收按各账单自付额拆分给原收费主体，补助不参与', () => {
  const p = makePlatform();
  const { settlement } = setupCrossSubjectSettlement(p);
  paySettlement(p, settlement.settlementId, 'wx-set-split');
  submitRecon(p, [reconRow({ lineNo: 'SET', externalRef: 'wx-set-split', amount: settlement.selfPayTotal })]);
  assert.equal(settlement.selfPayTotal, 27000); // 12000 + 15000

  const oldAcc = account(p, 'subj_old');
  const newAcc = account(p, 'subj_new');
  assert.equal(oldAcc.creditedAmount, 12000);
  assert.equal(newAcc.creditedAmount, 15000);
  const oldCredit = oldAcc.entries.find((e) => e.kind === 'RECON_CREDIT');
  const newCredit = newAcc.entries.find((e) => e.kind === 'RECON_CREDIT');
  assert.equal(oldCredit.source.attribution, 'SETTLEMENT_BILL_SELF_PAY');
  assert.equal(oldCredit.source.billId, 'bill_01');
  assert.equal(newCredit.source.billId, 'bill_02');
  assert.equal(oldCredit.source.settlementId, settlement.settlementId);

  const line = reconLines(p, { lineNo: 'SET' }).items[0];
  assert.deepEqual(line.attribution.map((s) => [s.subjectId, s.amount]), [
    ['subj_old', 12000],
    ['subj_new', 15000],
  ]);
  assert.equal(line.allocatable, true);
  // 补助 13000 从未出现在任何主体的现金入账中
  assert.equal(oldAcc.creditedAmount + newAcc.creditedAmount, settlement.selfPayTotal);
});

test('取消/超时后收到又整笔退回的迟到款匹配可见但不参与划款，自动退款不扣主体', () => {
  const p = makePlatform();
  // M004 两张未付账款组成结账（均归 subj_old，无补助）
  const c2 = call(p, 'POST', '/api/projects/P-A/bill', {
    cycle: 'monthly',
    subscriptions: [{ subscriptionId: p.s4.subscriptionId, period: '2026-11' }],
    idempotencyKey: 'bill-m4-nov',
  }).body.charges[0];
  const req1 = call(p, 'GET', `/api/charges/${p.seededChargeIds.M004}`).body.paymentRequestId;
  const req2 = call(p, 'GET', `/api/charges/${c2.chargeId}`).body.paymentRequestId;
  const st = call(p, 'POST', '/api/settlements', {
    settlementNo: 'SET-LATE', memberId: 'M004', paymentChannel: 'wechat', asOf: '2026-12-01T12:00:00Z',
    charges: [{ requestId: req1 }, { requestId: req2 }],
  }).body.settlement;
  assert.equal(st.selfPayTotal, 40000);

  call(p, 'POST', `/api/settlements/${st.settlementId}/cancel`, { reason: '会员取消', asOf: '2026-12-01T12:10:00Z' });
  const latePay = paySettlement(p, st.settlementId, 'wx-late-1', 40000);
  assert.equal(latePay.body.settlement.lateCash.externalRef, 'wx-late-1');
  const autoRefundSerial = latePay.body.settlement.lateCash.refund.externalRef;

  submitRecon(p, [
    reconRow({ lineNo: 'LATE-P', externalRef: 'wx-late-1', amount: 40000 }),
    reconRow({ lineNo: 'LATE-R', direction: 'REFUND', externalRef: autoRefundSerial, amount: 40000 }),
  ]);
  const payLine = reconLines(p, { lineNo: 'LATE-P' }).items[0];
  assert.equal(payLine.matchStatus, 'MATCHED');
  assert.equal(payLine.allocatable, false);
  assert.equal(payLine.exclusionReason, 'LATE_CASH_REFUNDED');
  assert.deepEqual(payLine.attribution, []);
  const refundLine = reconLines(p, { lineNo: 'LATE-R' }).items[0];
  assert.equal(refundLine.matchStatus, 'MATCHED');

  const acc = account(p, 'subj_old');
  assert.equal(acc.entries.length, 0); // 迟到款与自动退回均不进主体账户
  assert.equal(acc.ledgerBalanceAmount, 0);
  assert.equal(acc.availableAmount, 0);
});

test('合并结账按账单退款只扣该账单自付额到原主体，补助回池不扣现金', () => {
  const p = makePlatform();
  const { settlement } = setupCrossSubjectSettlement(p);
  paySettlement(p, settlement.settlementId, 'wx-set-refund');
  submitRecon(p, [reconRow({ lineNo: 'SET', externalRef: 'wx-set-refund', amount: 27000 })]);

  // 退第一张账单（seeded M001，subj_old：账单 20000 = 补助 8000 + 自付 12000）
  const refundRes = call(p, 'POST', `/api/charges/${p.seededChargeIds.M001}/refund`, {
    asOf: '2026-12-01T13:00:00Z',
  }).body;
  assert.equal(refundRes.refund.mode, 'SETTLEMENT_BILL_FULL');
  assert.equal(refundRes.refund.cashRefundAmount, 12000);
  assert.equal(refundRes.refund.subsidyRefundAmount, 8000);

  const oldAcc = account(p, 'subj_old');
  const newAcc = account(p, 'subj_new');
  assert.equal(oldAcc.creditedAmount, 12000);
  assert.equal(oldAcc.refundDebitedAmount, 12000); // 只扣自付现金
  assert.equal(oldAcc.ledgerBalanceAmount, 0);
  assert.equal(newAcc.ledgerBalanceAmount, 15000); // 另一主体账单不受影响
  const debit = oldAcc.entries.find((e) => e.kind === 'REFUND_DEBIT');
  assert.equal(debit.source.billId, 'bill_01');
  assert.equal(debit.source.settlementId, settlement.settlementId);
  // 补助已回池
  const pool = call(p, 'GET', `/api/subsidy-pools/${p.seededPoolIds.oldGeneral}/balance`).body;
  assert.equal(pool.usedAmount, 0);
  assert.equal(pool.availableAmount, 100000);
});

test('普通账款部分退款按实退金额立即扣减，后续收款入账按全额匹配', () => {
  const p = makePlatform();
  payCharge(p, p.seededChargeIds.M004, 'wx-partial', 'wechat'); // 20000
  call(p, 'POST', `/api/charges/${p.seededChargeIds.M004}/refund`, { amount: 5000, asOf: '2026-12-01T10:00:00Z' });
  let acc = account(p);
  assert.equal(acc.refundDebitedAmount, 5000);
  assert.equal(acc.ledgerBalanceAmount, -5000);
  assert.equal(acc.pendingDeductionAmount, 5000);

  submitRecon(p, [reconRow({ lineNo: 'P', externalRef: 'wx-partial', amount: 20000 })]);
  acc = account(p);
  assert.equal(acc.creditedAmount, 20000);
  assert.equal(acc.ledgerBalanceAmount, 15000); // 20000 - 5000
  assert.equal(acc.pendingDeductionAmount, 0);
  assert.equal(acc.availableAmount, 15000);
});

// ---------------------------------------------------------------------------
// 4. 更正/作废冲回与已划款的关系
// ---------------------------------------------------------------------------

test('对账更正/作废撤回已入账款，即便已经划过款；已发划款不撤销', () => {
  const p = makePlatform();
  payCharge(p, p.seededChargeIds.M003, 'wx-corr', 'wechat'); // 15000 subj_old
  submitRecon(p, [reconRow({ lineNo: 'C1', externalRef: 'wx-corr', amount: 15000 })]);
  assert.equal(account(p).ledgerBalanceAmount, 15000);

  const pb = call(p, 'POST', '/api/payout-batches', {
    batchNo: 'PAY-CORR', asOf: '2026-12-01T13:00:00Z',
    lines: [{ lineNo: 'P1', subjectId: 'subj_old', amount: 15000 }],
  }).body.payoutBatch;
  call(p, 'POST', `/api/payout-batches/${pb.payoutBatchId}/results`, {
    results: [{ lineNo: 'P1', result: 'SUCCESS', channelSerial: 'bank-1' }],
  });
  let acc = account(p);
  assert.equal(acc.paidAmount, 15000);
  assert.equal(acc.ledgerBalanceAmount, 0); // 入账 15000 - 占用转出 15000

  // 渠道更正：同 lineNo 高版本作废收款行 → 红字冲回 15000
  submitRecon(p, [reconRow({ lineNo: 'C1', version: 2, action: 'VOID', externalRef: 'wx-corr', amount: 15000 })],
    { batchNo: 'RCB-VOID' });
  acc = account(p);
  assert.equal(acc.reversalAmount, 15000);
  assert.equal(acc.ledgerBalanceAmount, -15000);
  assert.equal(acc.pendingDeductionAmount, 15000);
  assert.equal(acc.availableAmount, 0);
  // 已发出且成功的划款不被撤销
  assert.equal(acc.paidAmount, 15000);
  const batchAfter = call(p, 'GET', `/api/payout-batches/${pb.payoutBatchId}`).body;
  assert.equal(batchAfter.status, 'COMPLETED');
  assert.equal(batchAfter.lines[0].status, 'SUCCESS');
  const reversal = acc.entries.find((e) => e.kind === 'RECON_REVERSAL');
  assert.equal(reversal.source.reason, 'RECON_ROW_VOIDED');
  assert.deepEqual(reversal.source.reversedCreditEntryIds, [acc.entries.find((e) => e.kind === 'RECON_CREDIT').entryId]);

  // 后续实收入账冲抵待抵扣
  payCharge(p, p.seededChargeIds.M004, 'wx-offset', 'wechat'); // 20000
  submitRecon(p, [reconRow({ lineNo: 'C2', externalRef: 'wx-offset', amount: 20000 })]);
  acc = account(p);
  assert.equal(acc.pendingDeductionAmount, 0);
  assert.equal(acc.ledgerBalanceAmount, 5000); // -15000 + 20000
});

test('对账金额更正导致不匹配时冲回旧入账，改对后重新入账', () => {
  const p = makePlatform();
  payCharge(p, p.seededChargeIds.M003, 'wx-fix', 'wechat'); // 15000
  submitRecon(p, [reconRow({ lineNo: 'F1', externalRef: 'wx-fix', amount: 15000 })]);
  assert.equal(account(p).creditedAmount, 15000);

  submitRecon(p, [reconRow({ lineNo: 'F1', version: 2, externalRef: 'wx-fix', amount: 14000 })]);
  let acc = account(p);
  assert.equal(acc.reversalAmount, 15000);
  assert.equal(acc.creditedAmount, 15000); //  gross 累计
  assert.equal(acc.ledgerBalanceAmount, 0); // +15000 - 15000
  assert.equal(reconLines(p, { lineNo: 'F1' }).items[0].matchStatus, 'AMOUNT_MISMATCH');

  submitRecon(p, [reconRow({ lineNo: 'F1', version: 3, externalRef: 'wx-fix', amount: 15000 })]);
  acc = account(p);
  assert.equal(acc.creditedAmount, 30000); // 第二次入账 15000
  assert.equal(acc.reversalAmount, 15000);
  assert.equal(acc.ledgerBalanceAmount, 15000);
  // 幂等再跑一次查询不会重复入账
  call(p, 'GET', '/api/settlement-accounts/subj_old');
  assert.equal(account(p).entries.filter((e) => e.kind === 'RECON_CREDIT').length, 2);
});

// ---------------------------------------------------------------------------
// 5. 划款批次：校验、占用、幂等、防重复
// ---------------------------------------------------------------------------

test('划款批次多主体一次提交：全部可扣时整批发出并逐行占用', () => {
  const p = makePlatform();
  // 给两个主体各造一笔已对账收款
  payCharge(p, p.seededChargeIds.M003, 'wx-old-cash', 'wechat'); // 15000 subj_old
  submitRecon(p, [reconRow({ lineNo: 'O1', externalRef: 'wx-old-cash', amount: 15000 })]);
  const { settlement } = setupCrossSubjectSettlement(p, { settlementNo: 'SET-PAY' });
  paySettlement(p, settlement.settlementId, 'wx-set-cash');
  submitRecon(p, [reconRow({ lineNo: 'S1', externalRef: 'wx-set-cash', amount: settlement.selfPayTotal })]);
  // subj_old 还有 12000 结账拆分 → 合计 27000；subj_new 15000

  const res = call(p, 'POST', '/api/payout-batches', {
    batchNo: 'PAY-BATCH-1', operator: 'finance-wang', asOf: '2026-12-01T13:00:00Z',
    lines: [
      { lineNo: 'PA', subjectId: 'subj_old', amount: 27000 },
      { lineNo: 'PB', subjectId: 'subj_new', amount: 15000 },
    ],
  });
  assert.equal(res.status, 201);
  const batch = res.body.payoutBatch;
  assert.equal(batch.payoutBatchId, 'pob_0001');
  assert.equal(batch.status, 'ISSUED');
  assert.equal(batch.totalAmount, 42000);
  assert.deepEqual(batch.lines.map((l) => [l.lineNo, l.status]), [['PA', 'HELD'], ['PB', 'HELD']]);
  assert.equal(batch.summary.heldAmount, 42000);

  const oldAcc = account(p, 'subj_old');
  const newAcc = account(p, 'subj_new');
  assert.equal(oldAcc.inTransitAmount, 27000);
  assert.equal(oldAcc.availableAmount, 0);
  assert.equal(newAcc.inTransitAmount, 15000);
  assert.equal(newAcc.availableAmount, 0);
  assert.equal(oldAcc.entries.filter((e) => e.kind === 'PAYOUT_HOLD').length, 1);
});

test('任一主体余额不足 → 整批拒绝、零占用，错误带 shortages 明细', () => {
  const p = makePlatform();
  payCharge(p, p.seededChargeIds.M003, 'wx-small', 'wechat'); // 15000
  submitRecon(p, [reconRow({ lineNo: 'O1', externalRef: 'wx-small', amount: 15000 })]);

  const err = expectError(
    () => call(p, 'POST', '/api/payout-batches', {
      batchNo: 'PAY-BAD',
      lines: [
        { lineNo: 'OK', subjectId: 'subj_old', amount: 15000 },
        { lineNo: 'NO', subjectId: 'subj_new', amount: 100 },
      ],
    }),
    409, 'PAYOUT_INSUFFICIENT_AVAILABLE',
  );
  assert.equal(err.details.shortages.length, 1);
  assert.equal(err.details.shortages[0].subjectId, 'subj_new');
  assert.equal(err.details.shortages[0].requestedAmount, 100);

  // 批次未创建、两个主体都没有占用
  assert.equal(call(p, 'GET', '/api/payout-batches').body.items.length, 0);
  assert.equal(account(p, 'subj_old').inTransitAmount, 0);
  assert.equal(account(p, 'subj_new').inTransitAmount, 0);
  assert.equal(account(p, 'subj_old').availableAmount, 15000);
});

test('同批次号重送同内容返回原批不重复占用；换内容冲突', () => {
  const p = makePlatform();
  payCharge(p, p.seededChargeIds.M003, 'wx-idem', 'wechat');
  submitRecon(p, [reconRow({ lineNo: 'O1', externalRef: 'wx-idem', amount: 15000 })]);
  const body = { batchNo: 'PAY-IDEM', lines: [{ lineNo: 'P1', subjectId: 'subj_old', amount: 15000 }] };
  const first = call(p, 'POST', '/api/payout-batches', body);
  assert.equal(first.status, 201);
  const holdEntries = account(p).entries.filter((e) => e.kind === 'PAYOUT_HOLD').length;

  const again = call(p, 'POST', '/api/payout-batches', body);
  assert.equal(again.status, 200);
  assert.equal(again.body.replayed, true);
  assert.equal(again.body.payoutBatch.payoutBatchId, first.body.payoutBatch.payoutBatchId);
  assert.equal(account(p).entries.filter((e) => e.kind === 'PAYOUT_HOLD').length, holdEntries);

  expectError(
    () => call(p, 'POST', '/api/payout-batches', {
      batchNo: 'PAY-IDEM', lines: [{ lineNo: 'P1', subjectId: 'subj_old', amount: 100 }],
    }),
    409, 'PAYOUT_BATCH_NO_CONFLICT',
  );
});

test('两个批次不能重复占用同一主体余额；余额内可再发', () => {
  const p = makePlatform();
  payCharge(p, p.seededChargeIds.M003, 'wx-pool', 'wechat'); // 15000
  submitRecon(p, [reconRow({ lineNo: 'O1', externalRef: 'wx-pool', amount: 15000 })]);

  call(p, 'POST', '/api/payout-batches', {
    batchNo: 'PAY-1', lines: [{ lineNo: 'P1', subjectId: 'subj_old', amount: 10000 }],
  });
  assert.equal(account(p).availableAmount, 5000);
  // 再发 6000 → 超额拒绝
  expectError(
    () => call(p, 'POST', '/api/payout-batches', {
      batchNo: 'PAY-2', lines: [{ lineNo: 'P2', subjectId: 'subj_old', amount: 6000 }],
    }),
    409, 'PAYOUT_INSUFFICIENT_AVAILABLE',
  );
  // 再发 5000 → 成功，余额归零
  const second = call(p, 'POST', '/api/payout-batches', {
    batchNo: 'PAY-2', lines: [{ lineNo: 'P2', subjectId: 'subj_old', amount: 5000 }],
  });
  assert.equal(second.status, 201);
  assert.equal(account(p).availableAmount, 0);
  assert.equal(account(p).inTransitAmount, 15000);
});

test('批次内同主体多行或行号重复 → 400；非法金额/主体 → 400/404', () => {
  const p = makePlatform();
  expectError(() => call(p, 'POST', '/api/payout-batches', {
    batchNo: 'PAY-DUP-SUBJ',
    lines: [
      { lineNo: 'A', subjectId: 'subj_old', amount: 100 },
      { lineNo: 'B', subjectId: 'subj_old', amount: 200 },
    ],
  }), 400);
  expectError(() => call(p, 'POST', '/api/payout-batches', {
    batchNo: 'PAY-DUP-LN',
    lines: [
      { lineNo: 'A', subjectId: 'subj_old', amount: 100 },
      { lineNo: 'A', subjectId: 'subj_new', amount: 200 },
    ],
  }), 400);
  expectError(() => call(p, 'POST', '/api/payout-batches', {
    batchNo: 'PAY-BAD-AMT', lines: [{ subjectId: 'subj_old', amount: 0 }],
  }), 400);
  expectError(() => call(p, 'POST', '/api/payout-batches', {
    batchNo: 'PAY-NO-SUBJ', lines: [{ subjectId: 'subj_ghost', amount: 100 }],
  }), 404);
  expectError(() => call(p, 'POST', '/api/payout-batches', { batchNo: 'PAY-EMPTY', lines: [] }), 400);
});

// ---------------------------------------------------------------------------
// 6. 渠道结果回报：乱序、幂等、冲突、失败释放、负余额不拒收
// ---------------------------------------------------------------------------

function issuedTwoSubjectBatch(p) {
  payCharge(p, p.seededChargeIds.M003, 'wx-r1', 'wechat'); // 15000 old
  submitRecon(p, [reconRow({ lineNo: 'O1', externalRef: 'wx-r1', amount: 15000 })]);
  const { settlement } = setupCrossSubjectSettlement(p, { settlementNo: 'SET-RES' });
  paySettlement(p, settlement.settlementId, 'wx-set-r');
  submitRecon(p, [reconRow({ lineNo: 'S1', externalRef: 'wx-set-r', amount: settlement.selfPayTotal })]);
  // old = 15000 + 12000 = 27000；new = 15000
  const res = call(p, 'POST', '/api/payout-batches', {
    batchNo: 'PAY-RES', asOf: '2026-12-01T13:00:00Z',
    lines: [
      { lineNo: 'P-OLD', subjectId: 'subj_old', amount: 27000 },
      { lineNo: 'P-NEW', subjectId: 'subj_new', amount: 15000 },
    ],
  });
  return res.body.payoutBatch;
}

test('渠道按明细行乱序回报：成功计实付，失败解除占用并重算可划款额，批次最终 COMPLETED', () => {
  const p = makePlatform();
  const batch = issuedTwoSubjectBatch(p);

  // 先回报新主体成功（乱序）
  const r1 = call(p, 'POST', `/api/payout-batches/${batch.payoutBatchId}/results`, {
    asOf: '2026-12-01T14:00:00Z',
    results: [{ lineNo: 'P-NEW', result: 'SUCCESS', channelSerial: 'bank-new-1' }],
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.payoutBatch.status, 'ISSUED'); // 还有一行在途
  const newAcc = account(p, 'subj_new');
  assert.equal(newAcc.paidAmount, 15000);
  assert.equal(newAcc.inTransitAmount, 0);
  assert.equal(newAcc.ledgerBalanceAmount, 0); // 占用已转为划出
  assert.equal(r1.body.payoutBatch.lines.find((l) => l.lineNo === 'P-NEW').channelSerial, 'bank-new-1');

  // 再回报旧主体失败
  const r2 = call(p, 'POST', `/api/payout-batches/${batch.payoutBatchId}/results`, {
    results: [{ subjectId: 'subj_old', result: 'FAILED', reason: '开户名与主体不符' }],
  });
  assert.equal(r2.body.payoutBatch.status, 'COMPLETED');
  const oldLine = r2.body.payoutBatch.lines.find((l) => l.lineNo === 'P-OLD');
  assert.equal(oldLine.status, 'FAILED');
  assert.equal(oldLine.reason, '开户名与主体不符');

  const oldAcc = account(p, 'subj_old');
  assert.equal(oldAcc.failedAmount, 27000);
  assert.equal(oldAcc.inTransitAmount, 0);
  assert.equal(oldAcc.ledgerBalanceAmount, 27000); // 占用解除，余额恢复
  assert.equal(oldAcc.availableAmount, 27000);
  const release = oldAcc.entries.find((e) => e.kind === 'PAYOUT_RELEASE');
  assert.equal(release.signedAmount, 27000);
  assert.equal(release.source.holdEntryId, oldLine.holdEntryId);

  // 失败释放后的余额可用于新批次
  const reissue = call(p, 'POST', '/api/payout-batches', {
    batchNo: 'PAY-REISSUE', lines: [{ lineNo: 'R1', subjectId: 'subj_old', amount: 27000 }],
  });
  assert.equal(reissue.status, 201);
});

test('同一结果重复回报幂等：成功不重复计、失败不重复解除', () => {
  const p = makePlatform();
  const batch = issuedTwoSubjectBatch(p);
  const url = `/api/payout-batches/${batch.payoutBatchId}/results`;

  const firstOk = call(p, 'POST', url, { results: [{ lineNo: 'P-NEW', result: 'SUCCESS' }] });
  assert.equal(firstOk.body.applied.length, 1);
  const replayOk = call(p, 'POST', url, { results: [{ lineNo: 'P-NEW', result: 'SUCCESS' }] });
  assert.equal(replayOk.body.replayed, true);
  assert.equal(replayOk.body.replayedResults[0].lineNo, 'P-NEW');
  assert.equal(account(p, 'subj_new').paidAmount, 15000);

  call(p, 'POST', url, { results: [{ lineNo: 'P-OLD', result: 'FAILED', reason: 'x' }] });
  const replayFail = call(p, 'POST', url, { results: [{ lineNo: 'P-OLD', result: 'FAILED', reason: 'x' }] });
  assert.equal(replayFail.body.replayedResults.length, 1);
  const oldAcc = account(p, 'subj_old');
  assert.equal(oldAcc.entries.filter((e) => e.kind === 'PAYOUT_RELEASE').length, 1);
  assert.equal(oldAcc.failedAmount, 27000);
});

test('已终态行回报不同结果 → 409 PAYOUT_RESULT_CONFLICT，整份回报原子不应用', () => {
  const p = makePlatform();
  const batch = issuedTwoSubjectBatch(p);
  const url = `/api/payout-batches/${batch.payoutBatchId}/results`;
  call(p, 'POST', url, { results: [{ lineNo: 'P-NEW', result: 'SUCCESS' }] });

  const err = expectError(
    () => call(p, 'POST', url, {
      results: [
        { lineNo: 'P-OLD', result: 'SUCCESS' }, // 新应用
        { lineNo: 'P-NEW', result: 'FAILED' },   // 与已成功冲突
      ],
    }),
    409, 'PAYOUT_RESULT_CONFLICT',
  );
  assert.equal(err.details.currentResult, 'SUCCESS');
  // 原子性：P-OLD 仍是 HELD
  const fresh = call(p, 'GET', `/api/payout-batches/${batch.payoutBatchId}`).body;
  assert.equal(fresh.lines.find((l) => l.lineNo === 'P-OLD').status, 'HELD');
  assert.equal(fresh.lines.find((l) => l.lineNo === 'P-NEW').status, 'SUCCESS');
});

test('结果回报定位与取值校验：找不到行 404、坏结果 400、同回报重复行 400', () => {
  const p = makePlatform();
  const batch = issuedTwoSubjectBatch(p);
  const url = `/api/payout-batches/${batch.payoutBatchId}/results`;
  expectError(() => call(p, 'POST', url, { results: [{ lineNo: 'NOPE', result: 'SUCCESS' }] }), 404);
  expectError(() => call(p, 'POST', url, { results: [{ subjectId: 'subj_ghost', result: 'SUCCESS' }] }), 404);
  expectError(() => call(p, 'POST', url, { results: [{ lineNo: 'P-OLD', result: 'PENDING' }] }), 400);
  expectError(() => call(p, 'POST', url, { results: [] }), 400);
  expectError(() => call(p, 'POST', url, { results: [
    { lineNo: 'P-OLD', result: 'SUCCESS' },
    { lineNo: 'P-OLD', result: 'FAILED' },
  ] }), 400);
  expectError(() => call(p, 'POST', '/api/payout-batches/does-not-exist/results',
    { results: [{ lineNo: 'X', result: 'SUCCESS' }] }), 404);
});

test('对账更正使主体余额转负后，渠道结果仍被接受（SUCCESS 与 FAILED 均不拒收）', () => {
  // SUCCESS 路径
  const p1 = makePlatform();
  payCharge(p1, p1.seededChargeIds.M003, 'wx-neg', 'wechat'); // 15000
  submitRecon(p1, [reconRow({ lineNo: 'N1', externalRef: 'wx-neg', amount: 15000 })]);
  const b1 = call(p1, 'POST', '/api/payout-batches', {
    batchNo: 'PAY-NEG-S', lines: [{ lineNo: 'P1', subjectId: 'subj_old', amount: 10000 }],
  }).body.payoutBatch;
  // 发出后余额 5000；作废收款行冲回 15000 → 余额 -10000
  submitRecon(p1, [reconRow({ lineNo: 'N1', version: 2, action: 'VOID', externalRef: 'wx-neg', amount: 15000 })]);
  assert.equal(account(p1).ledgerBalanceAmount, -10000);
  const resS = call(p1, 'POST', `/api/payout-batches/${b1.payoutBatchId}/results`, {
    results: [{ lineNo: 'P1', result: 'SUCCESS' }],
  });
  assert.equal(resS.status, 200);
  assert.equal(resS.body.payoutBatch.lines[0].status, 'SUCCESS');
  const accS = account(p1);
  assert.equal(accS.paidAmount, 10000);
  assert.equal(accS.pendingDeductionAmount, 10000); // 缺口留待后续入账冲抵

  // FAILED 路径：负余额下失败回报照样解除占用
  const p2 = makePlatform();
  payCharge(p2, p2.seededChargeIds.M003, 'wx-neg2', 'wechat'); // 15000
  submitRecon(p2, [reconRow({ lineNo: 'N1', externalRef: 'wx-neg2', amount: 15000 })]);
  const b2 = call(p2, 'POST', '/api/payout-batches', {
    batchNo: 'PAY-NEG-F', lines: [{ lineNo: 'P1', subjectId: 'subj_old', amount: 10000 }],
  }).body.payoutBatch;
  submitRecon(p2, [reconRow({ lineNo: 'N1', version: 2, action: 'VOID', externalRef: 'wx-neg2', amount: 15000 })]);
  assert.equal(account(p2).ledgerBalanceAmount, -10000);
  assert.equal(account(p2).pendingDeductionAmount, 10000); // 回报前余额转负、显示待抵扣
  const resF = call(p2, 'POST', `/api/payout-batches/${b2.payoutBatchId}/results`, {
    results: [{ lineNo: 'P1', result: 'FAILED', reason: '渠道退票' }],
  });
  assert.equal(resF.status, 200); // 不因余额转负拒收失败结果
  const accF = account(p2);
  assert.equal(accF.entries.filter((e) => e.kind === 'PAYOUT_RELEASE').length, 1);
  assert.equal(accF.ledgerBalanceAmount, 0); // -10000 + 解除占用 10000
  assert.equal(accF.pendingDeductionAmount, 0); // 划款失败未真正划出，占用解除后无缺口
});

test('划款批次列表支持批次号/主体/行状态过滤', () => {
  const p = makePlatform();
  const batch = issuedTwoSubjectBatch(p);
  call(p, 'POST', `/api/payout-batches/${batch.payoutBatchId}/results`, {
    results: [{ lineNo: 'P-NEW', result: 'SUCCESS' }],
  });
  assert.equal(call(p, 'GET', '/api/payout-batches?batchNo=PAY-RES').body.items.length, 1);
  assert.equal(call(p, 'GET', '/api/payout-batches?subjectId=subj_new').body.items.length, 1);
  const held = call(p, 'GET', '/api/payout-batches?lineStatus=HELD').body.items;
  assert.equal(held.length, 1);
  assert.equal(held[0].payoutBatchId, batch.payoutBatchId);
  assert.equal(call(p, 'GET', '/api/payout-batches?status=COMPLETED').body.items.length, 0);
  call(p, 'POST', `/api/payout-batches/${batch.payoutBatchId}/results`, {
    results: [{ lineNo: 'P-OLD', result: 'FAILED' }],
  });
  assert.equal(call(p, 'GET', '/api/payout-batches?status=COMPLETED').body.items.length, 1);
});

// ---------------------------------------------------------------------------
// 7. HTTP 层 + 与既有规则共存
// ---------------------------------------------------------------------------

test('HTTP 层：对账→账户→划款→结果全链路，错误为结构化 JSON', async () => {
  const p = makePlatform();
  const server = createServer(p);
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const post = async (path, body) => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    };
    const get = async (path) => (await fetch(`${base}${path}`)).json();

    // 先用既有支付入口造一笔回执
    const pay = await post(`/api/charges/${p.seededChargeIds.M003}/pay`, {
      channel: 'wechat', externalRef: 'wx-http-1', paidAt: '2026-12-01T09:00:00Z',
    });
    assert.equal(pay.status, 200);

    const reconRes = await post('/api/recon/batches', {
      batchNo: 'HTTP-RC', channel: 'wechat',
      rows: [{ lineNo: 'H1', version: 1, direction: 'PAYMENT', externalRef: 'wx-http-1', amount: 15000 }],
    });
    assert.equal(reconRes.status, 201);
    assert.equal(reconRes.body.reconBatch.rows[0].matchStatus, 'MATCHED');

    const acc = await get('/api/settlement-accounts/subj_old');
    assert.equal(acc.availableAmount, 15000);

    // 余额不足的划款 → 409 且 details.shortages
    const badPayout = await post('/api/payout-batches', {
      batchNo: 'HTTP-PAY-BAD', lines: [{ lineNo: 'X', subjectId: 'subj_old', amount: 99999 }],
    });
    assert.equal(badPayout.status, 409);
    assert.equal(badPayout.body.error.code, 'PAYOUT_INSUFFICIENT_AVAILABLE');
    assert.ok(badPayout.body.error.details.shortages.length === 1);

    const payout = await post('/api/payout-batches', {
      batchNo: 'HTTP-PAY-1', lines: [{ lineNo: 'H-P1', subjectId: 'subj_old', amount: 15000 }],
    });
    assert.equal(payout.status, 201);
    const pid = payout.body.payoutBatch.payoutBatchId;

    const result = await post(`/api/payout-batches/${pid}/results`, {
      results: [{ lineNo: 'H-P1', result: 'SUCCESS', channelSerial: 'http-bank-1' }],
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.payoutBatch.status, 'COMPLETED');

    const accAfter = await get('/api/settlement-accounts/subj_old');
    assert.equal(accAfter.paidAmount, 15000);
    assert.equal(accAfter.ledgerBalanceAmount, 0);

    // 对账查询过滤
    const mismatches = await get('/api/recon/lines?matchStatus=AMOUNT_MISMATCH');
    assert.equal(mismatches.items.length, 0);
    const matched = await get('/api/recon/lines?matchStatus=MATCHED');
    assert.equal(matched.items.length, 1);

    // 未知路径 404
    const missing = await fetch(`${base}/api/payout-batches/nope`);
    assert.equal(missing.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('共存：账款已有签到时退款被拒，且不产生退款扣减条目', () => {
  const p = makePlatform();
  const chargeId = p.seededChargeIds.M001;
  payCharge(p, chargeId, 'wx-checkin-block', 'wechat');

  const session = call(p, 'POST', '/api/sessions', {
    projectId: 'P-A', title: '共存测试场', startAt: '2026-09-25T10:00:00Z', capacity: 5, asOf: '2026-09-01T00:00:00Z',
  }).body.session;
  const enr = call(p, 'POST', `/api/sessions/${session.sessionId}/enrollments`, {
    memberId: 'M001', chargeId, asOf: '2026-09-20T00:00:00Z',
  }).body.enrollment;
  call(p, 'POST', `/api/enrollments/${enr.enrollmentId}/check-in`, { asOf: '2026-09-25T10:00:00Z' });

  expectError(
    () => call(p, 'POST', `/api/charges/${chargeId}/refund`, { amount: 20000, asOf: '2026-11-11T00:00:00Z' }),
    409, 'REFUND_BLOCKED_BY_CHECKIN',
  );
  // 退款失败：主体账户没有任何扣减（仅有未来对账才会入账；此处未提交对账）
  const acc = account(p, 'subj_old');
  assert.equal(acc.entries.length, 0);
  assert.equal(acc.refundDebitedAmount, 0);
  // 既有结账能力仍正常
  const health = call(p, 'GET', '/api/health');
  assert.equal(health.status, 200);
});

test('主体账户列表覆盖两个种子主体且字段完整', () => {
  const p = makePlatform();
  const res = call(p, 'GET', '/api/settlement-accounts').body;
  assert.equal(res.items.map((x) => x.subjectId).join(','), 'subj_old,subj_new');
  for (const acc of res.items) {
    for (const key of [
      'creditedAmount', 'reversalAmount', 'refundDebitedAmount', 'inTransitAmount',
      'paidAmount', 'availableAmount', 'pendingDeductionAmount', 'ledgerBalanceAmount',
      'entries', 'payoutLines',
    ]) {
      assert.ok(key in acc, `账户视图缺少字段 ${key}`);
    }
  }
});
