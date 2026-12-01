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
console.log('\n完成。');
