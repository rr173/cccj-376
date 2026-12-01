'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Platform, createServer } = require('../server/app.js');

function makePlatform(nowIso = '2026-09-15T00:00:00.000Z') {
  let current = new Date(nowIso);
  const p = new Platform({ clock: () => current });
  p.setNow = (iso) => { current = new Date(iso); };
  return p;
}

const call = (p, method, path, body) => p.handle(method, path, body ?? null);

function plan(p, extra = {}) {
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

test('接受承诺金额在后续涨价后仍锁定，开票沿用承诺金额', () => {
  const p = makePlatform();
  const acc = call(p, 'POST', `/api/subscriptions/${p.s1.subscriptionId}/renewal/accept`, {
    acceptId: 'REN-LOCK', asOf: '2026-09-18T00:00:00Z',
  });
  assert.equal(acc.body.amount, 20000);

  call(p, 'PATCH', '/api/projects/P-A/pricing', { subjectId: 'subj_old', monthlyAmount: 28000 });
  const bill = call(p, 'POST', '/api/acceptances/REN-LOCK/bill', {});
  assert.equal(bill.body.invoice.totalAmount, 20000);

  // 涨价只影响之后新开出的账款
  const next = call(p, 'POST', '/api/projects/P-A/bill', {
    cycle: 'monthly',
    subscriptions: [{ subscriptionId: p.s1.subscriptionId, period: '2026-11' }],
    idempotencyKey: 'bill-after-price',
  });
  assert.equal(next.body.charges[0].amount, 28000);
});

test('退款必须使用原渠道与原回执，渠道不符被拒绝', () => {
  const p = makePlatform();
  const chargeId = p.seededChargeIds.M001;
  call(p, 'POST', `/api/charges/${chargeId}/pay`, { channel: 'wechat', externalRef: 'wx-777' });

  assert.throws(
    () => call(p, 'POST', `/api/charges/${chargeId}/refund`, { amount: 20000, channel: 'alipay' }),
    (err) => err.status === 409 && err.code === 'REFUND_CHANNEL_MISMATCH',
  );
  assert.throws(
    () => call(p, 'POST', `/api/charges/${chargeId}/refund`, { amount: 20000, originalExternalRef: 'wx-000' }),
    (err) => err.status === 409 && err.code === 'REFUND_RECEIPT_MISMATCH',
  );
  const ok = call(p, 'POST', `/api/charges/${chargeId}/refund`, {
    amount: 20000, channel: 'wechat', originalExternalRef: 'wx-777',
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.refund.subjectId, 'subj_old');
});

test('退款后再退款被拒绝；已退款账款不能再支付', () => {
  const p = makePlatform();
  const chargeId = p.seededChargeIds.M001;
  call(p, 'POST', `/api/charges/${chargeId}/pay`, { channel: 'wechat', externalRef: 'wx-778' });
  call(p, 'POST', `/api/charges/${chargeId}/refund`, { amount: 20000 });
  assert.throws(() => call(p, 'POST', `/api/charges/${chargeId}/refund`, { amount: 100 }), (e) => e.status === 409);
  assert.throws(
    () => call(p, 'POST', `/api/charges/${chargeId}/pay`, { channel: 'wechat', externalRef: 'wx-779' }),
    (e) => e.status === 409,
  );
});

test('同一订阅不能被重复迁移，需先撤回', () => {
  const p = makePlatform();
  call(p, 'POST', '/api/migrations', plan(p));
  assert.throws(
    () => call(p, 'POST', '/api/migrations', plan(p)),
    (e) => e.status === 409 || e.status === 400,
  );
  const rev = call(p, 'POST', `/api/migrations/${[...p.migrations.keys()][0]}/revoke`, {});
  assert.equal(rev.body.status, 'REVOKED');
});

test('迁移幂等键重复提交返回同一迁移', () => {
  const p = makePlatform();
  const body = plan(p, { idempotencyKey: 'mig-idem' });
  const a = call(p, 'POST', '/api/migrations', body);
  const b = call(p, 'POST', '/api/migrations', body);
  assert.equal(a.status, 201);
  assert.equal(b.status, 200);
  assert.equal(b.body.replayed, true);
  assert.equal(b.body.migrationId, a.body.migrationId);
});

test('撤回后可以重新迁移，旧迁移二次撤回幂等', () => {
  const p = makePlatform();
  const m = call(p, 'POST', '/api/migrations', plan(p));
  const rev = call(p, 'POST', `/api/migrations/${m.body.migrationId}/revoke`, {});
  assert.equal(rev.body.status, 'REVOKED');
  const again = call(p, 'POST', `/api/migrations/${m.body.migrationId}/revoke`, {});
  assert.equal(again.body.replayed, true);

  assert.throws(
    () => call(p, 'POST', '/api/migrations', plan(p, { toSubjectId: 'subj_old' })),
    (e) => e.status === 400,
  );

  const m3 = call(p, 'POST', '/api/migrations', plan(p));
  assert.equal(m3.status, 201);
});

test('迁移期间对已出账期间重复开账被拒绝；生效月分界按订阅执行', () => {
  const p = makePlatform();
  // 2026-09 已由种子开出，重复开账应冲突
  assert.throws(
    () => call(p, 'POST', '/api/projects/P-A/bill', {
      cycle: 'monthly',
      subscriptions: [{ subscriptionId: p.s1.subscriptionId, period: '2026-09' }],
      idempotencyKey: 'dup-sep',
    }),
    (e) => e.status === 409 && e.code === 'DUPLICATE_CHARGE',
  );

  call(p, 'POST', '/api/migrations', plan(p));
  // 迁移后补开 2026-08（生效月之前，但早于订阅起始月 → 参数错误）
  assert.throws(
    () => call(p, 'POST', '/api/projects/P-A/bill', {
      cycle: 'monthly',
      subscriptions: [{ subscriptionId: p.s1.subscriptionId, period: '2026-08' }],
      idempotencyKey: 'pre-start',
    }),
    (e) => e.status === 400,
  );
  // 生效月及之后 → 新主体
  const after = call(p, 'POST', '/api/projects/P-A/bill', {
    cycle: 'monthly',
    subscriptions: [{ subscriptionId: p.s1.subscriptionId, period: '2026-11' }],
    idempotencyKey: 'nov',
  });
  assert.equal(after.body.charges[0].payeeSubjectId, 'subj_new');
});

test('迁移生效月前补开的历史期间仍归原主体', () => {
  const p = makePlatform();
  // M002 年度账款覆盖 2026-09~2027-09；接受的在 2026-09 期间
  const acc = call(p, 'POST', `/api/subscriptions/${p.s2.subscriptionId}/renewal/accept`, {
    acceptId: 'REN-ANNUAL-PRE', asOf: '2026-09-10T00:00:00Z',
  });
  assert.equal(acc.body.subjectId, 'subj_old');
  call(p, 'POST', '/api/migrations', plan(p));
  const bill = call(p, 'POST', '/api/acceptances/REN-ANNUAL-PRE/bill', {});
  assert.equal(bill.body.invoice.payeeSubjectId, 'subj_old');
});

test('HTTP 层：接口可用、错误结构化', async () => {
  const p = makePlatform();
  const server = createServer(p);
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const health = await fetch(`${base}/api/health`).then((r) => r.json());
  assert.equal(health.ok, true);

  const demo = await fetch(`${base}/api/demo`).then((r) => r.json());
  assert.ok(demo.demoMembers.length >= 3);

  const badRes = await fetch(`${base}/api/migrations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fromSubjectId: 'subj_old', toSubjectId: 'subj_new', effectiveFrom: '2026-10', projects: [], subscriptions: [] }),
  });
  assert.equal(badRes.status, 400);
  const badBody = await badRes.json();
  assert.equal(badBody.error.code, 'INVALID_REQUEST');

  const okRes = await fetch(`${base}/api/migrations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(plan(p)),
  });
  assert.equal(okRes.status, 201);
  const mig = await okRes.json();
  const got = await fetch(`${base}/api/migrations/${mig.migrationId}`).then((r) => r.json());
  assert.equal(got.toSubjectId, 'subj_new');

  const missing = await fetch(`${base}/api/charges/nope`);
  assert.equal(missing.status, 404);

  await new Promise((resolve) => server.close(resolve));
});

test('HTTP 层：非法 JSON 返回 400', async () => {
  const p = makePlatform();
  const server = createServer(p);
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const res = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/api/migrations', method: 'POST', headers: { 'Content-Type': 'application/json' } },
      (r) => {
        let text = '';
        r.on('data', (c) => { text += c; });
        r.on('end', () => resolve({ status: r.statusCode, text }));
      },
    );
    req.on('error', reject);
    req.end('{not json');
  });
  assert.equal(res.status, 400);
  assert.match(res.text, /INVALID_JSON/);
  await new Promise((resolve) => server.close(resolve));
});
