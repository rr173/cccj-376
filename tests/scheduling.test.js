'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Platform, createServer } = require('../server/app.js');

const CLOCK_START = '2026-09-15T00:00:00.000Z';

function makePlatform(nowIso = CLOCK_START) {
  let current = new Date(nowIso);
  const p = new Platform({ clock: () => current });
  p.setNow = (iso) => { current = new Date(iso); };
  return p;
}

const call = (p, method, urlPath, body) => p.handle(method, urlPath, body === undefined ? null : body);

function expectError(fn, status, code) {
  try {
    fn();
  } catch (err) {
    assert.equal(err.status, status, `期望 HTTP ${status}，实际 ${err.status}: ${err.message}`);
    if (code) assert.equal(err.code, code, `期望错误码 ${code}，实际 ${err.code}: ${err.message}`);
    return err;
  }
  assert.fail('期望抛出错误，但没有抛出');
}

let refSeq = 0;
const uniqRef = (prefix) => `${prefix}-${++refSeq}-${Math.random().toString(36).slice(2, 8)}`;

function payCharge(p, chargeId, opts = {}) {
  return call(p, 'POST', `/api/charges/${chargeId}/pay`, {
    channel: opts.channel || 'wechat',
    externalRef: opts.ref || uniqRef('wx'),
    paidAt: opts.paidAt || '2026-09-16T00:00:00Z',
  });
}

function billMonthly(p, subId, month, key, asOf = '2026-09-15T00:00:00Z', projectId = 'P-A') {
  const out = call(p, 'POST', `/api/projects/${projectId}/bill`, {
    cycle: 'monthly',
    subscriptions: [{ subscriptionId: subId, period: month }],
    idempotencyKey: key,
    asOf,
  });
  assert.equal(out.status, 201, `出账失败: ${JSON.stringify(out.body)}`);
  return out.body.charges[0].chargeId;
}

function billAndPayMonthly(p, subId, month, key, opts = {}) {
  const chargeId = billMonthly(p, subId, month, key, opts.billAsOf);
  payCharge(p, chargeId, {
    ref: opts.ref || uniqRef(`wx-${key}`),
    paidAt: opts.paidAt || `${month}-02T00:00:00Z`,
  });
  return chargeId;
}

function createSession(p, body) {
  const r = call(p, 'POST', '/api/sessions', body);
  assert.equal(r.status, 201, `建场次失败: ${JSON.stringify(r.body)}`);
  return r.body.session;
}

function enroll(p, sessionId, body) {
  return call(p, 'POST', `/api/sessions/${sessionId}/enrollments`, body);
}

const getEnrollment = (p, id) => call(p, 'GET', `/api/enrollments/${id}`).body;
const getSession = (p, id) => call(p, 'GET', `/api/sessions/${id}`).body;

/**
 * 经典三待补夹具：
 *  eA = M001 用 2026-10 月账（enrollmentOrder 1）
 *  eB = M002 用 年账（order 2）
 *  eC = M004 用种子 2026-10 月账（order 3）
 *  三人同在 O1（2026-10-20 开课，容量 10）报名，2026-10-10 停开 → 全部待补。
 */
function setupThreePending(p) {
  const m1Oct = billAndPayMonthly(p, p.s1.subscriptionId, '2026-10', 'bill-m1-oct', { ref: 'wx-m1-oct' });
  payCharge(p, p.seededChargeIds.M002, { ref: 'wx-m2-year', paidAt: '2026-09-16T00:00:00Z' });
  payCharge(p, p.seededChargeIds.M004, { ref: 'wx-m4-oct', paidAt: '2026-10-02T00:00:00Z' });
  const O = createSession(p, {
    projectId: 'P-A', title: '原场次 O1', startAt: '2026-10-20T10:00:00Z',
    capacity: 10, asOf: '2026-10-03T00:00:00Z',
  });
  const eA = enroll(p, O.sessionId, { memberId: 'M001', chargeId: m1Oct, asOf: '2026-10-05T00:00:00Z' }).body.enrollment.enrollmentId;
  const eB = enroll(p, O.sessionId, { memberId: 'M002', chargeId: p.seededChargeIds.M002, asOf: '2026-10-05T00:00:00Z' }).body.enrollment.enrollmentId;
  const eC = enroll(p, O.sessionId, { memberId: 'M004', chargeId: p.seededChargeIds.M004, asOf: '2026-10-05T00:00:00Z' }).body.enrollment.enrollmentId;
  const cancel = call(p, 'POST', `/api/sessions/${O.sessionId}/cancel`, { asOf: '2026-10-10T00:00:00Z', reason: '课程停开' });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  return {
    O, eA, eB, eC,
    m1Oct,
    m2Year: p.seededChargeIds.M002,
    m4Oct: p.seededChargeIds.M004,
  };
}

// ---------------------------------------------------------------------------
// 排课
// ---------------------------------------------------------------------------

test('运营可创建固定容量场次并查看余位；列表/项目别名/参数校验齐全', () => {
  const p = makePlatform();
  const r = call(p, 'POST', '/api/sessions', {
    projectId: 'P-A', title: '九月公益课', startAt: '2026-09-25T10:00:00Z',
    capacity: 3, asOf: '2026-09-15T00:00:00Z', location: '线上会议室',
  });
  assert.equal(r.status, 201);
  const s = r.body.session;
  assert.match(s.sessionId, /^ses_\d{4}$/);
  assert.equal(s.projectId, 'P-A');
  assert.equal(s.startMonth, '2026-09');
  assert.equal(s.capacity, 3);
  assert.equal(s.occupiedSeats, 0);
  assert.equal(s.remainingSeats, 3);
  assert.equal(s.checkedInCount, 0);
  assert.equal(s.status, 'OPEN');
  assert.equal(s.location, '线上会议室');

  assert.equal(getSession(p, s.sessionId).sessionId, s.sessionId);
  assert.equal(call(p, 'GET', '/api/sessions?projectId=P-A').body.items.length, 1);
  assert.equal(call(p, 'GET', '/api/sessions?status=CANCELLED').body.items.length, 0);
  assert.equal(call(p, 'GET', '/api/sessions?projectId=P-B').body.items.length, 0);

  // 项目维度别名
  const pb = call(p, 'POST', '/api/projects/P-B/sessions', {
    startAt: '2026-10-01T09:00:00Z', capacity: 8,
  });
  assert.equal(pb.status, 201);
  assert.equal(pb.body.session.projectId, 'P-B');
  expectError(
    () => call(p, 'POST', '/api/projects/P-B/sessions', { projectId: 'P-A', startAt: '2026-10-01T09:00:00Z', capacity: 1 }),
    400,
  );

  // 校验
  expectError(() => call(p, 'POST', '/api/sessions', { projectId: 'P-A', startAt: '2026-09-25T10:00:00Z', capacity: 0 }), 400);
  expectError(() => call(p, 'POST', '/api/sessions', { projectId: 'P-A', capacity: 2 }), 400);
  expectError(() => call(p, 'POST', '/api/sessions', { projectId: 'P-A', startAt: 'not-a-date', capacity: 2 }), 400);
  expectError(() => call(p, 'POST', '/api/sessions', { projectId: 'P-X', startAt: '2026-09-25T10:00:00Z', capacity: 2 }), 404);
  expectError(() => getSession(p, 'ses_9999'), 404);
});

// ---------------------------------------------------------------------------
// 报名凭据与资格
// ---------------------------------------------------------------------------

test('报名凭据必须是本人已结清未退款账款；未付/他人/跨项目均拒绝', () => {
  const p = makePlatform();
  const s = createSession(p, { projectId: 'P-A', startAt: '2026-09-25T10:00:00Z', capacity: 2, asOf: '2026-09-15T00:00:00Z' });

  expectError(
    () => enroll(p, s.sessionId, { memberId: 'M001', chargeId: p.seededChargeIds.M001, asOf: '2026-09-17T00:00:00Z' }),
    409, 'CHARGE_NOT_SETTLED',
  );
  payCharge(p, p.seededChargeIds.M002, { ref: 'wx-m2', paidAt: '2026-09-16T00:00:00Z' });
  expectError(
    () => enroll(p, s.sessionId, { memberId: 'M001', chargeId: p.seededChargeIds.M002, asOf: '2026-09-17T00:00:00Z' }),
    409, 'CHARGE_MEMBER_MISMATCH',
  );
  payCharge(p, p.seededChargeIds.M003, { ref: 'wx-m3', paidAt: '2026-09-16T00:00:00Z' });
  expectError(
    () => enroll(p, s.sessionId, { memberId: 'M003', chargeId: p.seededChargeIds.M003, asOf: '2026-09-17T00:00:00Z' }),
    409, 'CHARGE_PROJECT_MISMATCH',
  );
  expectError(() => enroll(p, s.sessionId, { memberId: 'M999', asOf: '2026-09-17T00:00:00Z' }), 404);

  // 普通付款到账后即可报名
  payCharge(p, p.seededChargeIds.M001, { ref: 'wx-m1-sep', paidAt: '2026-09-16T00:00:00Z' });
  const ok = enroll(p, s.sessionId, { memberId: 'M001', chargeId: p.seededChargeIds.M001, asOf: '2026-09-17T00:00:00Z' });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.enrollment.status, 'ENROLLED');
  assert.equal(ok.body.enrollment.entitlementMonth, '2026-09');
  assert.equal(ok.body.enrollment.credentialChargeId, p.seededChargeIds.M001);
  assert.equal(ok.body.enrollment.memberSnapshot.name, '张明');
  assert.equal(ok.body.session.remainingSeats, 1);
});

test('补助合并结账到账的账单可作凭据，同一结账的两张账单各自可用', () => {
  const p = makePlatform();
  const cOct = billMonthly(p, p.s1.subscriptionId, '2026-10', 'bill-m1-oct', '2026-09-15T00:00:00Z');
  const reqSep = call(p, 'GET', `/api/charges/${p.seededChargeIds.M001}`).body.paymentRequestId;
  const reqOct = call(p, 'GET', `/api/charges/${cOct}`).body.paymentRequestId;
  const st = call(p, 'POST', '/api/settlements', {
    settlementNo: 'SET-SCHED-1',
    memberId: 'M001',
    paymentChannel: 'wechat',
    asOf: '2026-09-16T02:00:00Z',
    charges: [
      { requestId: reqSep, poolId: p.seededPoolIds.oldGeneral, subsidyAmount: 8000 },
      { requestId: reqOct },
    ],
  });
  assert.equal(st.status, 201, JSON.stringify(st.body));
  const paid = call(p, 'POST', `/api/settlements/${st.body.settlement.settlementId}/pay`, {
    channel: 'wechat',
    externalRef: 'wx-set-sched-1',
    amount: st.body.settlement.selfPayTotal,
    paidAt: '2026-09-16T02:05:00Z',
  });
  assert.equal(paid.status, 200);
  assert.equal(call(p, 'GET', `/api/charges/${p.seededChargeIds.M001}`).body.status, 'PAID');
  assert.equal(call(p, 'GET', `/api/charges/${cOct}`).body.status, 'PAID');

  const sSep = createSession(p, { projectId: 'P-A', startAt: '2026-09-25T10:00:00Z', capacity: 2, asOf: '2026-09-16T00:00:00Z' });
  const eSep = enroll(p, sSep.sessionId, { memberId: 'M001', chargeId: p.seededChargeIds.M001, asOf: '2026-09-17T00:00:00Z' });
  assert.equal(eSep.status, 201);
  assert.equal(eSep.body.enrollment.credential.settlementId, st.body.settlement.settlementId);

  const sOct = createSession(p, { projectId: 'P-A', startAt: '2026-10-20T10:00:00Z', capacity: 2, asOf: '2026-10-01T00:00:00Z' });
  const eOct = enroll(p, sOct.sessionId, { memberId: 'M001', chargeId: cOct, asOf: '2026-10-05T00:00:00Z' });
  assert.equal(eOct.status, 201);
  assert.equal(eOct.body.enrollment.entitlementMonth, '2026-10');
  assert.equal(eOct.body.enrollment.credential.settlementId, st.body.settlement.settlementId);
});

test('年账款按覆盖区间为每个 UTC 自然月提供一次资格，UTC 月按 UTC 换算', () => {
  const p = makePlatform();
  payCharge(p, p.seededChargeIds.M002, { ref: 'wx-m2-year', paidAt: '2026-09-16T00:00:00Z' });
  const cases = [
    { start: '2026-09-20T10:00:00Z', asOf: '2026-09-17T00:00:00Z', month: '2026-09' },
    { start: '2026-11-10T10:00:00Z', asOf: '2026-10-01T00:00:00Z', month: '2026-11' },
    { start: '2026-12-10T10:00:00Z', asOf: '2026-11-01T00:00:00Z', month: '2026-12' },
  ];
  for (const c of cases) {
    const s = createSession(p, { projectId: 'P-A', startAt: c.start, capacity: 1, asOf: c.asOf });
    const r = enroll(p, s.sessionId, { memberId: 'M002', chargeId: p.seededChargeIds.M002, asOf: c.asOf });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.enrollment.entitlementMonth, c.month);
  }
  // 同一 UTC 月（2026-11）的第二个场次 → 资格已占用
  const nov2 = createSession(p, { projectId: 'P-A', startAt: '2026-11-11T10:00:00Z', capacity: 1, asOf: '2026-10-01T00:00:00Z' });
  expectError(
    () => enroll(p, nov2.sessionId, { memberId: 'M002', chargeId: p.seededChargeIds.M002, asOf: '2026-10-02T00:00:00Z' }),
    409, 'MONTHLY_QUOTA_OCCUPIED',
  );

  // UTC 边界：+08:00 的 2026-10-01 00:30 = UTC 2026-09-30 16:30 → 开课月仍是 2026-09
  const p2 = makePlatform();
  payCharge(p2, p2.seededChargeIds.M002, { ref: 'wx-m2-year-boundary' });
  const boundary = createSession(p2, {
    projectId: 'P-A', startAt: '2026-10-01T00:30:00+08:00', capacity: 1, asOf: '2026-09-20T00:00:00Z',
  });
  assert.equal(boundary.startMonth, '2026-09');
  const rb = enroll(p2, boundary.sessionId, { memberId: 'M002', chargeId: p2.seededChargeIds.M002, asOf: '2026-09-21T00:00:00Z' });
  assert.equal(rb.status, 201);
  assert.equal(rb.body.enrollment.entitlementMonth, '2026-09');

  // 年账 [2026-09, 2027-09) 不含 2027-09
  const far = createSession(p2, { projectId: 'P-A', startAt: '2027-09-15T10:00:00Z', capacity: 1, asOf: '2027-08-01T00:00:00Z' });
  expectError(
    () => enroll(p2, far.sessionId, { memberId: 'M002', chargeId: p2.seededChargeIds.M002, asOf: '2027-08-02T00:00:00Z' }),
    409, 'CHARGE_MONTH_NOT_COVERED',
  );
});

test('同会员同场唯一、容量满拒绝、开课后关闭报名；省略 chargeId 自动选择资格', () => {
  const p = makePlatform();
  payCharge(p, p.seededChargeIds.M004, { ref: 'wx-m4-oct', paidAt: '2026-10-02T00:00:00Z' });
  const s = createSession(p, { projectId: 'P-A', startAt: '2026-10-20T10:00:00Z', capacity: 1, asOf: '2026-10-01T00:00:00Z' });

  // 省略 chargeId：自动选中 M004 覆盖 2026-10 的已结清种子账款
  const r1 = enroll(p, s.sessionId, { memberId: 'M004', asOf: '2026-10-05T00:00:00Z' });
  assert.equal(r1.status, 201);
  assert.equal(r1.body.enrollment.credentialChargeId, p.seededChargeIds.M004);

  expectError(
    () => enroll(p, s.sessionId, { memberId: 'M004', chargeId: p.seededChargeIds.M004, asOf: '2026-10-06T00:00:00Z' }),
    409, 'ALREADY_ENROLLED_IN_SESSION',
  );
  const m1Oct = billAndPayMonthly(p, p.s1.subscriptionId, '2026-10', 'bill-m1-oct', { ref: 'wx-m1-oct' });
  expectError(
    () => enroll(p, s.sessionId, { memberId: 'M001', chargeId: m1Oct, asOf: '2026-10-06T00:00:00Z' }),
    409, 'SESSION_FULL',
  );
  expectError(
    () => enroll(p, s.sessionId, { memberId: 'M004', chargeId: p.seededChargeIds.M004, asOf: '2026-10-20T10:00:00Z' }),
    409, 'SESSION_STARTED',
  );
  expectError(
    () => enroll(p, s.sessionId, { memberId: 'M004', chargeId: p.seededChargeIds.M004, asOf: '2026-10-21T00:00:00Z' }),
    409, 'SESSION_STARTED',
  );
  // 已停开场次不能报名
  const dead = createSession(p, { projectId: 'P-A', startAt: '2026-12-01T10:00:00Z', capacity: 2, asOf: '2026-10-01T00:00:00Z' });
  call(p, 'POST', `/api/sessions/${dead.sessionId}/cancel`, { asOf: '2026-10-10T00:00:00Z' });
  expectError(
    () => enroll(p, dead.sessionId, { memberId: 'M001', chargeId: m1Oct, asOf: '2026-10-11T00:00:00Z' }),
    409, 'SESSION_CANCELLED',
  );
});

// ---------------------------------------------------------------------------
// 停课与待补
// ---------------------------------------------------------------------------

test('开课前停开把全部报名转为待补并释放席位；重复停开幂等；开课后拒绝', () => {
  const p = makePlatform();
  const fx = setupThreePending(p);
  const s = getSession(p, fx.O.sessionId);
  assert.equal(s.status, 'CANCELLED');
  assert.equal(s.remainingSeats, 10);
  assert.equal(s.occupiedSeats, 0);
  assert.equal(s.pendingMakeupCount, 3);
  assert.deepEqual([...s.cancelledEnrollmentIds].sort(), [fx.eA, fx.eB, fx.eC].sort());

  for (const id of [fx.eA, fx.eB, fx.eC]) {
    const e = getEnrollment(p, id);
    assert.equal(e.status, 'PENDING_MAKEUP');
    assert.equal(e.sessionId, null);
    assert.equal(e.originalSessionId, fx.O.sessionId);
    assert.equal(e.becamePendingAt, '2026-10-10T00:00:00.000Z');
  }
  assert.equal(call(p, 'GET', '/api/enrollments?status=PENDING_MAKEUP').body.items.length, 3);
  assert.equal(call(p, 'GET', `/api/enrollments?originalSessionId=${fx.O.sessionId}`).body.items.length, 3);

  const again = call(p, 'POST', `/api/sessions/${fx.O.sessionId}/cancel`, { asOf: '2026-10-11T00:00:00Z' });
  assert.equal(again.status, 200);
  assert.equal(again.body.replayed, true);
  assert.equal(again.body.convertedEnrollmentIds.length, 3);

  payCharge(p, p.seededChargeIds.M003, { ref: 'wx-m3' });
  const late = createSession(p, { projectId: 'P-B', startAt: '2026-10-15T10:00:00Z', capacity: 3, asOf: '2026-10-01T00:00:00Z' });
  enroll(p, late.sessionId, { memberId: 'M003', chargeId: p.seededChargeIds.M003, asOf: '2026-10-05T00:00:00Z' });
  expectError(
    () => call(p, 'POST', `/api/sessions/${late.sessionId}/cancel`, { asOf: '2026-10-15T10:00:00Z' }),
    409, 'SESSION_ALREADY_STARTED',
  );
  expectError(() => call(p, 'POST', '/api/sessions/ses_9999/cancel', {}), 404);
});

// ---------------------------------------------------------------------------
// 批次补排：整批校验
// ---------------------------------------------------------------------------

test('补排批次含无效报名或场次引用时整体拒绝，且零状态改动', () => {
  const p = makePlatform();
  const fx = setupThreePending(p);
  const T = createSession(p, { projectId: 'P-A', startAt: '2026-11-10T10:00:00Z', capacity: 5, asOf: '2026-10-12T00:00:00Z' });
  const PB = createSession(p, { projectId: 'P-B', startAt: '2026-11-10T10:00:00Z', capacity: 5, asOf: '2026-10-12T00:00:00Z' });
  const started = createSession(p, { projectId: 'P-A', startAt: '2026-10-01T10:00:00Z', capacity: 5, asOf: '2026-09-01T00:00:00Z' });

  // 一条仍在有效场次的报名（非待补）
  const m1Nov = billAndPayMonthly(p, p.s1.subscriptionId, '2026-11', 'bill-m1-nov', { ref: 'wx-m1-nov' });
  const liveS = createSession(p, { projectId: 'P-A', startAt: '2026-11-25T10:00:00Z', capacity: 5, asOf: '2026-10-12T00:00:00Z' });
  const liveE = enroll(p, liveS.sessionId, { memberId: 'M001', chargeId: m1Nov, asOf: '2026-10-15T00:00:00Z' }).body.enrollment.enrollmentId;

  const batch = (items, asOf = '2026-10-21T00:00:00Z') => call(p, 'POST', '/api/makeups/rebook', { asOf, items });

  expectError(() => batch([{ enrollmentId: liveE, preferences: [T.sessionId] }]), 409, 'REBOOK_ENROLLMENT_NOT_PENDING');
  expectError(() => batch([{ enrollmentId: 'enr_99999', preferences: [T.sessionId] }]), 404);
  expectError(() => batch([{ enrollmentId: fx.eA, preferences: [PB.sessionId] }]), 409, 'REBOOK_SESSION_PROJECT_MISMATCH');
  expectError(() => batch([{ enrollmentId: fx.eA, preferences: [fx.O.sessionId] }]), 409, 'REBOOK_SESSION_NOT_OPEN');
  expectError(() => batch([{ enrollmentId: fx.eA, preferences: [started.sessionId] }]), 409, 'REBOOK_SESSION_STARTED');
  expectError(() => batch([{ enrollmentId: fx.eA, preferences: ['ses_9999'] }]), 404);
  expectError(
    () => batch([{ enrollmentId: fx.eA, preferences: [T.sessionId] }, { enrollmentId: fx.eA, preferences: [T.sessionId] }]),
    400,
  );
  expectError(() => batch([{ enrollmentId: fx.eA, preferences: [T.sessionId, T.sessionId] }]), 400);
  expectError(() => call(p, 'POST', '/api/makeups/rebook', { asOf: '2026-10-21T00:00:00Z' }), 400);
  expectError(() => batch([]), 400);
  expectError(() => batch([{ enrollmentId: fx.eA, preferences: 'not-an-array' }]), 400);

  // 零改动
  for (const id of [fx.eA, fx.eB, fx.eC]) assert.equal(getEnrollment(p, id).status, 'PENDING_MAKEUP');
  assert.equal(getSession(p, T.sessionId).occupiedSeats, 0);
  assert.equal(call(p, 'GET', '/api/rebook-batches').body.items.length, 0);
  assert.equal(getEnrollment(p, liveE).status, 'ENROLLED');
});

// ---------------------------------------------------------------------------
// 批次补排：分配算法
// ---------------------------------------------------------------------------

test('批次按最大安排数 + 原报名先后 + 偏好序分配（请求顺序不影响优先级）', () => {
  const p = makePlatform();
  const fx = setupThreePending(p);
  const T1 = createSession(p, { projectId: 'P-A', title: '补课 T1', startAt: '2026-11-10T10:00:00Z', capacity: 1, asOf: '2026-10-12T00:00:00Z' });
  const T2 = createSession(p, { projectId: 'P-A', title: '补课 T2', startAt: '2026-11-11T10:00:00Z', capacity: 1, asOf: '2026-10-12T00:00:00Z' });

  // 故意打乱 items 顺序：eC 只接受 T1；eB/eA 接受 [T1,T2]
  const res = call(p, 'POST', '/api/makeups/rebook', {
    asOf: '2026-10-21T00:00:00Z',
    items: [
      { enrollmentId: fx.eC, preferences: [T1.sessionId] },
      { enrollmentId: fx.eB, preferences: [T1.sessionId, T2.sessionId] },
      { enrollmentId: fx.eA, preferences: [T1.sessionId, T2.sessionId] },
    ],
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.summary, { total: 3, assigned: 2, unassigned: 1 });
  const byId = Object.fromEntries(res.body.items.map((i) => [i.enrollmentId, i]));
  assert.equal(byId[fx.eA].status, 'ASSIGNED');
  assert.equal(byId[fx.eA].sessionId, T1.sessionId);
  assert.equal(byId[fx.eA].preferenceRank, 0);
  assert.equal(byId[fx.eB].status, 'ASSIGNED');
  assert.equal(byId[fx.eB].sessionId, T2.sessionId);
  assert.equal(byId[fx.eB].preferenceRank, 1);
  assert.equal(byId[fx.eC].status, 'UNASSIGNED');
  assert.equal(byId[fx.eC].reason, 'NO_FEASIBLE_SEAT');

  // 落账：跨月仍用原账款与原月份资格
  const eA = getEnrollment(p, fx.eA);
  assert.equal(eA.status, 'ENROLLED');
  assert.equal(eA.sessionId, T1.sessionId);
  assert.equal(eA.entitlementMonth, '2026-10');
  assert.equal(eA.credentialChargeId, fx.m1Oct);
  assert.equal(eA.originalSessionId, fx.O.sessionId);
  assert.equal(eA.rebookings.length, 1);
  assert.equal(eA.rebookings[0].rank, 0);
  assert.equal(getEnrollment(p, fx.eC).status, 'PENDING_MAKEUP');
  assert.equal(getSession(p, T1.sessionId).remainingSeats, 0);
  assert.equal(getSession(p, T2.sessionId).remainingSeats, 0);

  const batches = call(p, 'GET', '/api/rebook-batches').body.items;
  assert.equal(batches.length, 1);
  const detail = call(p, 'GET', `/api/rebook-batches/${res.body.batchId}`).body;
  assert.equal(detail.summary.assigned, 2);
  assert.equal(detail.items.length, 3);
  assert.equal(call(p, 'GET', '/api/makeups').body.items.length, 1);
});

test('最大化安排数优先：后报名且偏好单一的人在必要时占用唯一场次，更早者取次优', () => {
  const p = makePlatform();
  const cOct = billAndPayMonthly(p, p.s1.subscriptionId, '2026-10', 'bill-m1-oct', { ref: 'wx-m1-oct' });
  payCharge(p, p.seededChargeIds.M004, { ref: 'wx-m4-oct', paidAt: '2026-10-02T00:00:00Z' });
  const O = createSession(p, { projectId: 'P-A', startAt: '2026-10-20T10:00:00Z', capacity: 5, asOf: '2026-10-03T00:00:00Z' });
  const eA = enroll(p, O.sessionId, { memberId: 'M001', chargeId: cOct, asOf: '2026-10-05T00:00:00Z' }).body.enrollment.enrollmentId;
  const eB = enroll(p, O.sessionId, { memberId: 'M004', chargeId: p.seededChargeIds.M004, asOf: '2026-10-05T00:00:00Z' }).body.enrollment.enrollmentId;
  call(p, 'POST', `/api/sessions/${O.sessionId}/cancel`, { asOf: '2026-10-10T00:00:00Z' });

  const S1 = createSession(p, { projectId: 'P-A', startAt: '2026-11-10T10:00:00Z', capacity: 1, asOf: '2026-10-12T00:00:00Z' });
  const S2 = createSession(p, { projectId: 'P-A', startAt: '2026-11-11T10:00:00Z', capacity: 1, asOf: '2026-10-12T00:00:00Z' });
  const res = call(p, 'POST', '/api/makeups/rebook', {
    asOf: '2026-10-21T00:00:00Z',
    items: [
      { enrollmentId: eA, preferences: [S1.sessionId, S2.sessionId] },
      { enrollmentId: eB, preferences: [S1.sessionId] },
    ],
  });
  assert.deepEqual(res.body.summary, { total: 2, assigned: 2, unassigned: 0 });
  const byId = Object.fromEntries(res.body.items.map((i) => [i.enrollmentId, i]));
  // 若按贪心让最早的 eA 先抢 S1，则 eB 无处可去（只接受 S1）→ 仅 1 个安排；
  // 规格要求先最大化安排数，故 eB→S1，eA→S2（偏好 rank 1）。
  assert.equal(byId[eB].sessionId, S1.sessionId);
  assert.equal(byId[eA].sessionId, S2.sessionId);
  assert.equal(byId[eA].preferenceRank, 1);
});

test('单场次席位紧张时更早报名者优先；未分到继续待补；多批次与二次停课复用同一报名', () => {
  const p = makePlatform();
  const fx = setupThreePending(p);
  const T = createSession(p, { projectId: 'P-A', startAt: '2026-11-10T10:00:00Z', capacity: 1, asOf: '2026-10-12T00:00:00Z' });
  let r = call(p, 'POST', '/api/makeups/rebook', {
    asOf: '2026-10-21T00:00:00Z',
    items: [
      { enrollmentId: fx.eC, preferences: [T.sessionId] },
      { enrollmentId: fx.eB, preferences: [T.sessionId] },
      { enrollmentId: fx.eA, preferences: [T.sessionId] },
    ],
  });
  let by = Object.fromEntries(r.body.items.map((i) => [i.enrollmentId, i]));
  assert.equal(by[fx.eA].status, 'ASSIGNED');
  assert.equal(by[fx.eA].sessionId, T.sessionId);
  assert.equal(by[fx.eB].status, 'UNASSIGNED');
  assert.equal(by[fx.eC].status, 'UNASSIGNED');
  assert.equal(getSession(p, T.sessionId).remainingSeats, 0);

  // 补排后的场次再次停开：eA 凭同一份报名回到待补，原场次/账款/月份不变
  const cancelT = call(p, 'POST', `/api/sessions/${T.sessionId}/cancel`, { asOf: '2026-11-05T00:00:00Z', reason: '二次停开' });
  assert.equal(cancelT.status, 200);
  const eA = getEnrollment(p, fx.eA);
  assert.equal(eA.status, 'PENDING_MAKEUP');
  assert.equal(eA.sessionId, null);
  assert.equal(eA.originalSessionId, fx.O.sessionId);
  assert.equal(eA.credentialChargeId, fx.m1Oct);
  assert.equal(eA.entitlementMonth, '2026-10');
  assert.equal(eA.rebookings.length, 1);

  // 第二批：T2 容量 2，eA/eB 按先后分到，eC 继续待补
  const T2 = createSession(p, { projectId: 'P-A', startAt: '2026-11-20T10:00:00Z', capacity: 2, asOf: '2026-11-06T00:00:00Z' });
  r = call(p, 'POST', '/api/makeups/rebook', {
    asOf: '2026-11-06T00:00:00Z',
    items: [
      { enrollmentId: fx.eC, preferences: [T2.sessionId] },
      { enrollmentId: fx.eB, preferences: [T2.sessionId] },
      { enrollmentId: fx.eA, preferences: [T2.sessionId] },
    ],
  });
  by = Object.fromEntries(r.body.items.map((i) => [i.enrollmentId, i]));
  assert.equal(by[fx.eA].sessionId, T2.sessionId);
  assert.equal(by[fx.eB].sessionId, T2.sessionId);
  assert.equal(by[fx.eC].status, 'UNASSIGNED');
  assert.equal(getSession(p, T2.sessionId).occupiedSeats, 2);

  // 第三批：eC 专属新场 T3
  const T3 = createSession(p, { projectId: 'P-A', startAt: '2026-11-25T10:00:00Z', capacity: 1, asOf: '2026-11-07T00:00:00Z' });
  r = call(p, 'POST', '/api/makeups/rebook', {
    asOf: '2026-11-08T00:00:00Z',
    items: [{ enrollmentId: fx.eC, preferences: [T3.sessionId] }],
  });
  assert.equal(r.body.summary.assigned, 1);
  assert.equal(getEnrollment(p, fx.eC).sessionId, T3.sessionId);

  // 每份报名始终是同一条记录
  const m4Enrollments = call(p, 'GET', '/api/enrollments?memberId=M004').body.items;
  assert.equal(m4Enrollments.length, 1);
  assert.equal(m4Enrollments[0].enrollmentId, fx.eC);
  assert.equal(m4Enrollments[0].rebookings.length, 1);
});

test('补排不移动已有报名；目标场已有同会员席位时该偏好不可用', () => {
  const p = makePlatform();
  const cOct = billAndPayMonthly(p, p.s1.subscriptionId, '2026-10', 'bill-m1-oct', { ref: 'wx-m1-oct' });
  const cNov = billAndPayMonthly(p, p.s1.subscriptionId, '2026-11', 'bill-m1-nov', { ref: 'wx-m1-nov', paidAt: '2026-10-20T00:00:00Z' });
  const O10 = createSession(p, { projectId: 'P-A', startAt: '2026-10-20T10:00:00Z', capacity: 5, asOf: '2026-10-01T00:00:00Z' });
  const eA = enroll(p, O10.sessionId, { memberId: 'M001', chargeId: cOct, asOf: '2026-10-05T00:00:00Z' }).body.enrollment.enrollmentId;
  call(p, 'POST', `/api/sessions/${O10.sessionId}/cancel`, { asOf: '2026-10-10T00:00:00Z' });

  // T 中已有 M001 用 11 月资格报名的 X（既有其他报名，不参与调整）
  const T = createSession(p, { projectId: 'P-A', startAt: '2026-11-20T10:00:00Z', capacity: 2, asOf: '2026-10-12T00:00:00Z' });
  const T2 = createSession(p, { projectId: 'P-A', startAt: '2026-11-21T10:00:00Z', capacity: 2, asOf: '2026-10-12T00:00:00Z' });
  const X = enroll(p, T.sessionId, { memberId: 'M001', chargeId: cNov, asOf: '2026-10-15T00:00:00Z' }).body.enrollment.enrollmentId;

  const r = call(p, 'POST', '/api/makeups/rebook', {
    asOf: '2026-10-21T00:00:00Z',
    items: [{ enrollmentId: eA, preferences: [T.sessionId, T2.sessionId] }],
  });
  const row = r.body.items[0];
  assert.equal(row.status, 'ASSIGNED');
  assert.equal(row.sessionId, T2.sessionId);
  assert.equal(row.preferenceRank, 1); // T 因同会员已有席位被跳过
  assert.equal(getEnrollment(p, X).status, 'ENROLLED');
  assert.equal(getEnrollment(p, X).sessionId, T.sessionId);
  assert.equal(getSession(p, T.sessionId).occupiedSeats, 1);
  assert.equal(getSession(p, T.sessionId).remainingSeats, 1);
  assert.equal(getSession(p, T2.sessionId).occupiedSeats, 1);
});

test('同一会员的两条待补即使目标容量充足，同场也只安排更早的一条', () => {
  const p = makePlatform();
  payCharge(p, p.seededChargeIds.M001, { ref: 'wx-m1-sep', paidAt: '2026-09-16T00:00:00Z' });
  const cOct = billAndPayMonthly(p, p.s1.subscriptionId, '2026-10', 'bill-m1-oct', { ref: 'wx-m1-oct' });
  const O9 = createSession(p, { projectId: 'P-A', startAt: '2026-09-25T10:00:00Z', capacity: 5, asOf: '2026-09-15T00:00:00Z' });
  const e0 = enroll(p, O9.sessionId, { memberId: 'M001', chargeId: p.seededChargeIds.M001, asOf: '2026-09-17T00:00:00Z' }).body.enrollment.enrollmentId;
  call(p, 'POST', `/api/sessions/${O9.sessionId}/cancel`, { asOf: '2026-09-20T00:00:00Z' });
  const O10 = createSession(p, { projectId: 'P-A', startAt: '2026-10-20T10:00:00Z', capacity: 5, asOf: '2026-10-01T00:00:00Z' });
  const eA = enroll(p, O10.sessionId, { memberId: 'M001', chargeId: cOct, asOf: '2026-10-05T00:00:00Z' }).body.enrollment.enrollmentId;
  call(p, 'POST', `/api/sessions/${O10.sessionId}/cancel`, { asOf: '2026-10-10T00:00:00Z' });

  const T3 = createSession(p, { projectId: 'P-A', startAt: '2026-11-25T10:00:00Z', capacity: 2, asOf: '2026-10-12T00:00:00Z' });
  const r = call(p, 'POST', '/api/makeups/rebook', {
    asOf: '2026-10-22T00:00:00Z',
    items: [
      { enrollmentId: eA, preferences: [T3.sessionId] },
      { enrollmentId: e0, preferences: [T3.sessionId] },
    ],
  });
  assert.deepEqual(r.body.summary, { total: 2, assigned: 1, unassigned: 1 });
  const by = Object.fromEntries(r.body.items.map((i) => [i.enrollmentId, i]));
  assert.equal(by[e0].status, 'ASSIGNED'); // 更早的九月报名
  assert.equal(by[e0].sessionId, T3.sessionId);
  assert.equal(by[eA].status, 'UNASSIGNED');
  assert.equal(getSession(p, T3.sessionId).occupiedSeats, 1);
  assert.equal(getSession(p, T3.sessionId).remainingSeats, 1);
});

// ---------------------------------------------------------------------------
// 签到
// ---------------------------------------------------------------------------

test('签到从开课时刻开放，重复确认只记一次；场次维度签到与事件留痕', () => {
  const p = makePlatform();
  payCharge(p, p.seededChargeIds.M004, { ref: 'wx-m4-oct', paidAt: '2026-10-02T00:00:00Z' });
  const m1Oct = billAndPayMonthly(p, p.s1.subscriptionId, '2026-10', 'bill-m1-oct', { ref: 'wx-m1-oct' });
  const S = createSession(p, { projectId: 'P-A', startAt: '2026-10-15T10:00:00Z', capacity: 2, asOf: '2026-10-01T00:00:00Z' });
  const e4 = enroll(p, S.sessionId, { memberId: 'M004', chargeId: p.seededChargeIds.M004, asOf: '2026-10-05T00:00:00Z' }).body.enrollment.enrollmentId;
  const e1 = enroll(p, S.sessionId, { memberId: 'M001', chargeId: m1Oct, asOf: '2026-10-06T00:00:00Z' }).body.enrollment.enrollmentId;

  expectError(() => call(p, 'POST', `/api/enrollments/${e4}/check-in`, { asOf: '2026-10-15T09:59:59Z' }), 409, 'SESSION_NOT_STARTED');

  const ci = call(p, 'POST', `/api/enrollments/${e4}/check-in`, { asOf: '2026-10-15T10:00:00Z', operator: 'ops-zhang' });
  assert.equal(ci.status, 200);
  assert.equal(ci.body.enrollment.status, 'CHECKED_IN');
  assert.equal(ci.body.enrollment.checkedInAt, '2026-10-15T10:00:00.000Z');
  assert.equal(ci.body.enrollment.checkIn.operator, 'ops-zhang');

  const replay = call(p, 'POST', `/api/enrollments/${e4}/check-in`, { asOf: '2026-10-16T10:00:00Z' });
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.enrollment.checkedInAt, '2026-10-15T10:00:00.000Z');

  const ci1 = call(p, 'POST', `/api/sessions/${S.sessionId}/check-in`, { memberId: 'M001', asOf: '2026-10-15T10:05:00Z' });
  assert.equal(ci1.status, 200);
  assert.equal(ci1.body.enrollment.enrollmentId, e1);
  assert.equal(ci1.body.enrollment.status, 'CHECKED_IN');

  const detail = getSession(p, S.sessionId);
  assert.equal(detail.checkedInCount, 2);
  assert.equal(detail.occupiedSeats, 2);
  assert.equal(detail.remainingSeats, 0);

  const events = call(p, 'GET', '/api/events').body.items
    .filter((e) => e.action === 'enrollment.checkedIn' && e.enrollmentId === e4);
  assert.equal(events.length, 1);
});

test('待补报名与已撤销报名不能签到', () => {
  const p = makePlatform();
  const fx = setupThreePending(p);
  expectError(() => call(p, 'POST', `/api/enrollments/${fx.eC}/check-in`, { asOf: '2026-11-10T10:00:00Z' }), 409, 'ENROLLMENT_NOT_SEATED');

  // 退款撤销后签到同样被拒
  const rf = call(p, 'POST', `/api/charges/${fx.m4Oct}/refund`, { amount: 20000, asOf: '2026-10-15T00:00:00Z' });
  assert.deepEqual(rf.body.revokedEnrollmentIds, [fx.eC]);
  expectError(() => call(p, 'POST', `/api/enrollments/${fx.eC}/check-in`, { asOf: '2026-11-10T10:00:00Z' }), 409, 'ENROLLMENT_REVOKED');
  expectError(() => call(p, 'POST', '/api/enrollments/enr_99999/check-in', {}), 404);
});

// ---------------------------------------------------------------------------
// 退款联动
// ---------------------------------------------------------------------------

test('退款成功即撤销该账款支持的全部待补/未签到报名并释放席位（年账跨月多份）', () => {
  const p = makePlatform();
  const c2 = p.seededChargeIds.M002;
  payCharge(p, c2, { ref: 'wx-m2-year', paidAt: '2026-09-16T00:00:00Z' });

  const S9 = createSession(p, { projectId: 'P-A', startAt: '2026-09-25T10:00:00Z', capacity: 2, asOf: '2026-09-15T00:00:00Z' });
  const eSep = enroll(p, S9.sessionId, { memberId: 'M002', chargeId: c2, asOf: '2026-09-17T00:00:00Z' }).body.enrollment.enrollmentId;

  const O10 = createSession(p, { projectId: 'P-A', startAt: '2026-10-20T10:00:00Z', capacity: 2, asOf: '2026-10-01T00:00:00Z' });
  const eOct = enroll(p, O10.sessionId, { memberId: 'M002', chargeId: c2, asOf: '2026-10-05T00:00:00Z' }).body.enrollment.enrollmentId;
  call(p, 'POST', `/api/sessions/${O10.sessionId}/cancel`, { asOf: '2026-10-10T00:00:00Z' });

  const S11 = createSession(p, { projectId: 'P-A', startAt: '2026-11-15T10:00:00Z', capacity: 2, asOf: '2026-10-01T00:00:00Z' });
  const eNov = enroll(p, S11.sessionId, { memberId: 'M002', chargeId: c2, asOf: '2026-10-20T00:00:00Z' }).body.enrollment.enrollmentId;
  assert.equal(getSession(p, S9.sessionId).occupiedSeats, 1);
  assert.equal(getSession(p, S11.sessionId).occupiedSeats, 1);

  const refund = call(p, 'POST', `/api/charges/${c2}/refund`, { amount: 200000, asOf: '2026-10-12T00:00:00Z' });
  assert.equal(refund.status, 200);
  assert.deepEqual([...refund.body.revokedEnrollmentIds].sort(), [eOct, eNov, eSep].sort());

  for (const id of [eSep, eOct, eNov]) {
    const e = getEnrollment(p, id);
    assert.equal(e.status, 'REVOKED');
    assert.equal(e.refundId, refund.body.refund.refundId);
    assert.equal(e.revokeReason, 'CHARGE_REFUNDED');
    assert.equal(e.sessionId, null);
  }
  assert.equal(getSession(p, S9.sessionId).occupiedSeats, 0);
  assert.equal(getSession(p, S9.sessionId).remainingSeats, 2);
  assert.equal(getSession(p, S11.sessionId).occupiedSeats, 0);
  assert.equal(call(p, 'GET', `/api/charges/${c2}`).body.status, 'REFUNDED');
  expectError(
    () => call(p, 'POST', `/api/enrollments/${eSep}/check-in`, { asOf: '2026-09-25T10:00:00Z' }),
    409, 'ENROLLMENT_REVOKED',
  );
});

test('部分金额退款同样撤销报名；退款校验失败不释放报名与席位', () => {
  const p = makePlatform();
  const c = p.seededChargeIds.M004;
  payCharge(p, c, { ref: 'wx-m4-oct', paidAt: '2026-10-02T00:00:00Z' });
  const S = createSession(p, { projectId: 'P-A', startAt: '2026-10-20T10:00:00Z', capacity: 3, asOf: '2026-10-01T00:00:00Z' });
  const e = enroll(p, S.sessionId, { memberId: 'M004', chargeId: c, asOf: '2026-10-05T00:00:00Z' }).body.enrollment.enrollmentId;

  // 渠道不符：退款失败，一切不变
  expectError(
    () => call(p, 'POST', `/api/charges/${c}/refund`, { amount: 20000, channel: 'alipay' }),
    409, 'REFUND_CHANNEL_MISMATCH',
  );
  assert.equal(getEnrollment(p, e).status, 'ENROLLED');
  assert.equal(getSession(p, S.sessionId).occupiedSeats, 1);
  assert.equal(call(p, 'GET', `/api/charges/${c}`).body.status, 'PAID');

  // 退回任意金额（5000 分）成功 → 撤销报名、释放席位
  const r = call(p, 'POST', `/api/charges/${c}/refund`, {
    amount: 5000, channel: 'wechat', originalExternalRef: 'wx-m4-oct', asOf: '2026-10-18T00:00:00Z',
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.revokedEnrollmentIds, [e]);
  assert.equal(call(p, 'GET', `/api/charges/${c}`).body.status, 'PARTIALLY_REFUNDED');
  assert.equal(getEnrollment(p, e).status, 'REVOKED');
  assert.equal(getSession(p, S.sessionId).occupiedSeats, 0);
});

test('账款已有签到即拒绝退款且不释放；合并结账各账单/账款独立处理', () => {
  const p = makePlatform();

  // 普通账款：签到后退款被拒
  const c4 = p.seededChargeIds.M004;
  payCharge(p, c4, { ref: 'wx-m4-chk', paidAt: '2026-10-02T00:00:00Z' });
  const S = createSession(p, { projectId: 'P-A', startAt: '2026-10-15T10:00:00Z', capacity: 2, asOf: '2026-10-01T00:00:00Z' });
  const e4 = enroll(p, S.sessionId, { memberId: 'M004', chargeId: c4, asOf: '2026-10-05T00:00:00Z' }).body.enrollment.enrollmentId;
  call(p, 'POST', `/api/enrollments/${e4}/check-in`, { asOf: '2026-10-15T10:00:00Z' });
  expectError(
    () => call(p, 'POST', `/api/charges/${c4}/refund`, { amount: 20000, channel: 'wechat', originalExternalRef: 'wx-m4-chk' }),
    409, 'REFUND_BLOCKED_BY_CHECKIN',
  );
  assert.equal(call(p, 'GET', `/api/charges/${c4}`).body.status, 'PAID');
  assert.equal(getEnrollment(p, e4).status, 'CHECKED_IN');
  assert.equal(getSession(p, S.sessionId).occupiedSeats, 1);
  assert.equal(call(p, 'GET', `/api/refunds?chargeId=${c4}`).body.items.length, 0);

  // 合并结账：同一笔结账中的两张账单（两个账款）独立
  const cSep = p.seededChargeIds.M001;
  const cOct = billMonthly(p, p.s1.subscriptionId, '2026-10', 'bill-m1-oct', '2026-09-15T00:00:00Z');
  const reqSep = call(p, 'GET', `/api/charges/${cSep}`).body.paymentRequestId;
  const reqOct = call(p, 'GET', `/api/charges/${cOct}`).body.paymentRequestId;
  const st = call(p, 'POST', '/api/settlements', {
    settlementNo: 'SET-INDEP', memberId: 'M001', paymentChannel: 'wechat', asOf: '2026-09-16T02:00:00Z',
    charges: [
      { requestId: reqSep, poolId: p.seededPoolIds.oldGeneral, subsidyAmount: 8000 },
      { requestId: reqOct },
    ],
  }).body.settlement;
  call(p, 'POST', `/api/settlements/${st.settlementId}/pay`, {
    channel: 'wechat', externalRef: 'wx-set-indep', amount: st.selfPayTotal, paidAt: '2026-09-16T02:05:00Z',
  });

  const S9 = createSession(p, { projectId: 'P-A', startAt: '2026-09-25T10:00:00Z', capacity: 2, asOf: '2026-09-16T00:00:00Z' });
  const eSep = enroll(p, S9.sessionId, { memberId: 'M001', chargeId: cSep, asOf: '2026-09-17T00:00:00Z' }).body.enrollment.enrollmentId;
  const S10 = createSession(p, { projectId: 'P-A', startAt: '2026-10-20T10:00:00Z', capacity: 2, asOf: '2026-10-01T00:00:00Z' });
  const eOct = enroll(p, S10.sessionId, { memberId: 'M001', chargeId: cOct, asOf: '2026-10-05T00:00:00Z' }).body.enrollment.enrollmentId;

  // 退 cSep 账单（走既有退款入口）→ 只撤销 eSep
  const rRef = call(p, 'POST', `/api/charges/${cSep}/refund`, {
    channel: 'wechat', originalExternalRef: 'wx-set-indep', asOf: '2026-10-12T00:00:00Z',
  });
  assert.equal(rRef.status, 200);
  assert.equal(rRef.body.refund.mode, 'SETTLEMENT_BILL_FULL');
  assert.deepEqual(rRef.body.revokedEnrollmentIds, [eSep]);
  assert.equal(getEnrollment(p, eSep).status, 'REVOKED');
  assert.equal(getEnrollment(p, eOct).status, 'ENROLLED');
  assert.equal(call(p, 'GET', `/api/charges/${cOct}`).body.status, 'PAID');
  assert.equal(getSession(p, S9.sessionId).occupiedSeats, 0);
  assert.equal(getSession(p, S10.sessionId).occupiedSeats, 1);

  // eOct 签到后，退 cOct 账单同样被拒（共用合并结账与现金流水也不影响独立性）
  call(p, 'POST', `/api/enrollments/${eOct}/check-in`, { asOf: '2026-10-20T10:00:00Z' });
  expectError(
    () => call(p, 'POST', `/api/charges/${cOct}/refund`, { channel: 'wechat', originalExternalRef: 'wx-set-indep' }),
    409, 'REFUND_BLOCKED_BY_CHECKIN',
  );
  assert.equal(getEnrollment(p, eOct).status, 'CHECKED_IN');

  // cSep 退款重试返回同一结果（幂等缓存）
  const again = call(p, 'POST', `/api/charges/${cSep}/refund`, {});
  assert.equal(again.body.replayed, true);
  assert.deepEqual(again.body.revokedEnrollmentIds, [eSep]);
});

test('退款、签到、补排交错时按调用先后一致生效', () => {
  const p = makePlatform();
  const fx = setupThreePending(p);
  const T = createSession(p, { projectId: 'P-A', startAt: '2026-11-10T10:00:00Z', capacity: 3, asOf: '2026-10-12T00:00:00Z' });

  // 1) 批次先把 eA 安排到 T
  const b1 = call(p, 'POST', '/api/makeups/rebook', {
    asOf: '2026-10-21T00:00:00Z', items: [{ enrollmentId: fx.eA, preferences: [T.sessionId] }],
  });
  assert.equal(b1.body.summary.assigned, 1);
  assert.equal(getSession(p, T.sessionId).occupiedSeats, 1);

  // 2) 退 eA 凭据账款 → eA 撤销、T 席位释放
  const rf = call(p, 'POST', `/api/charges/${fx.m1Oct}/refund`, { amount: 20000, asOf: '2026-10-22T00:00:00Z' });
  assert.deepEqual(rf.body.revokedEnrollmentIds, [fx.eA]);
  assert.equal(getSession(p, T.sessionId).occupiedSeats, 0);

  // 3) 对已撤销报名签到 → 拒绝
  expectError(
    () => call(p, 'POST', `/api/enrollments/${fx.eA}/check-in`, { asOf: '2026-11-10T10:00:00Z' }),
    409, 'ENROLLMENT_REVOKED',
  );

  // 4) 批次再含已撤销的 eA → 整批拒绝；同批 eB 不受影响、继续待补
  const T2 = createSession(p, { projectId: 'P-A', startAt: '2026-11-12T10:00:00Z', capacity: 3, asOf: '2026-10-22T00:00:00Z' });
  expectError(
    () => call(p, 'POST', '/api/makeups/rebook', {
      asOf: '2026-10-23T00:00:00Z',
      items: [
        { enrollmentId: fx.eA, preferences: [T2.sessionId] },
        { enrollmentId: fx.eB, preferences: [T2.sessionId] },
      ],
    }),
    409, 'REBOOK_ENROLLMENT_NOT_PENDING',
  );
  assert.equal(getEnrollment(p, fx.eB).status, 'PENDING_MAKEUP');
  assert.equal(getSession(p, T2.sessionId).occupiedSeats, 0);
});

// ---------------------------------------------------------------------------
// HTTP 层与可复跑演示脚本
// ---------------------------------------------------------------------------

test('HTTP 层：新路由可用，错误保持结构化 {error:{code,message}}', async () => {
  const p = makePlatform();
  const server = createServer(p);
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const j = async (method, urlPath, body) => {
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    return { status: res.status, body: json };
  };

  const pay = await j('POST', `/api/charges/${p.seededChargeIds.M004}/pay`, {
    channel: 'wechat', externalRef: 'wx-http-m4', paidAt: '2026-10-02T00:00:00Z',
  });
  assert.equal(pay.status, 200);

  const sess = await j('POST', '/api/sessions', {
    projectId: 'P-A', startAt: '2026-10-20T10:00:00Z', capacity: 1, asOf: '2026-10-01T00:00:00Z',
  });
  assert.equal(sess.status, 201);
  const sid = sess.body.session.sessionId;

  const enr = await j('POST', `/api/sessions/${sid}/enrollments`, {
    memberId: 'M004', chargeId: p.seededChargeIds.M004, asOf: '2026-10-05T00:00:00Z',
  });
  assert.equal(enr.status, 201);
  const eid = enr.body.enrollment.enrollmentId;

  const detail = await j('GET', `/api/sessions/${sid}`);
  assert.equal(detail.body.remainingSeats, 0);

  const ci = await j('POST', `/api/enrollments/${eid}/check-in`, { asOf: '2026-10-20T10:00:00Z' });
  assert.equal(ci.status, 200);
  assert.equal(ci.body.enrollment.status, 'CHECKED_IN');

  const dup = await j('POST', `/api/sessions/${sid}/enrollments`, {
    memberId: 'M004', chargeId: p.seededChargeIds.M004, asOf: '2026-10-06T00:00:00Z',
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error.code, 'ALREADY_ENROLLED_IN_SESSION');

  const missing = await j('GET', '/api/sessions/ses_nope');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'NOT_FOUND');

  const list = await j('GET', '/api/enrollments?memberId=M004');
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1);

  await new Promise((resolve) => server.close(resolve));
});

test('兼容别名路由：集合式报名、/enroll、/checkin、/api/makeup* 均可到达同一领域逻辑', () => {
  const p = makePlatform();
  payCharge(p, p.seededChargeIds.M002, { ref: 'wx-alias-m2', paidAt: '2026-09-16T00:00:00Z' });

  // POST /api/enrollments（sessionId 在请求体）
  const sOct = createSession(p, { projectId: 'P-A', startAt: '2026-10-20T10:00:00Z', capacity: 2, asOf: '2026-10-01T00:00:00Z' });
  const r1 = call(p, 'POST', '/api/enrollments', { sessionId: sOct.sessionId, memberId: 'M002', chargeId: p.seededChargeIds.M002, asOf: '2026-10-05T00:00:00Z' });
  assert.equal(r1.status, 201);
  const eOct = r1.body.enrollment.enrollmentId;

  // GET /api/sessions/:id/enrollments
  assert.equal(call(p, 'GET', `/api/sessions/${sOct.sessionId}/enrollments`).body.items[0].enrollmentId, eOct);

  // POST /sessions/:id/enroll 别名（11 月资格，年账覆盖）
  const sNov = createSession(p, { projectId: 'P-A', startAt: '2026-11-21T10:00:00Z', capacity: 2, asOf: '2026-10-01T00:00:00Z' });
  const r2 = call(p, 'POST', `/api/sessions/${sNov.sessionId}/enroll`, { memberId: 'M002', chargeId: p.seededChargeIds.M002, asOf: '2026-11-01T00:00:00Z' });
  assert.equal(r2.status, 201);
  const eNov = r2.body.enrollment.enrollmentId;

  // POST /sessions/:id/checkin（无连字符别名）+ 报名维度标准路径重放
  const ci = call(p, 'POST', `/api/sessions/${sNov.sessionId}/checkin`, { memberId: 'M002', asOf: '2026-11-21T10:00:00Z' });
  assert.equal(ci.status, 200);
  assert.equal(ci.body.enrollment.status, 'CHECKED_IN');
  const replay = call(p, 'POST', `/api/enrollments/${eNov}/check-in`, { asOf: '2026-11-22T00:00:00Z' });
  assert.equal(replay.body.replayed, true);

  // 停开 10 月场 → eOct 待补；POST /api/makeups 集合路径即批次补排
  call(p, 'POST', `/api/sessions/${sOct.sessionId}/cancel`, { asOf: '2026-10-10T00:00:00Z' });
  const t = createSession(p, { projectId: 'P-A', startAt: '2026-12-01T10:00:00Z', capacity: 1, asOf: '2026-10-20T00:00:00Z' });
  const rb = call(p, 'POST', '/api/makeups', { asOf: '2026-10-21T00:00:00Z', items: [{ enrollmentId: eOct, preferences: [t.sessionId] }] });
  assert.equal(rb.body.summary.assigned, 1);
  assert.equal(call(p, 'GET', '/api/makeup').body.items.length, 0);

  // /api/makeup/rebook 别名也在路由表中：对已分配报名再提交 → 业务拒绝（证明到达同一校验）
  expectError(
    () => call(p, 'POST', '/api/makeup/rebook', { asOf: '2026-10-22T00:00:00Z', items: [{ enrollmentId: eOct, preferences: [t.sessionId] }] }),
    409, 'REBOOK_ENROLLMENT_NOT_PENDING',
  );
});

test('排课补课演示脚本可复跑且全部断言通过', () => {
  const script = path.join(__dirname, '..', 'scripts', 'scheduling-demo.js');
  const out = execFileSync(process.execPath, [script], {
    cwd: path.join(__dirname, '..'),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.match(out, /=== 排课与补课端到端演示 ===/);
  assert.match(out, /演示完成/);
});
