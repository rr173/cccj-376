'use strict';

/**
 * 排课 / 报名 / 停课补排 / 签到 / 退款联动 —— 固定时钟端到端演示。
 * 运行：node scripts/scheduling-demo.js
 *
 * 所有时间通过请求体 asOf / paidAt 与平台模拟时钟给出，可任意复跑；
 * 脚本内关键断言失败会以非零码退出（可被 tests/scheduling.test.js 复跑）。
 */

const assert = require('node:assert/strict');
const { Platform } = require('../server/app.js');

let clock = new Date('2026-09-15T00:00:00.000Z');
const p = new Platform({ clock: () => clock });
const setClock = (iso) => { clock = new Date(iso); };

const call = (method, urlPath, body) => p.handle(method, urlPath, body ?? null);
const show = (title, out) => {
  console.log(`\n── ${title} [${out.status}]`);
  console.log(JSON.stringify(out.body, null, 2));
};
const expectApiError = (label, fn, code) => {
  try {
    fn();
  } catch (err) {
    assert.equal(err.code, code, `${label}: 期望 ${code}，实际 ${err.code}`);
    console.log(`  ✓ ${label} → ${err.status} ${err.code}`);
    return err;
  }
  throw new assert.AssertionError({ message: `${label}: 期望报错 ${code}，但成功了` });
};
const pay = (chargeId, ref, paidAt) => call('POST', `/api/charges/${chargeId}/pay`, {
  channel: 'wechat', externalRef: ref, paidAt,
});

console.log('=== 排课与补课端到端演示 ===');
console.log('固定时钟起点:', clock.toISOString(), '（金额单位：分；时间均为 UTC）');

// ---------------------------------------------------------------------------
// 0. 准备凭据：普通付款 + 后续月度账款
// ---------------------------------------------------------------------------
setClock('2026-09-16T00:00:00Z');
pay(p.seededChargeIds.M001, 'wx-sd-m1-sep', '2026-09-16T00:00:00Z');
pay(p.seededChargeIds.M002, 'wx-sd-m2-year', '2026-09-16T00:00:00Z'); // 年账 2026-09~2027-09
pay(p.seededChargeIds.M004, 'wx-sd-m4-oct', '2026-10-02T00:00:00Z');
const m1Oct = call('POST', '/api/projects/P-A/bill', {
  cycle: 'monthly',
  subscriptions: [{ subscriptionId: p.s1.subscriptionId, period: '2026-10' }],
  idempotencyKey: 'sd-bill-m1-oct',
  asOf: '2026-09-15T00:00:00Z',
}).body.charges[0].chargeId;
pay(m1Oct, 'wx-sd-m1-oct', '2026-10-02T00:00:00Z');

// M003 的 P-B 账款用于退款撤销演示
pay(p.seededChargeIds.M003, 'wx-sd-m3-pb', '2026-10-02T00:00:00Z');

// ---------------------------------------------------------------------------
// 1. 运营排课：三个原场次 + 三个补课目标场 + 一个签到场 + 一个退款演示场
// ---------------------------------------------------------------------------
const ses = (body) => call('POST', '/api/sessions', body).body.session;
const O_SEP = ses({
  projectId: 'P-A', title: '9 月常规课（后停开）', startAt: '2026-09-25T10:00:00Z',
  capacity: 5, asOf: '2026-09-15T00:00:00Z',
});
const O_OCT = ses({
  projectId: 'P-A', title: '10 月常规课（后停开）', startAt: '2026-10-20T10:00:00Z',
  capacity: 3, asOf: '2026-10-03T00:00:00Z',
});
const S_CHECKIN = ses({
  projectId: 'P-A', title: '11 月签到课', startAt: '2026-11-15T10:00:00Z',
  capacity: 2, asOf: '2026-10-20T00:00:00Z',
});
const S_REFUND = ses({
  projectId: 'P-B', title: 'P-B 10 月托管课（退款联动）', startAt: '2026-10-22T10:00:00Z',
  capacity: 5, asOf: '2026-10-01T00:00:00Z',
});
const M1 = ses({
  projectId: 'P-A', title: '11 月补课场 A（容量 2）', startAt: '2026-11-10T10:00:00Z',
  capacity: 2, asOf: '2026-10-12T00:00:00Z',
});
const M2 = ses({
  projectId: 'P-A', title: '11 月补课场 B（容量 1）', startAt: '2026-11-11T10:00:00Z',
  capacity: 1, asOf: '2026-10-12T00:00:00Z',
});
const M3 = ses({
  projectId: 'P-A', title: '11 月补课场 C', startAt: '2026-11-12T10:00:00Z',
  capacity: 1, asOf: '2026-10-20T00:00:00Z',
});
console.log('\n已开设场次:');
for (const s of [O_SEP, O_OCT, S_CHECKIN, S_REFUND, M1, M2, M3]) {
  console.log(`  ${s.sessionId}  ${s.projectId}  ${s.startAt}  容量=${s.capacity}  ${s.title}`);
}

// ---------------------------------------------------------------------------
// 2. 会员报名（开课前、凭已结清账款、占用对应 UTC 月资格）
// ---------------------------------------------------------------------------
const enr = (sid, body) => call('POST', `/api/sessions/${sid}/enrollments`, body).body.enrollment;
const e0 = enr(O_SEP.sessionId, { memberId: 'M001', chargeId: p.seededChargeIds.M001, asOf: '2026-09-17T00:00:00Z' });
const eA = enr(O_OCT.sessionId, { memberId: 'M001', chargeId: m1Oct, asOf: '2026-10-05T00:00:00Z' });
const eB = enr(O_OCT.sessionId, { memberId: 'M002', chargeId: p.seededChargeIds.M002, asOf: '2026-10-05T00:00:00Z' });
const eC = enr(O_OCT.sessionId, { memberId: 'M004', chargeId: p.seededChargeIds.M004, asOf: '2026-10-05T00:00:00Z' });
console.log('\n报名结果（报名即占用对应 UTC 月资格）:');
console.log(`  e0=${e0.enrollmentId} M001 → ${O_SEP.sessionId}（资格月 ${e0.entitlementMonth}，账款 ${e0.credentialChargeId}）`);
console.log(`  eA=${eA.enrollmentId} M001 → ${O_OCT.sessionId}（资格月 ${eA.entitlementMonth}）`);
console.log(`  eB=${eB.enrollmentId} M002 → ${O_OCT.sessionId}（年账，资格月 ${eB.entitlementMonth}）`);
console.log(`  eC=${eC.enrollmentId} M004 → ${O_OCT.sessionId}（资格月 ${eC.entitlementMonth}）`);

// M004 参加 11 月签到场：需要一张覆盖 2026-11 的已结清账款（月资格按 UTC 月独立）
const m4Nov = call('POST', '/api/projects/P-A/bill', {
  cycle: 'monthly',
  subscriptions: [{ subscriptionId: p.s4.subscriptionId, period: '2026-11' }],
  idempotencyKey: 'sd-bill-m4-nov',
  asOf: '2026-10-20T00:00:00Z',
}).body.charges[0].chargeId;
pay(m4Nov, 'wx-sd-m4-nov', '2026-10-20T00:00:00Z');
const eCheck2 = enr(S_CHECKIN.sessionId, { memberId: 'M004', chargeId: m4Nov, asOf: '2026-11-01T00:00:00Z' });
console.log(`  eCheck=${eCheck2.enrollmentId} M004 → ${S_CHECKIN.sessionId}（11 月资格，用于签到/退款拦截演示）`);

const eRefund = enr(S_REFUND.sessionId, { memberId: 'M003', chargeId: p.seededChargeIds.M003, asOf: '2026-10-18T00:00:00Z' });
console.log(`  eRefund=${eRefund.enrollmentId} M003 → ${S_REFUND.sessionId}（P-B，用于退款撤销演示）`);

// 同场重复报名被拒
expectApiError('同会员同场重复报名', () => enr(O_OCT.sessionId, {
  memberId: 'M002', chargeId: p.seededChargeIds.M002, asOf: '2026-10-06T00:00:00Z',
}), 'ALREADY_ENROLLED_IN_SESSION');

// ---------------------------------------------------------------------------
// 3. 开课时刻前签到被拒；到点签到成功且重复幂等；有签到的账款拒绝退款
// ---------------------------------------------------------------------------
expectApiError('开课前签到', () => call('POST', `/api/enrollments/${eCheck2.enrollmentId}/check-in`, {
  asOf: '2026-11-15T09:59:59Z',
}), 'SESSION_NOT_STARTED');
const ci1 = call('POST', `/api/enrollments/${eCheck2.enrollmentId}/check-in`, {
  asOf: '2026-11-15T10:00:00Z', operator: 'ops-zhang',
});
assert.equal(ci1.body.enrollment.status, 'CHECKED_IN');
const ci2 = call('POST', `/api/enrollments/${eCheck2.enrollmentId}/check-in`, { asOf: '2026-11-16T10:00:00Z' });
assert.equal(ci2.body.replayed, true);
assert.equal(ci2.body.enrollment.checkedInAt, '2026-11-15T10:00:00.000Z');
console.log('\n签到: eCheck 于 2026-11-15T10:00Z 签到成功；重复确认幂等，签到时间不变。');

expectApiError('有签到的账款退款', () => call('POST', `/api/charges/${m4Nov}/refund`, {
  amount: 20000, channel: 'wechat', originalExternalRef: 'wx-sd-m4-nov',
}), 'REFUND_BLOCKED_BY_CHECKIN');

// ---------------------------------------------------------------------------
// 4. 停开两场原课：e0（9 月资格）与 eA/eB/eC（10 月资格）全部转待补
// ---------------------------------------------------------------------------
const cancelSep = call('POST', `/api/sessions/${O_SEP.sessionId}/cancel`, { asOf: '2026-09-20T00:00:00Z', reason: '讲师临时取消' });
const cancelOct = call('POST', `/api/sessions/${O_OCT.sessionId}/cancel`, { asOf: '2026-10-10T00:00:00Z', reason: '场地问题停开' });
assert.deepEqual(cancelSep.body.convertedEnrollmentIds, [e0.enrollmentId]);
assert.deepEqual(cancelOct.body.convertedEnrollmentIds.sort(), [eA.enrollmentId, eB.enrollmentId, eC.enrollmentId].sort());
console.log('\n停开:');
console.log(`  ${O_SEP.sessionId} 停开 → 待补 ${cancelSep.body.convertedEnrollmentIds.join(', ')}`);
console.log(`  ${O_OCT.sessionId} 停开 → 待补 ${cancelOct.body.convertedEnrollmentIds.join(', ')}`);
console.log('  原场次余位已释放:',
  `O_SEP remaining=${call('GET', `/api/sessions/${O_SEP.sessionId}`).body.remainingSeats}`,
  `O_OCT remaining=${call('GET', `/api/sessions/${O_OCT.sessionId}`).body.remainingSeats}`);

// ---------------------------------------------------------------------------
// 5. 批次补排：打乱提交顺序，展示最大安排数 + 原报名先后 + 偏好序
//    优先级顺序按原报名先后：e0(M001,order1) < eA(M001,order2) <
//    eB(M002,order3) < eC(M004,order4)。
//    场次容量：M1=2，M2=1；eC 只接受 M2；e0/eA 同属 M001，同场唯一。
//    字典序最优（最大安排数=3）：
//      e0 → M1 rank0（最早者拿首选）
//      eA → M2 rank1（M1 与 e0 同会员，唯一约束使其不可再入 M1）
//      eB → M1 rank0（M1 容量 2，e0 之外还有 1 席，且 M1 正是其首选）
//      eC → 未分到（唯一接受的 M2 已由 eA 占用），继续待补
// ---------------------------------------------------------------------------
const batch1 = call('POST', '/api/makeups/rebook', {
  asOf: '2026-10-21T00:00:00Z',
  operator: 'ops-li',
  items: [
    { enrollmentId: eC.enrollmentId, preferences: [M2.sessionId] },
    { enrollmentId: eB.enrollmentId, preferences: [M1.sessionId, M2.sessionId] },
    { enrollmentId: eA.enrollmentId, preferences: [M1.sessionId, M2.sessionId] },
    { enrollmentId: e0.enrollmentId, preferences: [M1.sessionId, M2.sessionId] },
  ],
});
show('5) 第一批补排结果（整体生效）', batch1);
const b1ById = Object.fromEntries(batch1.body.items.map((i) => [i.enrollmentId, i]));
assert.equal(batch1.body.summary.assigned, 3);
assert.equal(batch1.body.summary.unassigned, 1);
assert.equal(b1ById[e0.enrollmentId].sessionId, M1.sessionId);
assert.equal(b1ById[e0.enrollmentId].preferenceRank, 0);
assert.equal(b1ById[eB.enrollmentId].sessionId, M1.sessionId);
assert.equal(b1ById[eB.enrollmentId].preferenceRank, 0);
assert.equal(b1ById[eA.enrollmentId].sessionId, M2.sessionId);
assert.equal(b1ById[eA.enrollmentId].preferenceRank, 1);
assert.equal(b1ById[eC.enrollmentId].status, 'UNASSIGNED');
// 跨月补课仍用原月份资格
assert.equal(call('GET', `/api/enrollments/${e0.enrollmentId}`).body.entitlementMonth, '2026-09');
assert.equal(call('GET', `/api/enrollments/${eA.enrollmentId}`).body.entitlementMonth, '2026-10');

// 无效批次整体拒绝（eC 仍待补；引用一个 P-B 场次给 P-A 报名）
expectApiError('跨项目场次引用整批拒绝', () => call('POST', '/api/makeups/rebook', {
  asOf: '2026-10-21T01:00:00Z',
  items: [{ enrollmentId: eC.enrollmentId, preferences: [S_REFUND.sessionId] }],
}), 'REBOOK_SESSION_PROJECT_MISMATCH');
assert.equal(call('GET', `/api/enrollments/${eC.enrollmentId}`).body.status, 'PENDING_MAKEUP');

// ---------------------------------------------------------------------------
// 6. eC 第二次补排到专属新场 M3；补排后再次停开则仍凭同一份报名待补
// ---------------------------------------------------------------------------
const batch2 = call('POST', '/api/makeups/rebook', {
  asOf: '2026-10-22T00:00:00Z',
  items: [{ enrollmentId: eC.enrollmentId, preferences: [M3.sessionId] }],
});
assert.equal(batch2.body.summary.assigned, 1);
assert.equal(call('GET', `/api/enrollments/${eC.enrollmentId}`).body.sessionId, M3.sessionId);
console.log(`\n6) eC 第二次补排 → ${M3.sessionId}（${M3.startAt}）`);

// ---------------------------------------------------------------------------
// 7. 退款联动：M003 的 P-B 账款退款（任意金额入口）→ 撤销 eRefund、释放席位
//    并演示“退款失败不释放”：先故意用错误渠道退款被拒
// ---------------------------------------------------------------------------
expectApiError('渠道不符退款失败不释放报名', () => call('POST', `/api/charges/${p.seededChargeIds.M003}/refund`, {
  amount: 15000, channel: 'alipay',
}), 'REFUND_CHANNEL_MISMATCH');
assert.equal(call('GET', `/api/enrollments/${eRefund.enrollmentId}`).body.status, 'ENROLLED');
assert.equal(call('GET', `/api/sessions/${S_REFUND.sessionId}`).body.occupiedSeats, 1);

const refund = call('POST', `/api/charges/${p.seededChargeIds.M003}/refund`, {
  amount: 15000, channel: 'wechat', originalExternalRef: 'wx-sd-m3-pb', asOf: '2026-10-19T00:00:00Z',
});
console.log('\n7) M003 账款退款联动:');
console.log('  refundId =', refund.body.refund.refundId, ' 撤销报名 =', refund.body.revokedEnrollmentIds);
assert.deepEqual(refund.body.revokedEnrollmentIds, [eRefund.enrollmentId]);
assert.equal(call('GET', `/api/enrollments/${eRefund.enrollmentId}`).body.status, 'REVOKED');
assert.equal(call('GET', `/api/sessions/${S_REFUND.sessionId}`).body.occupiedSeats, 0);
expectApiError('退款后签到被拒', () => call('POST', `/api/enrollments/${eRefund.enrollmentId}/check-in`, {
  asOf: '2026-10-22T10:00:00Z',
}), 'ENROLLMENT_REVOKED');

// ---------------------------------------------------------------------------
// 8. 最终查询：场次余位、报名全貌、批次记录
// ---------------------------------------------------------------------------
console.log('\n8) 最终场次余位:');
for (const s of call('GET', '/api/sessions').body.items) {
  console.log(`  ${s.sessionId} [${s.status}] ${s.projectId} ${s.startAt} 容量=${s.capacity} ` +
    `占用=${s.occupiedSeats} 签到=${s.checkedInCount} 余位=${s.remainingSeats}`);
}
console.log('\n最终报名状态:');
for (const e of call('GET', '/api/enrollments').body.items) {
  console.log(`  ${e.enrollmentId} order=${e.enrollmentOrder} ${e.memberId} 月资格=${e.entitlementMonth} ` +
    `原场=${e.originalSessionId} 当前场=${e.sessionId || '-'} 状态=${e.status}` +
    (e.checkIn ? ` 签到@${e.checkIn.at}` : '') + (e.revokedAt ? ` 撤销@${e.revokedAt}(${e.revokeReason})` : ''));
}
console.log('\n补排批次:');
for (const b of call('GET', '/api/rebook-batches').body.items) {
  console.log(`  ${b.batchId} @${b.at} ${JSON.stringify(b.summary)}`);
}
console.log('\n演示完成。所有断言通过。');
