'use strict';

/**
 * 端到端演示脚本：固定时钟，按需求逐条跑通。
 * 运行：node scripts/demo.js
 */

const { Platform } = require('../server/app.js');

let now = new Date('2026-09-15T00:00:00.000Z');
const p = new Platform({ clock: () => now });

const call = (method, path, body) => {
  const out = p.handle(method, path, body ?? null);
  return out;
};
const show = (title, out) => {
  console.log(`\n── ${title} [${out.status}]`);
  console.log(JSON.stringify(out.body, null, 2));
};

console.log('=== 公益服务平台演示 ===');
console.log('主体:', [...p.subjects.values()].map((s) => `${s.subjectId}(${s.name})`).join(' / '));
console.log('成员订阅:');
for (const s of p.subscriptions.values()) {
  console.log(`  ${s.subscriptionId}  ${s.memberSnapshot.name}  ${s.projectId}  ${s.cycle}  起 ${s.startMonth}`);
}

// 1. 迁移前接受一笔尚未开账的续期
now = new Date('2026-09-20T00:00:00.000Z');
show('1) 迁移前接受续期（M001，2026-10 期）', call('POST', `/api/subscriptions/${p.s1.subscriptionId}/renewal/accept`, {
  acceptId: 'REN-DEMO-PRE', asOf: '2026-09-20T00:00:00Z',
}));

// 2. 创建迁移
now = new Date('2026-09-25T00:00:00.000Z');
const mig = call('POST', '/api/migrations', {
  fromSubjectId: 'subj_old',
  toSubjectId: 'subj_new',
  effectiveFrom: '2026-10',
  projects: [{ projectId: 'P-A' }],
  subscriptions: [{ subscriptionId: p.s1.subscriptionId }, { subscriptionId: p.s2.subscriptionId }],
  idempotencyKey: 'mig-demo-1',
  requestedBy: 'admin',
  asOf: '2026-09-25T00:00:00Z',
});
show('2) 创建迁移（只继受 P-A 的 M001/M002）', mig);
const migrationId = mig.body.migrationId;

// 3. 新主体独立涨价
now = new Date('2026-09-28T00:00:00.000Z');
show('3) 新主体为 P-A 设定月度 250 元', call('PATCH', '/api/projects/P-A/pricing', {
  subjectId: 'subj_new', monthlyAmount: 25000,
}));

// 4. 未开账的旧续期承诺，仍按原金额、原主体开账
now = new Date('2026-10-01T00:00:00.000Z');
show('4) 旧续期承诺开账（应为 subj_old / 20000 分）', call('POST', '/api/acceptances/REN-DEMO-PRE/bill', {}));

// 5. 迁移前已开出的付款请求，迁移后到账仍归原主体
show('5) M002 迁移前年度账款到账（应为 subj_old）', call('POST', `/api/charges/${p.seededChargeIds.M002}/pay`, {
  channel: 'wechat', externalRef: 'wx-demo-001', paidAt: '2026-10-05T00:00:00Z',
}));

// 6. 迁移后新开账款归新主体
show('6) P-A 2026-11 出账（M001 应为 subj_new/25000，M004 仍为 subj_old/20000）', call('POST', '/api/projects/P-A/bill', {
  cycle: 'monthly',
  subscriptions: [
    { subscriptionId: p.s1.subscriptionId, period: '2026-11' },
    { subscriptionId: p.s4.subscriptionId, period: '2026-11' },
  ],
  idempotencyKey: 'bill-2026-11',
}));

// 7. 退款走原渠道
show('7) M002 年度账款退款（原渠道 wechat，记 subj_old）', call('POST', `/api/charges/${p.seededChargeIds.M002}/refund`, {
  amount: 200000,
}));

// 8. 迁移后接受续期 → 冻结在新主体
now = new Date('2026-10-08T00:00:00.000Z');
show('8) 迁移后接受续期（M001，冻结 subj_new）', call('POST', `/api/subscriptions/${p.s1.subscriptionId}/renewal/accept`, {
  acceptId: 'REN-DEMO-POST', asOf: '2026-10-08T00:00:00Z',
}));

// 9. 撤回迁移
now = new Date('2026-10-10T00:00:00.000Z');
const rev = call('POST', `/api/migrations/${migrationId}/revoke`, {
  reason: '管理员撤回', asOf: '2026-10-10T00:00:00Z',
});
console.log('\n── 9) 撤回迁移');
console.log('状态:', rev.body.status);
console.log('交回未来收费权:', JSON.stringify(rev.body.revocation.returnedFutureBillingRights, null, 2));
console.log('保留在新主体的已接受续期:', JSON.stringify(rev.body.revocation.retainedAcceptances, null, 2));

// 10. 撤回后重新出账回归原主体
show('10) 撤回后 P-A 2027-01 出账（应回归 subj_old）', call('POST', '/api/projects/P-A/bill', {
  cycle: 'monthly',
  subscriptions: [{ subscriptionId: p.s1.subscriptionId, period: '2027-01' }],
  idempotencyKey: 'bill-2027-01',
}));

// 11. 账目对账
const ledgerOld = call('GET', '/api/ledger?subjectId=subj_old');
const ledgerNew = call('GET', '/api/ledger?subjectId=subj_new');
console.log('\n── 11) 对账');
console.log('原主体合计:', ledgerOld.body.totals);
console.log('新主体合计:', ledgerNew.body.totals);

// ---------------------------------------------------------------------------
// 补助合并结账演示
// ---------------------------------------------------------------------------

console.log('\n\n=== 补助合并结账演示 ===');

now = new Date('2026-10-12T00:00:00.000Z');

// 11.5 撤回后重新迁移 M001，使 2027 年起的账单回到新主体，
//      从而演示“一条合并结账跨两名结算主体”。
show('11.5) 重新迁移 M001（生效月 2026-12）', call('POST', '/api/migrations', {
  fromSubjectId: 'subj_old',
  toSubjectId: 'subj_new',
  effectiveFrom: '2026-12',
  projects: [{ projectId: 'P-A' }],
  subscriptions: [{ subscriptionId: p.s1.subscriptionId }],
  idempotencyKey: 'mig-demo-2',
  requestedBy: 'admin',
  asOf: '2026-10-12T00:00:00Z',
}));

// 12. 以回流余额补充 M001 的两张付款请求
const m001New11 = call('POST', '/api/projects/P-A/bill', {
  cycle: 'monthly',
  subscriptions: [{ subscriptionId: p.s1.subscriptionId, period: '2027-02' }],
  idempotencyKey: 'bill-2027-02',
  asOf: '2026-10-12T00:00:00Z',
});
const m001DecCharge = m001New11.body.charges[0].chargeId;
const m001DecReq = call('GET', `/api/charges/${m001DecCharge}`).body.paymentRequestId;

const seededM001 = p.seededChargeIds.M001;
const mergedReqOld = call('GET', `/api/charges/${seededM001}`).body.paymentRequestId;

// 13. 运营方新建一个专用补助池（仅限 P-A）
show('12) 新建 P-A 专项补助池', call('POST', '/api/billing-subjects/subj_new/subsidy-pools', {
  name: '新主体·P-A 结账专用', availableAmount: 30000, coveredProjectIds: ['P-A'],
  asOf: '2026-10-12T00:00:00Z',
}));
const newPoolId = [...p.subsidyPools.keys()].find((id) => p.subsidyPools.get(id).name === '新主体·P-A 结账专用');

// 14. 合并结账：两张账单分别来自 subj_old 与 subj_new
const settlementBody = {
  settlementNo: 'SET-DEMO-001',
  memberId: 'M001',
  paymentChannel: 'wechat',
  asOf: '2026-10-12T00:00:00Z',
  charges: [
    { requestId: mergedReqOld, poolId: p.seededPoolIds.oldGeneral, subsidyAmount: 8000 },
    { requestId: m001DecReq, poolId: newPoolId, subsidyAmount: 12000 },
  ],
};
const settlement = call('POST', '/api/settlements', settlementBody);
show('13) 创建合并结账单（All OPEN，跨两名结算主体）', settlement);
const settlementId = settlement.body.settlement.settlementId;

// 15. 等待付款期间单笔支付被拒绝
console.log('\n── 14) 等待付款期间单笔支付应被拒绝');
try {
  call('POST', `/api/charges/${seededM001}/pay`, { channel: 'wechat', externalRef: 'wx-too-early' });
  console.log('!! 未拒绝（不符合预期）');
} catch (err) {
  console.log(`✓ 拒绝: ${err.code} - ${err.message}`);
}

// 16. 到账
show('15) 模拟渠道到账（实付总额 = 自付合计）', call('POST', `/api/settlements/${settlementId}/pay`, {
  channel: 'wechat',
  externalRef: 'wx-set-demo-1',
  amount: settlement.body.settlement.selfPayTotal,
  paidAt: '2026-10-12T00:05:00Z',
}));

// 17. 账单详情：同一笔现金回执 + 各账单补助/自付明细
const detail = call('GET', `/api/settlements/${settlementId}`).body;
console.log('\n── 16) 结账详情');
console.log('现金回执:', detail.cashReceipt.receiptId, '金额', detail.cashReceipt.amount, '渠道', detail.cashReceipt.channel);
for (const b of detail.bills) {
  console.log(`  ${b.billId} charge=${b.chargeId} 主体=${b.subjectId} 补助=${b.subsidyAmount} 自付=${b.selfPayAmount} 回执=${b.cashReceiptId}`);
}

// 18. 财务按账单退款（只影响该账单）
const refunded = call('POST', `/api/charges/${seededM001}/refund`, {
  channel: 'wechat',
  originalExternalRef: 'wx-set-demo-1',
});
console.log('\n── 17) 按账单退款');
console.log('补助回池:', refunded.body.refund.subsidyRefundAmount, '自付原路退:', refunded.body.refund.cashRefundAmount, 'billId:', refunded.body.refund.billId);

// 19. 余额与状态查询
console.log('\n── 18) 补助池余额');
for (const pool of call('GET', '/api/subsidy-pools').body.items) {
  console.log(`  ${pool.poolId} ${pool.name} 可用=${pool.availableAmount} 占用=${pool.lockedAmount} 可分配=${pool.allocatableAmount}`);
}
console.log('\n── 19) 结账状态');
console.log(JSON.stringify(call('GET', `/api/settlements/${settlementId}/status`).body, null, 2));

console.log('\n完成。');

