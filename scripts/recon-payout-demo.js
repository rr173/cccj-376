'use strict';

/**
 * 渠道对账 + 模拟批次划款 —— 固定时钟端到端演示（同时是可复跑断言脚本）。
 * 运行：npm run recon-demo   或   node scripts/recon-payout-demo.js
 *
 * 本脚本扮演「模拟渠道 + 财务」：
 *   1. 先用既有结账/退款/支付能力制造现金回执（普通收款、合并结账、退款、迟到退回）；
 *   2. mockChannelStatement() 直接从系统回执生成渠道对账单行（模拟渠道文件），
 *      并演示「对账明细先到、回执后到」「版本更正/作废」「三态查询」；
 *   3. 财务查询主体账户（入账/扣减来源、在途、已划、可划款、待抵扣）；
 *   4. 提交划款批次（整批校验、幂等、防重复占用），渠道按行乱序回报；
 *   5. 演示对账作废发生在划款结果回报之前时，负余额也不拒收结果，
 *      以及后续实收入账冲抵待抵扣。
 * 关键断言失败会以非零码退出；每次新建 Platform 即回到种子状态，可任意复跑。
 */

const assert = require('node:assert/strict');
const { Platform } = require('../server/app.js');

let clock = new Date('2026-12-01T00:00:00.000Z');
const p = new Platform({ clock: () => clock });

const call = (method, urlPath, body) => p.handle(method, urlPath, body ?? null);
const section = (title) => console.log(`\n\n========== ${title} ==========`);
const line = (label, value) => console.log(`  ${label}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);

function expectApiError(label, fn, code) {
  try {
    fn();
  } catch (err) {
    assert.equal(err.code, code, `${label}: 期望 ${code}，实际 ${err.code}（${err.message}）`);
    console.log(`  ✓ ${label} → ${err.status} ${err.code}`);
    return err;
  }
  throw new assert.AssertionError({ message: `${label}: 期望报错 ${code}，但调用成功` });
}

/** 模拟渠道：把系统中已有的现金回执翻译成渠道对账单行（同渠道/方向/流水/金额）。 */
function mockChannelStatement() {
  const receipts = call('GET', '/api/receipts').body.items
    .filter((r) => r.channel && r.externalRef)
    .sort((a, b) => (a.receiptId < b.receiptId ? -1 : 1));
  const seqByChannel = new Map();
  return receipts.map((r) => {
    const n = (seqByChannel.get(r.channel) || 0) + 1;
    seqByChannel.set(r.channel, n);
    return {
      channel: r.channel,
      lineNo: `${r.channel}#${String(n).padStart(3, '0')}`,
      version: 1,
      direction: r.kind === 'PAYMENT' ? 'PAYMENT' : 'REFUND',
      externalRef: r.externalRef,
      amount: r.amount,
      _receiptId: r.receiptId,
    };
  });
}

const account = (subjectId) => call('GET', `/api/settlement-accounts/${subjectId}`).body;
const reconLines = (filter = {}) =>
  call('GET', `/api/recon/lines?${new URLSearchParams(filter).toString()}`).body;

console.log('=== 渠道对账与模拟批次划款演示 ===');
console.log('固定时钟起点:', clock.toISOString(), '（金额单位：分；时间均为 UTC）');
console.log('结算主体:', [...p.subjects.values()].map((s) => `${s.subjectId}(${s.name})`).join(' / '));

// ---------------------------------------------------------------------------
// Act 0：用既有能力制造四类现金事件
// ---------------------------------------------------------------------------
section('Act 0 既有收费/退款/结账规则制造现金回执');

// 0.1 普通收款后全额退款（M001 种子 9 月账款，归 subj_old）
const m1Charge = p.seededChargeIds.M001; // charge_00001, 20000
call('POST', `/api/charges/${m1Charge}/pay`, {
  channel: 'wechat', externalRef: 'wx-demo-m1-sep', paidAt: '2026-12-01T09:00:00Z',
});
const m1Refund = call('POST', `/api/charges/${m1Charge}/refund`, {
  amount: 20000, channel: 'wechat', originalExternalRef: 'wx-demo-m1-sep', asOf: '2026-12-01T10:00:00Z',
}).body;
line('M1 退款流水（渠道退款对账用）', m1Refund.receipt.externalRef);

// 退款发生即扣减主体；此时对账尚未提交 → 显示待抵扣
let oldAccEarly = account('subj_old');
line('退款后、对账前 subj_old 余额', {
  ledgerBalanceAmount: oldAccEarly.ledgerBalanceAmount,
  pendingDeductionAmount: oldAccEarly.pendingDeductionAmount,
  entries: oldAccEarly.entries.map((e) => [e.kind, e.signedAmount]),
});
assert.equal(oldAccEarly.refundDebitedAmount, 20000);
assert.equal(oldAccEarly.pendingDeductionAmount, 20000);

// 0.2 普通收款 M003（P-B，15000，subj_old）
call('POST', `/api/charges/${p.seededChargeIds.M003}/pay`, {
  channel: 'wechat', externalRef: 'wx-demo-m3', paidAt: '2026-12-01T09:05:00Z',
});
// 0.3 另一渠道 alipay 的普通收款 M004（20000，subj_old）
call('POST', `/api/charges/${p.seededChargeIds.M004}/pay`, {
  channel: 'alipay', externalRef: 'ali-demo-m4', paidAt: '2026-12-01T09:10:00Z',
});

// 0.4 迁移 M001 到 subj_new（生效 2026-12），分别开 2026-11（旧主体）与 2026-12（新主体）账单
call('POST', '/api/migrations', {
  fromSubjectId: 'subj_old', toSubjectId: 'subj_new', effectiveFrom: '2026-12',
  projects: [{ projectId: 'P-A' }], subscriptions: [{ subscriptionId: p.s1.subscriptionId }],
  idempotencyKey: 'mig-recon-demo', asOf: '2026-11-20T00:00:00Z',
});
const cOld = call('POST', '/api/projects/P-A/bill', {
  cycle: 'monthly', subscriptions: [{ subscriptionId: p.s1.subscriptionId, period: '2026-11' }],
  idempotencyKey: 'bill-demo-m1-2026-11', asOf: '2026-11-20T00:00:00Z',
}).body.charges[0];
const cNew = call('POST', '/api/projects/P-A/bill', {
  cycle: 'monthly', subscriptions: [{ subscriptionId: p.s1.subscriptionId, period: '2026-12' }],
  idempotencyKey: 'bill-demo-m1-2026-12', asOf: '2026-11-20T00:00:00Z',
}).body.charges[0];
assert.equal(cOld.payeeSubjectId, 'subj_old');
assert.equal(cNew.payeeSubjectId, 'subj_new');

// 0.5 跨主体补助合并结账：旧账单补助 8000（自付 12000→subj_old），新账单补助 5000（自付 15000→subj_new）
const reqOld = call('GET', `/api/charges/${cOld.chargeId}`).body.paymentRequestId;
const reqNew = call('GET', `/api/charges/${cNew.chargeId}`).body.paymentRequestId;
const settlement = call('POST', '/api/settlements', {
  settlementNo: 'SET-DEMO-RC', memberId: 'M001', paymentChannel: 'wechat', asOf: '2026-12-01T12:00:00Z',
  charges: [
    { requestId: reqOld, poolId: p.seededPoolIds.oldGeneral, subsidyAmount: 8000 },
    { requestId: reqNew, poolId: p.seededPoolIds.newGeneral, subsidyAmount: 5000 },
  ],
}).body.settlement;
assert.equal(settlement.selfPayTotal, 27000);
call('POST', `/api/settlements/${settlement.settlementId}/pay`, {
  channel: 'wechat', externalRef: 'wx-demo-set', amount: 27000, paidAt: '2026-12-01T12:05:00Z',
});
line('合并结账现金回执', { ref: 'wx-demo-set', amount: 27000, split: { subj_old: 12000, subj_new: 15000 } });

// 0.6 取消后迟到的整笔款（M004 两张新账单，合计 40000）→ 自动原路退回，不参与划款
const cM4a = call('POST', '/api/projects/P-A/bill', {
  cycle: 'monthly', subscriptions: [{ subscriptionId: p.s4.subscriptionId, period: '2026-11' }],
  idempotencyKey: 'bill-demo-m4-2026-11',
}).body.charges[0];
const cM4b = call('POST', '/api/projects/P-A/bill', {
  cycle: 'monthly', subscriptions: [{ subscriptionId: p.s4.subscriptionId, period: '2026-12' }],
  idempotencyKey: 'bill-demo-m4-2026-12',
}).body.charges[0];
const reqM4a = call('GET', `/api/charges/${cM4a.chargeId}`).body.paymentRequestId;
const reqM4b = call('GET', `/api/charges/${cM4b.chargeId}`).body.paymentRequestId;
const lateSt = call('POST', '/api/settlements', {
  settlementNo: 'SET-DEMO-LATE', memberId: 'M004', paymentChannel: 'wechat', asOf: '2026-12-01T12:15:00Z',
  charges: [{ requestId: reqM4a }, { requestId: reqM4b }],
}).body.settlement;
call('POST', `/api/settlements/${lateSt.settlementId}/cancel`, { asOf: '2026-12-01T12:20:00Z' });
const latePay = call('POST', `/api/settlements/${lateSt.settlementId}/pay`, {
  channel: 'wechat', externalRef: 'wx-demo-late', amount: 40000, paidAt: '2026-12-01T12:25:00Z',
}).body.settlement;
line('迟到扣款已自动退回', { lateRef: 'wx-demo-late', autoRefundSerial: latePay.lateCash.refund.externalRef });

// ---------------------------------------------------------------------------
// Act 1：模拟渠道批量提交对账明细
// ---------------------------------------------------------------------------
section('Act 1 渠道批量对账（版本化 + 幂等 + 三态匹配）');

const statementRows = mockChannelStatement();
line('模拟渠道对账单行数', statementRows.length);
console.log('  对账单（节选）:');
for (const r of statementRows) {
  console.log(`    ${r.channel.padEnd(7)} ${r.lineNo.padEnd(12)} v${r.version} ${r.direction.padEnd(7)} ${r.amount.toString().padStart(7)} ${r.externalRef}`);
}

const stmtBatch = call('POST', '/api/recon/batches', {
  batchNo: 'RECON-STMT-20261201', operator: 'mock-channel-bot', asOf: '2026-12-01T13:30:00Z',
  channel: undefined, // 每行自带 channel
  rows: statementRows.map(({ _receiptId, ...r }) => r),
});
assert.equal(stmtBatch.status, 201);
assert.equal(stmtBatch.body.reconBatch.rows.length, statementRows.length);
assert.ok(stmtBatch.body.reconBatch.rows.every((r) => r.matchStatus === 'MATCHED'),
  '由回执生成的对账单行应全部 MATCHED');
console.log('  ✓ 整批一次生效；全部行与现金回执 MATCHED');

// 同批次号重送 → 原批重放
const stmtReplay = call('POST', '/api/recon/batches', {
  batchNo: 'RECON-STMT-20261201', asOf: '2026-12-01T13:31:00Z',
  rows: statementRows.map(({ _receiptId, ...r }) => r),
});
assert.equal(stmtReplay.body.replayed, true);
assert.equal(stmtReplay.body.reconBatch.reconBatchId, stmtBatch.body.reconBatch.reconBatchId);
console.log('  ✓ 同批次号同内容重送 → replayed，返回同一批次');

// 1.1 明细先到：M002 年度款的对账行先提交（回执尚未产生）
call('POST', '/api/recon/batches', {
  batchNo: 'RECON-M2-EARLY', asOf: '2026-12-01T13:35:00Z',
  rows: [reconRowLite({ channel: 'wechat', lineNo: 'M2-YEAR', version: 1, direction: 'PAYMENT', externalRef: 'wx-demo-m2-year', amount: 200000 })],
});
let m2Line = reconLines({ externalRef: 'wx-demo-m2-year' }).items[0];
assert.equal(m2Line.matchStatus, 'NO_RECEIPT');
console.log('  ✓ 明细先到：M2-YEAR 初始状态 NO_RECEIPT（缺回执）');

// 1.2 渠道更正演示：把 M3 行 v1(15000) 改报为 v2(14999) → AMOUNT_MISMATCH 且旧入账冲回；v3 改对 → 重新入账
const m3Row = stmtBatch.body.reconBatch.rows.find((r) => r.externalRef === 'wx-demo-m3');
call('POST', '/api/recon/batches', { asOf: '2026-12-01T13:40:00Z', rows: [
  reconRowLite({ channel: 'wechat', lineNo: m3Row.lineNo, version: 2, direction: 'PAYMENT', externalRef: 'wx-demo-m3', amount: 14999 }),
] });
let m3Line = reconLines({ lineNo: m3Row.lineNo }).items[0];
assert.equal(m3Line.matchStatus, 'AMOUNT_MISMATCH');
console.log(`  ✓ 金额不符可区分：${m3Row.lineNo} v2 报 14999 vs 回执 15000 → AMOUNT_MISMATCH（旧入账已红字冲回）`);
call('POST', '/api/recon/batches', { asOf: '2026-12-01T13:42:00Z', rows: [
  reconRowLite({ channel: 'wechat', lineNo: m3Row.lineNo, version: 3, direction: 'PAYMENT', externalRef: 'wx-demo-m3', amount: 15000 }),
] });
m3Line = reconLines({ lineNo: m3Row.lineNo }).items[0];
assert.equal(m3Line.matchStatus, 'MATCHED');
assert.equal(account('subj_old').ledgerBalanceAmount >= 0, true);
console.log(`  ✓ 升版本改对：${m3Row.lineNo} v3 → MATCHED 并重新入账`);

// 1.3 版本规则拒绝路径
call('POST', '/api/recon/batches', { rows: [
  reconRowLite({ channel: 'wechat', lineNo: 'GHOST', version: 1, direction: 'PAYMENT', externalRef: 'wx-demo-ghost', amount: 999 }),
] });
expectApiError('同版本改内容', () => call('POST', '/api/recon/batches', { rows: [
  reconRowLite({ channel: 'wechat', lineNo: 'GHOST', version: 1, direction: 'PAYMENT', externalRef: 'wx-demo-ghost', amount: 1000 }),
] }), 'RECON_VERSION_CONTENT_CONFLICT');
call('POST', '/api/recon/batches', { rows: [
  reconRowLite({ channel: 'wechat', lineNo: 'STALE', version: 2, direction: 'PAYMENT', externalRef: 'wx-stale-v2', amount: 100 }),
] });
expectApiError('旧版本覆盖新版本', () => call('POST', '/api/recon/batches', { rows: [
  reconRowLite({ channel: 'wechat', lineNo: 'STALE', version: 1, direction: 'PAYMENT', externalRef: 'wx-stale-v1', amount: 100 }),
] }), 'RECON_VERSION_STALE');
expectApiError('同流水两条有效行', () => call('POST', '/api/recon/batches', { rows: [
  reconRowLite({ channel: 'wechat', lineNo: 'DUP-1', version: 1, direction: 'PAYMENT', externalRef: 'wx-demo-m3', amount: 15000 }),
] }), 'RECON_DUPLICATE_EXTERNAL_REF');

// 1.4 后到的回执：M002 年度款到账（既有支付入口）→ 匹配与额度立即更新
call('POST', `/api/charges/${p.seededChargeIds.M002}/pay`, {
  channel: 'wechat', externalRef: 'wx-demo-m2-year', paidAt: '2026-12-01T13:50:00Z',
});
m2Line = reconLines({ externalRef: 'wx-demo-m2-year' }).items[0];
assert.equal(m2Line.matchStatus, 'MATCHED');
assert.equal(m2Line.posted.shares[0].subjectId, 'subj_old');
console.log('  ✓ 回执后到：M2-YEAR 立即 MATCHED，200000 分归入 subj_old');

// 对账三态总览
const overview = reconLines().summary;
line('对账行状态汇总', overview);

// ---------------------------------------------------------------------------
// Act 2：主体结算账户
// ---------------------------------------------------------------------------
section('Act 2 主体账户：入账/扣减来源、在途、已划、可划款、待抵扣');

const oldAcc = account('subj_old');
const newAcc = account('subj_new');
line('subj_old 账户', {
  creditedAmount: oldAcc.creditedAmount,
  reversalAmount: oldAcc.reversalAmount,
  refundDebitedAmount: oldAcc.refundDebitedAmount,
  inTransitAmount: oldAcc.inTransitAmount,
  paidAmount: oldAcc.paidAmount,
  ledgerBalanceAmount: oldAcc.ledgerBalanceAmount,
  availableAmount: oldAcc.availableAmount,
  pendingDeductionAmount: oldAcc.pendingDeductionAmount,
});
line('subj_new 账户', {
  creditedAmount: newAcc.creditedAmount,
  refundDebitedAmount: newAcc.refundDebitedAmount,
  inTransitAmount: newAcc.inTransitAmount,
  paidAmount: newAcc.paidAmount,
  ledgerBalanceAmount: newAcc.ledgerBalanceAmount,
  availableAmount: newAcc.availableAmount,
  pendingDeductionAmount: newAcc.pendingDeductionAmount,
});
// 手工核对 subj_old：M1 收 20000 退 20000 净额 0；M3 净 15000；alipay M4 20000；
// 合并结账旧账单自付 12000；M002 年度 200000 → 合计 247000
assert.equal(oldAcc.ledgerBalanceAmount, 247000);
assert.equal(newAcc.ledgerBalanceAmount, 15000);
assert.equal(oldAcc.pendingDeductionAmount, 0);
assert.equal(newAcc.pendingDeductionAmount, 0);
console.log('  ✓ 归属核对无误：普通收款归原主体；合并结账按自付额拆分；迟到款与补助均未计入');

console.log('  subj_old 账户条目来源（前 12 条）:');
for (const e of oldAcc.entries.slice(0, 12)) {
  console.log(`    ${e.entryId} ${e.kind.padEnd(18)} ${String(e.signedAmount).padStart(8)} 来源=${e.source.type}${e.source.externalRef ? ` ref=${e.source.externalRef}` : ''}`);
}

// ---------------------------------------------------------------------------
// Act 3：模拟批次划款
// ---------------------------------------------------------------------------
section('Act 3 财务提交划款批次（整批校验 / 幂等 / 防重复占用）');

// 3.1 任一主体不足 → 整批拒绝、零占用（旧主体 100000 可扣，新主体 99999 不可扣）
const badBatchErr = expectApiError('余额不足整批拒绝', () => call('POST', '/api/payout-batches', {
  batchNo: 'PAY-DEMO-BAD', asOf: '2026-12-01T14:00:00Z',
  lines: [
    { lineNo: 'X-OLD', subjectId: 'subj_old', amount: 100000 },
    { lineNo: 'X-NEW', subjectId: 'subj_new', amount: 99999 },
  ],
}), 'PAYOUT_INSUFFICIENT_AVAILABLE');
assert.equal(badBatchErr.details.shortages[0].subjectId, 'subj_new');
assert.equal(call('GET', '/api/payout-batches').body.items.length, 0);
assert.equal(account('subj_old').inTransitAmount, 0);

// 3.2 正式批次：旧主体划 200000（留 47000），新主体划 15000（全额）
const payoutBody = {
  batchNo: 'PAY-DEMO-001', operator: 'finance-wang', asOf: '2026-12-01T14:05:00Z',
  lines: [
    { lineNo: 'P-OLD', subjectId: 'subj_old', amount: 200000 },
    { lineNo: 'P-NEW', subjectId: 'subj_new', amount: 15000 },
  ],
};
const payout = call('POST', '/api/payout-batches', payoutBody);
assert.equal(payout.status, 201);
const batchId1 = payout.body.payoutBatch.payoutBatchId;
assert.equal(payout.body.payoutBatch.status, 'ISSUED');
assert.equal(account('subj_old').inTransitAmount, 200000);
assert.equal(account('subj_old').availableAmount, 47000);
assert.equal(account('subj_new').inTransitAmount, 15000);
assert.equal(account('subj_new').availableAmount, 0);
console.log('  ✓ 批次发出并逐行占用：subj_old 在途 200000/可划 47000；subj_new 在途 15000/可划 0');

// 3.3 重复提交同批次 → 原批；换内容 → 冲突；第二个批次不能重复占用
const replayPayout = call('POST', '/api/payout-batches', payoutBody);
assert.equal(replayPayout.body.replayed, true);
assert.equal(replayPayout.body.payoutBatch.payoutBatchId, batchId1);
console.log('  ✓ 同批次号重送 → replayed，未新增占用');
expectApiError('同批次号换内容', () => call('POST', '/api/payout-batches', {
  batchNo: 'PAY-DEMO-001', lines: [{ lineNo: 'P-OLD', subjectId: 'subj_old', amount: 1 }],
}), 'PAYOUT_BATCH_NO_CONFLICT');
expectApiError('两批次重复占用', () => call('POST', '/api/payout-batches', {
  batchNo: 'PAY-DEMO-002-TRY', lines: [{ lineNo: 'P2', subjectId: 'subj_old', amount: 47001 }],
}), 'PAYOUT_INSUFFICIENT_AVAILABLE');

// ---------------------------------------------------------------------------
// Act 4：渠道按行乱序回报结果
// ---------------------------------------------------------------------------
section('Act 4 渠道按明细行乱序回报最终结果');

const rNew = call('POST', `/api/payout-batches/${batchId1}/results`, {
  asOf: '2026-12-01T14:10:00Z',
  results: [{ lineNo: 'P-NEW', result: 'SUCCESS', channelSerial: 'BANK-NEW-20261201-01' }],
});
assert.equal(rNew.body.payoutBatch.status, 'ISSUED'); // 旧行未回报
assert.equal(account('subj_new').paidAmount, 15000);
console.log('  ✓ P-NEW（subj_new 15000）先回报 SUCCESS → 计入实付；批次仍 ISSUED');

const rOldFail = call('POST', `/api/payout-batches/${batchId1}/results`, {
  asOf: '2026-12-01T14:20:00Z',
  results: [{ subjectId: 'subj_old', result: 'FAILED', reason: '收款账户名与主体不一致' }],
});
assert.equal(rOldFail.body.payoutBatch.status, 'COMPLETED');
const oldAccAfterFail = account('subj_old');
assert.equal(oldAccAfterFail.failedAmount, 200000);
assert.equal(oldAccAfterFail.ledgerBalanceAmount, 247000); // 解除占用，按当时余额恢复
assert.equal(oldAccAfterFail.availableAmount, 247000);
console.log('  ✓ P-OLD（subj_old 200000）后回报 FAILED → 解除占用，可划款额恢复为 247000');

// 同结果重报幂等；异结果冲突
const replayResult = call('POST', `/api/payout-batches/${batchId1}/results`, {
  results: [{ lineNo: 'P-OLD', result: 'FAILED' }],
});
assert.equal(replayResult.body.replayedResults.length, 1);
assert.equal(account('subj_old').entries.filter((e) => e.kind === 'PAYOUT_RELEASE').length, 1);
expectApiError('已终态行改报成功', () => call('POST', `/api/payout-batches/${batchId1}/results`, {
  results: [{ lineNo: 'P-OLD', result: 'SUCCESS' }],
}), 'PAYOUT_RESULT_CONFLICT');
console.log('  ✓ 同结果重报幂等（不二次解除）；异结果 409 冲突');

// ---------------------------------------------------------------------------
// Act 5：已划款后对账作废 → 冲回入账、余额转负；负余额仍接收结果；后续入账冲抵
// ---------------------------------------------------------------------------
section('Act 5 更正/作废不撤销已发划款；负余额不拒收结果；后续入账冲抵');

// 第二个批次：旧主体划 120000，先发出，结果暂不回报
const payout2 = call('POST', '/api/payout-batches', {
  batchNo: 'PAY-DEMO-002', operator: 'finance-wang', asOf: '2026-12-01T14:30:00Z',
  lines: [{ lineNo: 'P2-OLD', subjectId: 'subj_old', amount: 120000 }],
});
const batchId2 = payout2.body.payoutBatch.payoutBatchId;
assert.equal(account('subj_old').inTransitAmount, 120000);

// 渠道对 M002 年度收款行提交高版本作废（渠道发现该笔对账明细有误）→ 红字冲回 200000
call('POST', '/api/recon/batches', {
  batchNo: 'RECON-M2-VOID', asOf: '2026-12-01T14:35:00Z',
  rows: [reconRowLite({ channel: 'wechat', lineNo: 'M2-YEAR', version: 2, action: 'VOID', direction: 'PAYMENT', externalRef: 'wx-demo-m2-year', amount: 200000 })],
});
let oldAccNeg = account('subj_old');
line('作废冲回后 subj_old', {
  reversalAmount: oldAccNeg.reversalAmount,
  paidAmount: oldAccNeg.paidAmount,
  inTransitAmount: oldAccNeg.inTransitAmount,
  ledgerBalanceAmount: oldAccNeg.ledgerBalanceAmount,
  pendingDeductionAmount: oldAccNeg.pendingDeductionAmount,
});
assert.equal(oldAccNeg.ledgerBalanceAmount, -73000); // 247000 - 120000(占用) - 200000(冲回)
assert.equal(oldAccNeg.pendingDeductionAmount, 73000);

// 此时渠道回报 P2-OLD SUCCESS：余额转负也不得拒收
const r2 = call('POST', `/api/payout-batches/${batchId2}/results`, {
  asOf: '2026-12-01T14:40:00Z',
  results: [{ lineNo: 'P2-OLD', result: 'SUCCESS', channelSerial: 'BANK-OLD-20261201-02' }],
});
assert.equal(r2.status, 200);
assert.equal(r2.body.payoutBatch.status, 'COMPLETED');
const oldAccPaid = account('subj_old');
assert.equal(oldAccPaid.paidAmount, 120000); // 已发出的划款不被撤销
assert.equal(oldAccPaid.pendingDeductionAmount, 73000);
console.log('  ✓ 余额 -73000 时 P2-OLD SUCCESS 仍被接受；120000 计入实付，73000 留作待抵扣');

// 后续实收入账：5 笔新收款（回执先到），一次性对账后冲抵
const offsetPlan = [
  { sub: p.s1.subscriptionId, period: '2026-10', ref: 'wx-demo-offset-1' }, // 20000 旧主体（早于迁移生效月）
  { sub: p.s3.subscriptionId, period: '2026-11', ref: 'wx-demo-offset-2' }, // 15000 P-B
  { sub: p.s3.subscriptionId, period: '2026-12', ref: 'wx-demo-offset-3' }, // 15000 P-B
  { sub: p.s4.subscriptionId, period: '2027-01', ref: 'wx-demo-offset-4' }, // 20000 P-A
  { sub: p.s4.subscriptionId, period: '2027-02', ref: 'wx-demo-offset-5' }, // 20000 P-A
];
const offsetRows = [];
for (const [i, item] of offsetPlan.entries()) {
  const charge = call('POST', '/api/projects/P-A/bill'.replace('P-A', item.sub === p.s3.subscriptionId ? 'P-B' : 'P-A'), {
    cycle: 'monthly', subscriptions: [{ subscriptionId: item.sub, period: item.period }],
    idempotencyKey: `bill-demo-offset-${i + 1}`, asOf: '2026-12-02T00:00:00Z',
  }).body.charges[0];
  call('POST', `/api/charges/${charge.chargeId}/pay`, {
    channel: 'wechat', externalRef: item.ref, paidAt: `2026-12-02T${String(9 + i).padStart(2, '0')}:00:00Z`,
  });
  offsetRows.push(reconRowLite({ channel: 'wechat', lineNo: `OFF-${String(i + 1).padStart(2, '0')}`, version: 1, direction: 'PAYMENT', externalRef: item.ref, amount: charge.amount }));
}
call('POST', '/api/recon/batches', { batchNo: 'RECON-OFFSET', asOf: '2026-12-02T10:00:00Z', rows: offsetRows });
const oldFinal = account('subj_old');
const newFinal = account('subj_new');
line('冲抵后 subj_old', {
  creditedAmount: oldFinal.creditedAmount,
  reversalAmount: oldFinal.reversalAmount,
  refundDebitedAmount: oldFinal.refundDebitedAmount,
  paidAmount: oldFinal.paidAmount,
  failedAmount: oldFinal.failedAmount,
  inTransitAmount: oldFinal.inTransitAmount,
  ledgerBalanceAmount: oldFinal.ledgerBalanceAmount,
  availableAmount: oldFinal.availableAmount,
  pendingDeductionAmount: oldFinal.pendingDeductionAmount,
});
line('最终 subj_new', {
  paidAmount: newFinal.paidAmount, ledgerBalanceAmount: newFinal.ledgerBalanceAmount, availableAmount: newFinal.availableAmount,
});
// -73000 + 90000 = 17000；待抵扣清零
assert.equal(oldFinal.pendingDeductionAmount, 0);
assert.equal(oldFinal.ledgerBalanceAmount, 17000);
assert.equal(oldFinal.availableAmount, 17000);
assert.equal(oldFinal.inTransitAmount, 0);
assert.equal(newFinal.paidAmount, 15000);
assert.equal(newFinal.ledgerBalanceAmount, 0);
console.log('  ✓ 后续 90000 实收入账冲抵 73000 待抵扣，subj_old 恢复可划款 17000');

// ---------------------------------------------------------------------------
// Act 6：查询入口总览
// ---------------------------------------------------------------------------
section('Act 6 财务查询入口');

const batches = call('GET', '/api/payout-batches').body.items;
line('划款批次', batches.map((b) => ({ batchNo: b.batchNo, status: b.status, totalAmount: b.totalAmount, summary: b.summary })));
assert.equal(batches.length, 2);
assert.ok(batches.every((b) => b.status === 'COMPLETED'));

const batchDetail = call('GET', `/api/payout-batches/${batchId1}`).body;
line('批次 PAY-DEMO-001 明细结果', batchDetail.lines.map((l) => ({ lineNo: l.lineNo, subjectId: l.subjectId, amount: l.amount, status: l.status, channelSerial: l.channelSerial, reason: l.reason })));

const accounts = call('GET', '/api/settlement-accounts').body.items.map((a) => ({
  subjectId: a.subjectId,
  ledgerBalance: a.ledgerBalanceAmount,
  available: a.availableAmount,
  inTransit: a.inTransitAmount,
  paid: a.paidAmount,
  pendingDeduction: a.pendingDeductionAmount,
  entryCount: a.entries.length,
}));
line('全部主体账户', accounts);

const matchSummary = reconLines().summary;
line('全部对账行匹配汇总', matchSummary);

const events = call('GET', '/api/events').body.items.filter((e) => e.action.startsWith('recon.') || e.action.startsWith('payout.'));
line('对账/划款事件数', events.length);
assert.ok(events.some((e) => e.action === 'recon.creditPosted'));
assert.ok(events.some((e) => e.action === 'recon.creditReversed'));
assert.ok(events.some((e) => e.action === 'payout.batchIssued'));
assert.ok(events.some((e) => e.action === 'payout.lineResult'));

console.log('\n✅ 渠道对账与模拟批次划款演示全部断言通过（可复跑：npm run recon-demo）');

// 演示用行构造（避免与测试 helper 同名混淆）
function reconRowLite(r) {
  return { version: 1, action: 'UPSERT', ...r };
}
