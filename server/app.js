'use strict';

/**
 * 公益服务平台 —— 收费主体继受迁移 / 续期 / 模拟账款 / 回执查询
 * ============================================================
 *
 * 需求口径（逐条落地，测试见 test/platform.test.js）：
 *
 *  1. 机构可继受另一结算主体自“生效月”之后的部分“有名收费项目”；
 *     迁移必须显式给出 projectId + subscriptionId，绝不按名称模糊匹配。
 *  2. 迁移只改变“今后开出的账款”的收费主体：
 *     迁移前已开出的付款请求，即使迁移后才到账，仍属于原主体。
 *  3. 迁移后新主体可独立修改未来收费（按主体分别定价）。
 *  4. 迁移前已接受、尚未开账的续期承诺：
 *     按当时承诺金额、由原主体开账（金额锁定）。
 *  5. 已扣款的退款必须使用原付款渠道回执；
 *     新主体余额不得被记成旧退款（退款账记在原收款主体）。
 *  6. 与迁移项目无关的成员继续原合同。
 *  7. 管理员可撤销迁移：只把“尚未接受金额的未来收费权”交回；
 *     新主体已接受并冻结的续期留在新主体。
 *  8. 续期接受与迁移/撤回并发时，只能按一个收费主体给出一次承诺；
 *     同一接受号（acceptId）重试返回原答。
 *
 * 金额统一用“分”的整数；时间参数为 ISO 字符串，可用 asOf 模拟时钟。
 */

const http = require('http');

const KIND_INSTALLMENT = 'installment';
const KIND_ANNUAL = 'annual';

const ST_PENDING = 'PENDING';
const ST_PARTIAL = 'PARTIALLY_PAID';
const ST_PAID = 'PAID';
const ST_REFUNDED = 'REFUNDED';
const ST_PARTIAL_REFUNDED = 'PARTIALLY_REFUNDED';

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const bad = (message) => new ApiError(400, 'INVALID_REQUEST', message);
const notFound = (message) => new ApiError(404, 'NOT_FOUND', message);
const conflict = (code, message) => new ApiError(409, code, message);

const isNonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';

function reqStr(body, key) {
  const v = body ? body[key] : undefined;
  if (!isNonEmptyString(v)) throw bad(`缺少或非法的字段: ${key}`);
  return v;
}

function optStr(body, key) {
  const v = body ? body[key] : undefined;
  if (v === undefined || v === null) return undefined;
  if (!isNonEmptyString(v)) throw bad(`字段不能为空: ${key}`);
  return v;
}

function reqInt(body, key, { min = 1 } = {}) {
  const v = body ? body[key] : undefined;
  if (!Number.isSafeInteger(v) || v < min) throw bad(`字段 ${key} 必须是 >= ${min} 的整数（单位：分）`);
  return v;
}

function optInt(body, key, opts) {
  const v = body ? body[key] : undefined;
  return v === undefined || v === null ? undefined : reqInt(body, key, opts);
}

const clone = (v) => (v === null || v === undefined ? v : structuredClone(v));

// ---------------------------------------------------------------------------

class Platform {
  constructor({ clock = () => new Date() } = {}) {
    this.clock = clock;
    this.seq = 0;
    this.events = [];

    this.subjects = new Map();
    this.members = new Map();
    this.projects = new Map();
    this.subscriptions = new Map();

    this.charges = new Map();
    this.invoices = new Map();
    this.requests = new Map();
    this.payments = new Map();
    this.receipts = new Map();
    this.refunds = new Map();

    this.migrations = new Map();
    this.acceptances = new Map(); // acceptId -> acceptance
    this.acceptIdempotency = new Map(); // `${acceptId}::${subscriptionId}` -> acceptance

    this._seed();
  }

  // -- 时钟 / 标识 ------------------------------------------------------------

  now() {
    const d = this.clock();
    return d instanceof Date ? d.toISOString() : new Date(d).toISOString();
  }

  at(value, label = 'asOf') {
    if (value === undefined || value === null || value === '') return this.now();
    if (typeof value !== 'string') throw bad(`${label} 必须是 ISO 时间字符串`);
    const t = Date.parse(value);
    if (Number.isNaN(t)) throw bad(`${label} 必须是合法的 ISO 时间字符串`);
    return new Date(t).toISOString();
  }

  nextId(prefix, width = 4) {
    this.seq += 1;
    this.idCounters = this.idCounters || new Map();
    const n = (this.idCounters.get(prefix) || 0) + 1;
    this.idCounters.set(prefix, n);
    return `${prefix}${String(n).padStart(width, '0')}`;
  }

  log(action, data) {
    this.events.push({ at: this.now(), action, ...data });
    if (this.events.length > 5000) this.events.splice(0, this.events.length - 5000);
  }

  // -- 种子数据 ---------------------------------------------------------------

  _seed() {
    const subject = (subjectId, name, kind) => {
      const s = { subjectId, name, kind, createdAt: this.now() };
      this.subjects.set(subjectId, s);
      return s;
    };
    this.subjOld = subject('subj_old', '原结算主体·公益基金会', 'ORIGINAL');
    this.subjNew = subject('subj_new', '新结算主体·区教育发展中心', 'SUCCESSOR');

    const member = (memberId, name) => {
      const m = { memberId, name, createdAt: this.now() };
      this.members.set(memberId, m);
      return m;
    };
    this.m1 = member('M001', '张明');
    this.m2 = member('M002', '李华');
    this.m3 = member('M003', '王芳');
    this.m4 = member('M004', '陈静');

    const project = (projectId, name, baseMonthly, baseAnnual) => {
      const p = {
        projectId,
        name,
        basePrices: { monthly: baseMonthly, annual: baseAnnual },
        prices: {},
        charges: [],
        fundingSubjectId: 'subj_old',
        createdAt: this.now(),
      };
      p.prices.subj_old = { monthly: baseMonthly, annual: baseAnnual, version: 1, updatedAt: this.now() };
      this.projects.set(projectId, p);
      return p;
    };
    this.pA = project('P-A', '公益课程 A 班', 20000, 200000);
    this.pB = project('P-B', '公益托管 B 项', 15000, 150000);

    const subscribe = (memberRec, projectRec, { cycle, startMonth, planId, autoRenew = false, noticeDays = 30 }) => {
      const sub = {
        subscriptionId: this.nextId('sub_', 3),
        memberId: memberRec.memberId,
        memberSnapshot: { memberId: memberRec.memberId, name: memberRec.name },
        projectId: projectRec.projectId,
        projectSnapshot: { projectId: projectRec.projectId, name: projectRec.name },
        cycle,
        startMonth,
        startDate: `${startMonth}-10`,
        planId,
        autoRenew,
        noticeDays,
        status: 'ACTIVE',
        // 计费主体：billingSubjectId 自 billingEffectiveFrom 起生效；null 表示沿用 previous
        billingSubjectId: projectRec.fundingSubjectId,
        previousBillingSubjectId: null,
        billingEffectiveFrom: null,
        migratedToSubjectId: null,
        migrations: [],
        createdAt: this.now(),
      };
      this.subscriptions.set(sub.subscriptionId, sub);
      return sub;
    };

    // M001：P-A 按月；M002：P-A 按年；M003：P-B 按月（不迁移）；M004：P-A 按月（不迁移）
    this.s1 = subscribe(this.m1, this.pA, { cycle: 'monthly', startMonth: '2026-09', planId: 'PLAN-A-M', autoRenew: true });
    this.s2 = subscribe(this.m2, this.pA, { cycle: 'annual', startMonth: '2026-09', planId: 'PLAN-A-Y' });
    this.s3 = subscribe(this.m3, this.pB, { cycle: 'monthly', startMonth: '2026-10', planId: 'PLAN-B-M', noticeDays: 15 });
    this.s4 = subscribe(this.m4, this.pA, { cycle: 'monthly', startMonth: '2026-10', planId: 'PLAN-A-M' });

    // 初始已开出的付款请求（均未支付）：用于验证“迁移前已开出的请求仍归原主体”
    this.seededChargeIds = {
      M001: this._seedCharge(this.s1, { period: '2026-09', amount: 20000 }).chargeId,
      M002: this._seedCharge(this.s2, { annualFrom: '2026-09', amount: 200000 }).chargeId,
      M003: this._seedCharge(this.s3, { period: '2026-10', amount: 15000 }).chargeId,
      M004: this._seedCharge(this.s4, { period: '2026-10', amount: 20000 }).chargeId,
    };
  }

  _seedCharge(sub, { period = null, annualFrom = null, amount }) {
    const project = this.projects.get(sub.projectId);
    const coverage = annualFrom
      ? { from: annualFrom, to: `${Number(annualFrom.slice(0, 4)) + 1}-${annualFrom.slice(5, 7)}` }
      : { from: period, to: period };
    const charge = this._newCharge({
      sub,
      project,
      subjectId: project.fundingSubjectId,
      amount,
      coverage,
      kind: annualFrom ? KIND_ANNUAL : KIND_INSTALLMENT,
      period,
    });
    this._issueInvoice(charge);
    return charge;
  }

  // -- 基础查询 ---------------------------------------------------------------

  getProject(id) {
    const p = this.projects.get(id);
    if (!p) throw notFound(`收费项目不存在: ${id}`);
    return p;
  }

  getSubscription(id) {
    const s = this.subscriptions.get(id);
    if (!s) throw notFound(`成员订阅不存在: ${id}`);
    return s;
  }

  getCharge(id) {
    const c = this.charges.get(id);
    if (!c) throw notFound(`账款不存在: ${id}`);
    return c;
  }

  getSubject(id) {
    const s = this.subjects.get(id);
    if (!s) throw notFound(`结算主体不存在: ${id}`);
    return s;
  }

  effectiveSubjectId(project) {
    return project.fundingSubjectId || 'subj_old';
  }

  _activeMigrationForSubscription(subscriptionId) {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) return null;
    const candidates = sub.migrations
      .map((ref) => this.migrations.get(ref.migrationId))
      .filter((mig) => mig && mig.status === 'ACTIVE');
    if (!candidates.length) return null;
    candidates.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    return candidates[0];
  }

  /**
   * 出账主体按“订阅 + 期间”判定（迁移以订阅为粒度，项目内未被列出的成员不受影响）：
   *  - 订阅设定主体自 billingEffectiveFrom 起切换，期间 >= 生效月 → 新主体；
   *  - 期间早于生效月 → 原主体（迁移不追溯既往期间）。
   */
  subjectIdForBilling(sub, project, coverage) {
    if (sub.billingEffectiveFrom) {
      return coverage.from >= sub.billingEffectiveFrom
        ? sub.billingSubjectId
        : (sub.previousBillingSubjectId || sub.billingSubjectId);
    }
    return sub.billingSubjectId || this.effectiveSubjectId(project);
  }

  subjectSnapshot(subjectId) {
    const s = this.subjects.get(subjectId);
    return { subjectId, name: s ? s.name : subjectId };
  }

  priceFor(project, subjectId, cycle) {
    const entry = project.prices[subjectId] || project.prices.subj_old || {
      monthly: project.basePrices.monthly,
      annual: project.basePrices.annual,
      version: 1,
    };
    return cycle === 'annual' ? entry.annual : entry.monthly;
  }

  ensurePrice(project, subjectId) {
    if (!project.prices[subjectId]) {
      const base = project.prices.subj_old || {
        monthly: project.basePrices.monthly,
        annual: project.basePrices.annual,
        version: 1,
      };
      project.prices[subjectId] = { ...base, updatedAt: this.now() };
    }
    return project.prices[subjectId];
  }

  // -- 账款 / 账单 / 付款请求 ---------------------------------------------------

  _newCharge({ sub, project, subjectId, amount, coverage, kind, period = null }) {
    const chargeId = this.nextId('charge_', 5);
    const charge = {
      chargeId,
      memberId: sub.memberId,
      projectId: sub.projectId,
      subscriptionId: sub.subscriptionId,
      kind,
      period,
      coverage: { ...coverage },
      amount,
      listAmount: amount,
      acceptedAmount: null,
      acceptedAt: null,
      acceptId: null,
      fundingSubjectId: subjectId,
      fundingSubjectSnapshot: this.subjectSnapshot(subjectId),
      status: ST_PENDING,
      invoiceId: null,
      paymentRequestId: null,
      migrationId: null,
      idempotencyKey: null,
      paidAmount: 0,
      paidAt: null,
      paymentId: null,
      refundId: null,
      refundedAmount: 0,
      refundedAt: null,
      createdAt: this.now(),
      _seq: ++this.seq,
    };
    this.charges.set(chargeId, charge);
    project.charges.push(chargeId);
    return charge;
  }

  _issueInvoice(charge, { dueDate = null, extra = {} } = {}) {
    const invoiceId = this.nextId('inv_', 5);
    const due = dueDate || charge.dueDate || this._defaultDueDate(charge);
    const invoice = {
      invoiceId,
      memberId: charge.memberId,
      memberSnapshot: this.members.get(charge.memberId),
      payeeSubjectId: charge.fundingSubjectId,
      payeeSubjectSnapshot: charge.fundingSubjectSnapshot,
      chargeIds: [charge.chargeId],
      totalAmount: charge.amount,
      acceptedAmount: charge.acceptedAmount,
      dueDate: due,
      issuedAt: this.now(),
      status: 'ISSUED',
      paymentRequestId: null,
      note: null,
      ...extra,
    };
    const requestId = this.nextId('pr_', 5);
    const request = {
      requestId,
      invoiceId,
      memberId: charge.memberId,
      subjectId: charge.fundingSubjectId,
      subjectSnapshot: charge.fundingSubjectSnapshot,
      chargeIds: [charge.chargeId],
      amount: charge.amount,
      paidAmount: 0,
      status: 'OPEN',
      issuedAt: invoice.issuedAt,
      dueDate: due,
      paymentId: null,
      paidAt: null,
    };
    this.invoices.set(invoiceId, invoice);
    this.requests.set(requestId, request);
    charge.invoiceId = invoiceId;
    charge.paymentRequestId = requestId;
    charge.invoicedAt = invoice.issuedAt;
    charge.dueDate = due;
    invoice.paymentRequestId = requestId;
    this.log('invoice.issued', {
      invoiceId, requestId, chargeId: charge.chargeId,
      subjectId: charge.fundingSubjectId, amount: charge.amount,
    });
    return invoice;
  }

  _defaultDueDate(charge) {
    // 服务端日期 + 15 天作为缺省到期日（仅展示用）
    const t = Date.parse(this.now()) + 15 * 86400000;
    return new Date(t).toISOString().slice(0, 10);
  }

  _outstanding(charge) {
    if (charge.status === ST_PAID || charge.status === ST_REFUNDED) return 0;
    if (charge.status === ST_PARTIAL) return charge.amount - charge.paidAmount;
    return charge.amount - charge.paidAmount;
  }

  _coveredPeriods(subscriptionId) {
    const set = new Set();
    for (const c of this.charges.values()) {
      if (c.subscriptionId !== subscriptionId) continue;
      set.add(c.coverage.from);
    }
    return set;
  }

  _nextPeriod(sub) {
    const covered = this._coveredPeriods(sub.subscriptionId);
    const [sy, sm] = sub.startMonth.split('-').map(Number);
    let idx = sy * 12 + (sm - 1);
    for (let i = 0; i < 600; i += 1) {
      const y = Math.floor(idx / 12);
      const m = (idx % 12) + 1;
      const p = `${y}-${String(m).padStart(2, '0')}`;
      if (!covered.has(p)) return p;
      idx += 1;
    }
    throw conflict('RENEWAL_EXHAUSTED', '找不到可续期的期间');
  }

  _nextAnnualCoverage(sub) {
    let latest = null;
    const monthOf = (d) => (d && /^\d{4}-\d{2}$/.test(d) ? d : null);
    for (const c of this.charges.values()) {
      if (c.subscriptionId !== sub.subscriptionId) continue;
      if (c.kind !== KIND_ANNUAL) continue;
      // 年度账期 [from, to)，其覆盖的最后一个月是 to 前一个月
      const lastMonth = this._monthBefore(c.coverage.to);
      if (!latest || lastMonth > latest) latest = lastMonth;
    }
    const from = latest ? this._monthAfter(latest) : sub.startMonth;
    return { from, to: `${Number(from.slice(0, 4)) + 1}-${from.slice(5, 7)}` };
  }

  _monthBefore(ym) {
    const [y, m] = ym.split('-').map(Number);
    return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
  }

  _monthAfter(ym) {
    const [y, m] = ym.split('-').map(Number);
    return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  }

  _assertCoverageFree(sub, coverage) {
    for (const c of this.charges.values()) {
      if (c.subscriptionId !== sub.subscriptionId) continue;
      // 期间按月粒度表达：单月账期 from === to，跨年账期 [from, to) 不含端点
      const singleMonth = coverage.from === coverage.to;
      const otherSingleMonth = c.coverage.from === c.coverage.to;
      let overlap;
      if (singleMonth && otherSingleMonth) {
        overlap = c.coverage.from === coverage.from;
      } else if (singleMonth) {
        overlap = c.coverage.from <= coverage.from && coverage.from < c.coverage.to;
      } else if (otherSingleMonth) {
        overlap = coverage.from <= c.coverage.from && c.coverage.from < coverage.to;
      } else {
        overlap = c.coverage.from < coverage.to && coverage.from < c.coverage.to;
      }
      if (!overlap) continue;
      if (c.acceptedAt) {
        throw conflict(
          'RENEWAL_ALREADY_ACCEPTED',
          `订阅 ${sub.subscriptionId} 的期间 ${coverage.from}~${coverage.to} 已有接受记录（${c.acceptId || c.chargeId}）`,
        );
      }
      throw conflict('DUPLICATE_CHARGE', `订阅 ${sub.subscriptionId} 的期间 ${coverage.from}~${coverage.to} 已出账（${c.chargeId}）`);
    }
  }

  // -- 出账 ------------------------------------------------------------------

  billProject(projectId, body = {}) {
    const project = this.getProject(projectId);
    const cycle = reqStr(body, 'cycle');
    if (cycle !== 'monthly' && cycle !== 'annual') throw bad('cycle 只能是 monthly 或 annual');
    const idempotencyKey = reqStr(body, 'idempotencyKey');
    const asOf = this.at(body.asOf);
    const version = optInt(body, 'version', { min: 1 }) || null;

    const prior = [...this.charges.values()].filter(
      (c) => c.idempotencyKey === idempotencyKey,
    );
    if (prior.length) {
      if (prior.some((c) => c.projectId !== projectId)) {
        throw conflict('IDEMPOTENCY_KEY_REUSED', '该幂等键已用于其他项目的出账');
      }
      return { replayed: true, chargeIds: prior.map((c) => c.chargeId) };
    }

    let subs;
    if (body.subscriptions !== undefined) {
      if (!Array.isArray(body.subscriptions) || body.subscriptions.length === 0) {
        throw bad('subscriptions 必须是非空数组（显式指定订阅）');
      }
      subs = body.subscriptions.map((raw) => {
        if (!raw || typeof raw !== 'object') throw bad('subscriptions 条目必须是 {subscriptionId} 对象');
        if (!isNonEmptyString(raw.subscriptionId)) {
          throw bad('必须按 subscriptionId 精确指定订阅，不接受姓名/名称等模糊匹配');
        }
        const sub = this.getSubscription(raw.subscriptionId);
        if (sub.projectId !== projectId) {
          throw bad(`订阅 ${sub.subscriptionId} 不属于项目 ${projectId}`);
        }
        return { sub, period: optStr(raw, 'period') };
      });
    } else {
      subs = [...this.subscriptions.values()]
        .filter((s) => s.projectId === projectId && s.status === 'ACTIVE')
        .map((sub) => ({ sub, period: null }));
      if (!subs.length) throw bad(`项目 ${projectId} 没有可出账的订阅`);
    }

    const coverageSet = new Set();
    const created = [];
    for (const { sub, period } of subs) {
      if (cycle === 'monthly' && sub.cycle !== 'monthly') {
        throw bad(`订阅 ${sub.subscriptionId} 为按年计费，不能按月度出账`);
      }
      let coverage;
      if (cycle === 'annual') {
        if (period !== undefined && period !== null && !/^\d{4}-\d{2}$/.test(period)) {
          throw bad('annual 的 period 应为 YYYY-MM');
        }
        coverage = period
          ? { from: period, to: this._monthAfter(`${Number(period.slice(0, 4)) + 1}-${period.slice(5, 7)}`) }
          : this._nextAnnualCoverage(sub);
      } else {
        let p = period;
        if (p === undefined || p === null) p = this._nextPeriod(sub);
        if (!/^\d{4}-\d{2}$/.test(p)) throw bad(`计费期应为 YYYY-MM，收到: ${p}`);
        if (p < sub.startMonth) throw bad(`计费期 ${p} 早于订阅生效月 ${sub.startMonth}`);
        coverage = { from: p, to: p };
      }
      const key = `${sub.subscriptionId}::${coverage.from}::${coverage.to}`;
      if (coverageSet.has(key)) throw bad(`同一请求内重复的订阅/期间: ${key}`);
      coverageSet.add(key);
      this._assertCoverageFree(sub, coverage);

      const subjectId = this.subjectIdForBilling(sub, project, coverage);
      const amount = this.priceFor(project, subjectId, cycle);
      const charge = this._newCharge({
        sub,
        project,
        subjectId,
        amount,
        coverage,
        kind: cycle === 'annual' ? KIND_ANNUAL : KIND_INSTALLMENT,
        period: cycle === 'annual' ? null : coverage.from,
      });
      charge.idempotencyKey = idempotencyKey;
      charge.billVersion = version;
      charge.createdAt = asOf > charge.createdAt ? asOf : charge.createdAt;
      this._issueInvoice(charge);
      created.push(charge);
    }

    this.log('billing.issued', {
      projectId, cycle,
      details: created.map((c) => ({ chargeId: c.chargeId, subjectId: c.fundingSubjectId })),
      idempotencyKey,
    });
    return { replayed: false, chargeIds: created.map((c) => c.chargeId) };
  }

  // -- 续期接受 ---------------------------------------------------------------

  /**
   * 续期接受。一次接受只对应“一个收费主体、一份承诺”（同一 acceptId 重试返回原答）。
   * 与迁移/撤回并发时按以下顺序唯一裁定主体，绝不会同时给出两份承诺：
   *  1) 期间早于迁移生效月 → 原主体（迁移不追溯）；
   *  2) 接受时刻早于迁移创建时刻 → 原主体（承诺已成立，之后迁移不改）；
   *  3) 否则 → 新主体（承诺自始即落在新主体，并随迁移冻结）。
   */
  acceptRenewal(subscriptionId, body = {}) {
    const sub = this.getSubscription(subscriptionId);
    const project = this.getProject(sub.projectId);
    const providedAcceptId = optStr(body, 'acceptId');
    const acceptId = providedAcceptId || this.nextId('REN-', 6);
    const asOf = this.at(body.asOf);

    // 幂等：同一 acceptId 在同一订阅上的重试，无论时钟/迁移状态如何变化都返回原答
    if (providedAcceptId) {
      const replayKey = `${providedAcceptId}::${subscriptionId}`;
      if (this.acceptIdempotency.has(replayKey)) {
        return { replayed: true, acceptance: this._presentAcceptance(this.acceptIdempotency.get(replayKey)) };
      }
      const sameId = this.acceptances.get(providedAcceptId);
      if (sameId && sameId.subscriptionId === subscriptionId) {
        this.acceptIdempotency.set(replayKey, sameId);
        return { replayed: true, acceptance: this._presentAcceptance(sameId) };
      }
      if (sameId) {
        throw conflict('ACCEPT_ID_REUSED', `接受号 ${providedAcceptId} 已用于其他订阅，不能复用`);
      }
    }

    const coverage = sub.cycle === 'annual'
      ? this._nextAnnualCoverage(sub)
      : (() => { const p = this._nextPeriod(sub); return { from: p, to: p }; })();

    const migration = this._activeMigrationForSubscription(subscriptionId);
    let subjectId;
    let basis;
    if (migration) {
      const effectiveFrom = migration.effectiveFrom;
      const acceptedBeforeMigration = asOf < migration.createdAt;
      if (coverage.from < effectiveFrom) {
        subjectId = migration.fromSubjectId;
        basis = 'PERIOD_BEFORE_EFFECTIVE_MONTH';
      } else if (acceptedBeforeMigration) {
        subjectId = migration.fromSubjectId;
        basis = 'ACCEPTED_BEFORE_MIGRATION';
      } else {
        this.ensurePrice(project, migration.toSubjectId);
        subjectId = migration.toSubjectId;
        basis = 'ACCEPTED_UNDER_MIGRATION';
      }
    } else {
      subjectId = this.subjectIdForBilling(sub, project, coverage);
      basis = 'STANDARD';
    }

    this._assertCoverageFree(sub, coverage);
    // 接受即锁定承诺金额：之后即使主体改价或迁移，开账仍按此金额
    const amount = this.priceFor(project, subjectId, sub.cycle);
    const charge = this._newCharge({
      sub,
      project,
      subjectId,
      amount,
      coverage,
      kind: sub.cycle === 'annual' ? KIND_ANNUAL : KIND_INSTALLMENT,
      period: sub.cycle === 'annual' ? null : coverage.from,
    });
    charge.acceptedAt = asOf;
    charge.acceptedAmount = amount;
    charge.acceptId = acceptId;

    const acceptance = {
      acceptId,
      subscriptionId,
      memberId: sub.memberId,
      projectId: sub.projectId,
      subjectId,
      subjectSnapshot: this.subjectSnapshot(subjectId),
      amount,
      coverage: { ...coverage },
      acceptedAt: asOf,
      createdAt: this.now(),
      basis,
      amountLocked: true,
      migrationId: migration ? migration.migrationId : null,
      chargeId: charge.chargeId,
      status: 'ACCEPTED_PENDING_INVOICE',
      invoiceId: null,
      frozen: basis === 'ACCEPTED_UNDER_MIGRATION',
    };
    this.acceptances.set(acceptId, acceptance);
    this.acceptIdempotency.set(`${acceptId}::${subscriptionId}`, acceptance);
    if (migration) {
      if (basis === 'ACCEPTED_BEFORE_MIGRATION') {
        migration.renewalsRetainedByOldSubject.push({
          acceptId, subscriptionId, amount, coverage: { ...coverage },
          subjectId, acceptedAt: asOf, reason: 'ACCEPTED_BEFORE_MIGRATION',
        });
      } else if (basis === 'ACCEPTED_UNDER_MIGRATION') {
        migration.renewalsForwardedToNewSubject.push({
          acceptId, subscriptionId, amount, coverage: { ...coverage },
          subjectId, acceptedAt: asOf, frozenInSubjectId: subjectId,
        });
      }
    }
    this.log('renewal.accepted', { acceptId, subscriptionId, subjectId, amount, coverage, basis });
    return { replayed: false, acceptance: this._presentAcceptance(acceptance) };
  }

  billAcceptance(acceptId, body = {}) {
    const acceptance = this.acceptances.get(acceptId);
    if (!acceptance) throw notFound(`续期接受记录不存在: ${acceptId}`);
    const charge = this.getCharge(acceptance.chargeId);
    const requested = optInt(body, 'amount');
    if (requested !== undefined && requested !== acceptance.amount) {
      throw conflict('ACCEPTED_AMOUNT_LOCKED', `接受金额已锁定为 ${acceptance.amount} 分，不能按 ${requested} 分开账`);
    }
    if (acceptance.status !== 'ACCEPTED_PENDING_INVOICE') {
      return {
        replayed: true,
        acceptance: this._presentAcceptance(acceptance),
        invoice: this.presentInvoice(this.invoices.get(charge.invoiceId)),
      };
    }
    // 期间/金额以接受时的承诺为准；主体也以承诺主体为准（即使迁移已被撤回）
    charge.amount = acceptance.amount;
    charge.listAmount = acceptance.amount;
    charge.fundingSubjectId = acceptance.subjectId;
    charge.fundingSubjectSnapshot = acceptance.subjectSnapshot;
    this._issueInvoice(charge, {
      extra: {
        acceptedAmount: acceptance.amount,
        acceptedAt: acceptance.acceptedAt,
        note: '按接受时承诺金额、由承诺主体开账',
      },
    });
    acceptance.status = 'INVOICED';
    acceptance.invoiceId = charge.invoiceId;
    acceptance.invoicedAt = charge.invoicedAt;
    this.log('renewal.invoiced', {
      acceptId, chargeId: charge.chargeId, subjectId: charge.fundingSubjectId, amount: charge.amount,
    });
    return {
      replayed: false,
      acceptance: this._presentAcceptance(acceptance),
      invoice: this.presentInvoice(this.invoices.get(charge.invoiceId)),
    };
  }

  // -- 迁移 ------------------------------------------------------------------

  createMigration(body = {}) {
    const idempotencyKey = optStr(body, 'idempotencyKey');
    if (idempotencyKey) {
      const existing = [...this.migrations.values()].find((m) => m.idempotencyKey === idempotencyKey);
      if (existing) {
        // 幂等重放优先于状态校验：返回首次创建的迁移，不因后续状态变化而失败
        return { replayed: true, migration: this.presentMigration(existing) };
      }
    }
    const plan = this._validateMigration(body);

    const createdAt = this.at(body.asOf, 'asOf');
    const migrationId = this.nextId('mig_', 3);
    const requestsIssuedBeforeMigration = [];
    for (const req of this.requests.values()) {
      const inScope = req.chargeIds.some((cid) => {
        const c = this.charges.get(cid);
        // 迁移前开出的付款请求：只要其覆盖期间与迁移生效后有关，就归属开出主体
        return c && plan.subscriptionIds.includes(c.subscriptionId) &&
          c.coverage.to > plan.effectiveFrom &&
          c.invoiceId !== null && c.invoicedAt !== null;
      });
      if (inScope) {
        requestsIssuedBeforeMigration.push({
          requestId: req.requestId,
          chargeId: req.chargeIds[0],
          subjectId: req.subjectId,
          amount: req.amount,
          status: req.status,
          remainsWithSubjectId: req.subjectId,
        });
      }
    }

    const retained = [];
    for (const a of this.acceptances.values()) {
      if (!plan.subscriptionIds.includes(a.subscriptionId)) continue;
      if (a.acceptedAt >= createdAt) continue;
      if (a.coverage.from < plan.effectiveFrom) continue;
      retained.push({
        acceptId: a.acceptId, subscriptionId: a.subscriptionId, amount: a.amount,
        coverage: clone(a.coverage), subjectId: a.subjectId,
        acceptedAt: a.acceptedAt, reason: 'ACCEPTED_BEFORE_MIGRATION',
      });
    }

    const migration = {
      migrationId,
      fromSubjectId: plan.fromSubjectId,
      toSubjectId: plan.toSubjectId,
      fromSubjectSnapshot: this.subjectSnapshot(plan.fromSubjectId),
      toSubjectSnapshot: this.subjectSnapshot(plan.toSubjectId),
      effectiveFrom: plan.effectiveFrom,
      effectiveDate: `${plan.effectiveFrom}-01`,
      projects: plan.projects.map((p) => ({
        projectId: p.projectId,
        projectSnapshot: { projectId: p.projectId, name: p.name },
        fundingSubjectBefore: p.fundingSubjectId,
      })),
      subscriptions: plan.subscriptions.map((s) => ({
        subscriptionId: s.subscriptionId,
        memberId: s.memberId,
        memberSnapshot: s.memberSnapshot,
        projectId: s.projectId,
        projectSnapshot: s.projectSnapshot,
        cycle: s.cycle,
        startMonth: s.startMonth,
      })),
      status: 'ACTIVE',
      isInheritance: true,
      createdAt,
      idempotencyKey: idempotencyKey || null,
      requestedBy: optStr(body, 'requestedBy') || 'admin',
      renewalsRetainedByOldSubject: retained,
      renewalsForwardedToNewSubject: [],
      requestsIssuedBeforeMigration,
      revokedAt: null,
      revocation: null,
    };

    for (const p of plan.projects) {
      this.ensurePrice(p, plan.toSubjectId);
    }
    for (const s of plan.subscriptions) {
      s.migrations.push({
        migrationId, fromSubjectId: plan.fromSubjectId, toSubjectId: plan.toSubjectId,
        effectiveFrom: plan.effectiveFrom, status: 'ACTIVE', createdAt,
      });
      // 以订阅为粒度切换计费主体（同项目未列出的成员不受影响）
      s.previousBillingSubjectId = s.billingSubjectId || this.effectiveSubjectId(this.getProject(s.projectId));
      s.billingSubjectId = plan.toSubjectId;
      s.billingEffectiveFrom = plan.effectiveFrom;
      s.migratedToSubjectId = plan.toSubjectId;
      s.migrationEffectiveFrom = plan.effectiveFrom;
    }
    this.migrations.set(migrationId, migration);
    this.log('migration.created', {
      migrationId, fromSubjectId: plan.fromSubjectId, toSubjectId: plan.toSubjectId,
      effectiveFrom: plan.effectiveFrom, subscriptions: plan.subscriptionIds,
    });
    return { replayed: false, migration: this.presentMigration(migration) };
  }

  _validateMigration(body) {
    const fromSubjectId = reqStr(body, 'fromSubjectId');
    const toSubjectId = reqStr(body, 'toSubjectId');
    this.getSubject(fromSubjectId);
    this.getSubject(toSubjectId);
    if (fromSubjectId === toSubjectId) throw bad('迁出与迁入主体不能相同');
    const effectiveFrom = reqStr(body, 'effectiveFrom');
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(effectiveFrom)) throw bad('effectiveFrom 必须是 YYYY-MM 格式的生效月');

    if (body.projectNames !== undefined || body.memberNames !== undefined) {
      throw bad('不支持按名称迁移；必须显式提供 projectId 与 subscriptionId');
    }
    if (!Array.isArray(body.projects) || body.projects.length === 0) {
      throw bad('必须显式列出要迁移的项目（projects: [{projectId}]）');
    }
    if (!Array.isArray(body.subscriptions) || body.subscriptions.length === 0) {
      throw bad('必须显式列出要迁移的成员订阅（subscriptions: [{subscriptionId}]）');
    }

    const seenProjects = new Set();
    const projects = body.projects.map((raw) => {
      if (!raw || typeof raw !== 'object') throw bad('projects 条目必须是 {projectId} 对象');
      if (raw.name !== undefined && raw.projectId === undefined) {
        throw bad('不允许按项目名称迁移，必须给出精确的 projectId');
      }
      if (!isNonEmptyString(raw.projectId)) throw bad('projects 条目缺少 projectId');
      if (seenProjects.has(raw.projectId)) throw bad(`重复的项目: ${raw.projectId}`);
      seenProjects.add(raw.projectId);
      const p = this.getProject(raw.projectId);
      // 从原主体迁出时，项目下须仍有由该主体结算的订阅；从新主体迁出则须仍有由新主体结算的订阅
      const hasFromSubject = [...this.subscriptions.values()].some(
        (sub) => sub.projectId === p.projectId && (sub.billingSubjectId || this.effectiveSubjectId(p)) === fromSubjectId,
      );
      if (!hasFromSubject) {
        throw conflict('INVALID_MIGRATION', `项目 ${p.projectId} 下没有由 ${fromSubjectId} 结算的成员订阅`);
      }
      return p;
    });

    const projectIds = new Set(projects.map((p) => p.projectId));
    const seenSubs = new Set();
    const subscriptions = body.subscriptions.map((raw) => {
      if (!raw || typeof raw !== 'object') throw bad('subscriptions 条目必须是 {subscriptionId} 对象');
      if ((raw.memberName !== undefined || raw.projectName !== undefined) && raw.subscriptionId === undefined) {
        throw bad('不允许按成员/项目名称迁移，必须给出精确的 subscriptionId');
      }
      if (!isNonEmptyString(raw.subscriptionId)) throw bad('subscriptions 条目缺少 subscriptionId');
      const sub = this.getSubscription(raw.subscriptionId);
      if (seenSubs.has(sub.subscriptionId)) throw bad(`重复的订阅: ${sub.subscriptionId}`);
      seenSubs.add(sub.subscriptionId);
      if (!projectIds.has(sub.projectId)) {
        throw bad(`订阅 ${sub.subscriptionId} 所属项目 ${sub.projectId} 未被列出，不能迁移`);
      }
      const project = this.getProject(sub.projectId);
      const subSubject = sub.billingSubjectId || this.effectiveSubjectId(project);
      if (subSubject !== fromSubjectId) {
        throw bad(`订阅 ${sub.subscriptionId} 当前由 ${subSubject} 结算，不是 ${fromSubjectId}`);
      }
      return sub;
    });

    // 同一订阅不能同时处于两个生效迁移中（重复请求请使用 idempotencyKey）
    for (const sub of subscriptions) {
      const active = sub.migrations.filter((mig) => mig.status === 'ACTIVE');
      if (active.length) {
        throw conflict('DUPLICATE_MIGRATION', `订阅 ${sub.subscriptionId} 已处于生效迁移 ${active[0].migrationId} 中，请先撤回`);
      }
    }

    return {
      fromSubjectId,
      toSubjectId,
      effectiveFrom,
      projects,
      subscriptions,
      subscriptionIds: subscriptions.map((s) => s.subscriptionId),
    };
  }

  revokeMigration(migrationId, body = {}) {
    const m = this.migrations.get(migrationId);
    if (!m) throw notFound(`迁移不存在: ${migrationId}`);
    if (m.status === 'REVOKED') {
      return { replayed: true, migration: this.presentMigration(m) };
    }
    const revokedAt = this.at(body.asOf, 'asOf');
    const reason = optStr(body, 'reason') || null;

    const returnedFutureBillingRights = [];
    const retainedAcceptances = [];
    for (const s of m.subscriptions) {
      const sub = this.subscriptions.get(s.subscriptionId);
      if (sub) {
        // 已开出的账款/付款请求各自带着开出时的主体，不回滚；此处只交回“未来收费权”
        // —— 未开账、且尚未被接受的未来期间，其收费权随订阅回到原主体
        const pendingCharges = [...this.charges.values()]
          .filter((c) => c.subscriptionId === sub.subscriptionId &&
            c.coverage.to > m.effectiveFrom &&
            c.invoiceId === null && c.acceptedAt === null)
          .map((c) => ({ chargeId: c.chargeId, coverage: clone(c.coverage), amount: c.amount }));
        sub.migrations = sub.migrations.map((x) => (x.migrationId === migrationId ? { ...x, status: 'REVOKED' } : x));
        sub.billingSubjectId = m.fromSubjectId;
        sub.previousBillingSubjectId = null;
        sub.billingEffectiveFrom = null;
        sub.migratedToSubjectId = null;
        sub.migrationEffectiveFrom = null;
        returnedFutureBillingRights.push({
          subscriptionId: sub.subscriptionId,
          memberId: sub.memberId,
          projectId: sub.projectId,
          fromEffectiveMonth: m.effectiveFrom,
          billingSubjectId: m.fromSubjectId,
          unacceptedFutureCharges: pendingCharges,
          note: '仅交回尚未接受金额的未来收费权',
        });
      }
      for (const a of this.acceptances.values()) {
        if (a.subscriptionId !== s.subscriptionId) continue;
        if (a.migrationId !== migrationId) continue;
        if (a.subjectId !== m.toSubjectId) continue;
        retainedAcceptances.push({
          acceptId: a.acceptId,
          subscriptionId: a.subscriptionId,
          amount: a.amount,
          coverage: clone(a.coverage),
          subjectId: a.subjectId,
          status: a.status,
          note: '新主体已接受并冻结的续期留在新主体',
        });
      }
    }

    // 已开出的付款请求保持原开出主体，这里不做任何改写
    m.status = 'REVOKED';
    m.revokedAt = revokedAt;
    m.revocation = {
      reason,
      returnedFutureBillingRights,
      retainedAcceptances,
      retainedChargeIds: retainedAcceptances.map((r) => this.acceptances.get(r.acceptId).chargeId),
      note: '撤回只交回尚未接受金额的未来收费权；已接受并冻结的续期留在新主体；已开出的付款请求仍属开出主体。',
    };
    this.log('migration.revoked', { migrationId, revokedAt });
    return { replayed: false, migration: this.presentMigration(m) };
  }

  // -- 支付 / 退款 ------------------------------------------------------------

  payCharge(chargeId, body = {}) {
    const charge = this.getCharge(chargeId);
    const externalRef = reqStr(body, 'externalRef');
    const existing = [...this.payments.values()].find((p) => p.externalRef === externalRef);
    if (existing) {
      if (existing.chargeId !== chargeId) throw conflict('PAYMENT_REF_REUSED', '该外部流水号已用于其他账款');
      return { replayed: true, payment: clone(existing), charge: this.presentCharge(charge) };
    }
    if (charge.status === ST_PAID) throw conflict('CHARGE_ALREADY_PAID', '该账款已全额支付');
    if (charge.status === ST_REFUNDED) throw conflict('CHARGE_REFUNDED', '该账款已退款');
    if (charge.status === ST_PARTIAL) throw conflict('CHARGE_ALREADY_PARTIALLY_PAID', '暂不支持部分支付，请一次性支付应缴金额');

    const amount = optInt(body, 'amount') ?? charge.amount;
    if (amount !== charge.amount) {
      throw bad(`模拟支付需结清应缴金额 ${charge.amount} 分，收到 ${amount} 分`);
    }
    const channel = reqStr(body, 'channel');
    const paidAt = this.at(body.paidAt, 'paidAt');
    const subjectId = charge.fundingSubjectId;
    const subject = this.subjectSnapshot(subjectId);

    const paymentId = this.nextId('pay_', 5);
    const receiptId = this.nextId('rcpt_', 5);
    const payment = {
      paymentId,
      externalRef,
      chargeId,
      chargeIds: [chargeId],
      invoiceId: charge.invoiceId,
      requestId: charge.paymentRequestId,
      memberId: charge.memberId,
      amount,
      channel,
      paidAt,
      receivedAt: this.now(),
      payeeSubjectId: subjectId,
      payeeSubjectSnapshot: subject,
      migrationIdAtPayment: charge.migrationId,
      note: charge.migrationId
        ? '迁移前已开出的付款请求，迁移后到账仍记原主体'
        : null,
      receipt: null,
    };
    const receipt = {
      receiptId,
      kind: 'PAYMENT',
      paymentId,
      requestId: charge.paymentRequestId,
      invoiceId: charge.invoiceId,
      chargeId,
      memberId: charge.memberId,
      subjectId,
      subjectSnapshot: subject,
      amount,
      channel,
      externalRef,
      paidAt,
      receivedAt: payment.receivedAt,
      issuedAt: payment.receivedAt,
    };
    payment.receipt = receipt;
    this.payments.set(paymentId, payment);
    this.receipts.set(receiptId, receipt);

    charge.paidAmount = amount;
    charge.paidAt = paidAt;
    charge.paymentId = paymentId;
    charge.paymentChannel = channel;
    charge.channelRef = externalRef;
    charge.status = ST_PAID;

    const request = this.requests.get(charge.paymentRequestId);
    if (request) {
      request.paidAmount = amount;
      request.status = 'PAID';
      request.paymentId = paymentId;
      request.paidAt = paidAt;
    }
    const invoice = this.invoices.get(charge.invoiceId);
    if (invoice) invoice.status = 'PAID';
    this.log('payment.received', {
      paymentId, chargeId, subjectId, amount, channel, externalRef,
    });
    return { replayed: false, payment: clone(payment), charge: this.presentCharge(charge) };
  }

  refundCharge(chargeId, body = {}) {
    const charge = this.getCharge(chargeId);
    if (charge.status !== ST_PAID) throw conflict('REFUND_NOT_ALLOWED', '只有已扣款的账款才能退款');
    if (charge.refundId) throw conflict('REFUND_NOT_ALLOWED', '该账款已退款');
    const amount = optInt(body, 'amount') ?? charge.paidAmount;
    if (amount <= 0 || amount > charge.paidAmount) throw bad(`退款金额必须在 1..${charge.paidAmount} 分之间`);

    // 退款只能回到原付款渠道：调用方若声明渠道，必须与原回执一致
    const requestedChannel = optStr(body, 'channel');
    if (requestedChannel && charge.paymentChannel && requestedChannel !== charge.paymentChannel) {
      throw conflict('REFUND_CHANNEL_MISMATCH', `必须使用原付款渠道 ${charge.paymentChannel} 退款，收到 ${requestedChannel}`);
    }
    const requestedRef = optStr(body, 'originalExternalRef');
    if (requestedRef && charge.channelRef && requestedRef !== charge.channelRef) {
      throw conflict('REFUND_RECEIPT_MISMATCH', `原渠道回执应为 ${charge.channelRef}，收到 ${requestedRef}`);
    }

    const payment = this.payments.get(charge.paymentId);
    if (!payment) throw conflict('NO_ORIGINAL_PAYMENT', '找不到原付款记录，无法退款');
    const originalReceipt = [...this.receipts.values()].find(
      (r) => r.kind === 'PAYMENT' && r.paymentId === payment.paymentId,
    );
    if (!originalReceipt) throw conflict('NO_ORIGINAL_RECEIPT', '缺少原付款渠道回执，不能退款');

    const subjectId = payment.payeeSubjectId; // 原收款主体，不是当前项目主体
    const subject = this.subjectSnapshot(subjectId);
    const refundId = `REF-${String(this.refunds.size + 1).padStart(4, '0')}`;
    const receiptId = this.nextId('rcpt_', 5);
    const requestedAt = this.now();
    const refundReceipt = {
      receiptId,
      kind: 'REFUND',
      refundId,
      paymentId: payment.paymentId,
      requestId: payment.requestId,
      invoiceId: payment.invoiceId,
      chargeId,
      memberId: charge.memberId,
      subjectId,
      subjectSnapshot: subject,
      amount,
      channel: originalReceipt.channel,
      originalChannel: originalReceipt.channel,
      originalExternalRef: originalReceipt.externalRef,
      originalReceiptId: originalReceipt.receiptId,
      externalRef: `${originalReceipt.externalRef}-REFUND-${refundId}`,
      issuedAt: requestedAt,
      note: '退款走原付款渠道回执；记在原收款主体名下，不冲抵新主体余额。',
    };
    const refund = {
      refundId,
      chargeId,
      paymentId: payment.paymentId,
      requestId: payment.requestId,
      invoiceId: payment.invoiceId,
      memberId: charge.memberId,
      amount,
      status: 'SUCCEEDED',
      subjectId,
      subjectSnapshot: subject,
      channel: refundReceipt.channel,
      originalReceipt: {
        receiptId: originalReceipt.receiptId,
        channel: originalReceipt.channel,
        externalRef: originalReceipt.externalRef,
        amount: originalReceipt.amount,
      },
      receipt: refundReceipt,
      createdAt: requestedAt,
      note: '已扣款退款必须以原付款渠道回执进行；不得记为新主体退款。',
    };
    this.refunds.set(refundId, refund);
    this.receipts.set(receiptId, refundReceipt);

    charge.refundId = refundId;
    charge.refundedAmount = amount;
    charge.refundedAt = requestedAt;
    charge.status = amount === charge.paidAmount ? ST_REFUNDED : ST_PARTIAL_REFUNDED;
    const invoice = this.invoices.get(charge.invoiceId);
    if (invoice) invoice.status = 'REFUNDED';
    this.log('refund.succeeded', { refundId, chargeId, subjectId, amount, channel: refund.channel });
    return { refund: clone(refund), receipt: clone(refundReceipt) };
  }

  // -- 定价 ------------------------------------------------------------------

  updatePricing(projectId, body = {}) {
    const project = this.getProject(projectId);
    const subjectId = reqStr(body, 'subjectId');
    this.getSubject(subjectId);
    const monthly = optInt(body, 'monthlyAmount');
    const annual = optInt(body, 'annualAmount');
    if (monthly === undefined && annual === undefined) {
      throw bad('至少提供一个价格字段：monthlyAmount 或 annualAmount（单位：分）');
    }
    const current = this.ensurePrice(project, subjectId);
    const next = {
      monthly: monthly !== undefined ? monthly : current.monthly,
      annual: annual !== undefined ? annual : current.annual,
      version: (current.version || 1) + 1,
      updatedAt: this.now(),
    };
    project.prices[subjectId] = next;
    this.log('pricing.updated', { projectId, subjectId, ...next });
    return {
      projectId,
      subjectId,
      monthlyAmount: next.monthly,
      annualAmount: next.annual,
      version: next.version,
      note: '按主体独立定价，只影响此后新开出的账款；已接受的续期按承诺金额锁定。',
    };
  }

  // -- 展示 ------------------------------------------------------------------

  presentCharge(charge) {
    return {
      chargeId: charge.chargeId,
      memberId: charge.memberId,
      memberSnapshot: this.members.get(charge.memberId),
      projectId: charge.projectId,
      subscriptionId: charge.subscriptionId,
      kind: charge.kind,
      period: charge.period,
      coverage: clone(charge.coverage),
      amount: charge.amount,
      listAmount: charge.listAmount,
      acceptedAmount: charge.acceptedAmount,
      acceptedAt: charge.acceptedAt,
      acceptId: charge.acceptId,
      payeeSubjectId: charge.fundingSubjectId,
      payeeSubjectSnapshot: charge.fundingSubjectSnapshot,
      status: charge.status,
      invoiceId: charge.invoiceId,
      paymentRequestId: charge.paymentRequestId,
      dueAmount: this._outstanding(charge),
      paidAmount: charge.paidAmount,
      paidAt: charge.paidAt,
      paymentId: charge.paymentId,
      refundId: charge.refundId,
      refundedAmount: charge.refundedAmount,
      migrationId: charge.migrationId,
      dueDate: charge.dueDate || null,
      createdAt: charge.createdAt,
      billingVersion: charge.billVersion || null,
    };
  }

  presentInvoice(invoice) {
    if (!invoice) return null;
    return {
      invoiceId: invoice.invoiceId,
      memberId: invoice.memberId,
      payeeSubjectId: invoice.payeeSubjectId,
      payeeSubjectSnapshot: invoice.payeeSubjectSnapshot,
      paymentRequestId: invoice.paymentRequestId,
      totalAmount: invoice.totalAmount,
      acceptedAmount: invoice.acceptedAmount ?? null,
      dueDate: invoice.dueDate,
      issuedAt: invoice.issuedAt,
      status: invoice.status,
      note: invoice.note || null,
      chargeIds: [...invoice.chargeIds],
    };
  }

  presentRequest(req) {
    return {
      requestId: req.requestId,
      invoiceId: req.invoiceId,
      memberId: req.memberId,
      subjectId: req.subjectId,
      subjectSnapshot: req.subjectSnapshot,
      amount: req.amount,
      paidAmount: req.paidAmount,
      status: req.status,
      chargeIds: [...req.chargeIds],
      issuedAt: req.issuedAt,
      dueDate: req.dueDate,
      paymentId: req.paymentId,
      note: '付款请求归属开出它的主体，后续到账不改变归属',
    };
  }

  _presentAcceptance(a) {
    return {
      acceptId: a.acceptId,
      subscriptionId: a.subscriptionId,
      memberId: a.memberId,
      projectId: a.projectId,
      subjectId: a.subjectId,
      subjectSnapshot: a.subjectSnapshot,
      amount: a.amount,
      coverage: clone(a.coverage),
      acceptedAt: a.acceptedAt,
      basis: a.basis,
      migrationId: a.migrationId,
      frozen: a.frozen,
      status: a.status,
      chargeId: a.chargeId,
      invoiceId: a.invoiceId,
      note: '一次接受只对应一个收费主体与一份承诺；同一 acceptId 重试返回本答复。',
    };
  }

  presentMigration(m) {
    return {
      migrationId: m.migrationId,
      status: m.status,
      isInheritance: m.isInheritance,
      fromSubjectId: m.fromSubjectId,
      toSubjectId: m.toSubjectId,
      fromSubjectSnapshot: m.fromSubjectSnapshot,
      toSubjectSnapshot: m.toSubjectSnapshot,
      effectiveFrom: m.effectiveFrom,
      effectiveDate: m.effectiveDate,
      projects: m.projects,
      subscriptions: m.subscriptions,
      renewalsRetainedByOldSubject: clone(m.renewalsRetainedByOldSubject),
      renewalsForwardedToNewSubject: clone(m.renewalsForwardedToNewSubject),
      requestsIssuedBeforeMigration: clone(m.requestsIssuedBeforeMigration),
      revokedAt: m.revokedAt,
      revocation: clone(m.revocation),
      requestedBy: m.requestedBy,
      createdAt: m.createdAt,
      note: '只继受显式列出的项目+订阅；迁移前开出的付款请求仍属原主体；不相关成员继续原合同。',
    };
  }

  ledger({ subjectId, projectId, memberId } = {}) {
    if (subjectId) this.getSubject(subjectId);
    const charges = [...this.charges.values()].filter(
      (c) => (!subjectId || c.fundingSubjectId === subjectId) &&
        (!projectId || c.projectId === projectId) &&
        (!memberId || c.memberId === memberId),
    );
    const receipts = [...this.receipts.values()].filter(
      (r) => (!subjectId || r.subjectId === subjectId) &&
        (!memberId || r.memberId === memberId),
    );
    const payments = [...this.payments.values()].filter(
      (p) => (!subjectId || p.payeeSubjectId === subjectId) && (!memberId || p.memberId === memberId),
    );
    const refunds = [...this.refunds.values()].filter(
      (r) => (!subjectId || r.subjectId === subjectId) && (!memberId || r.memberId === memberId),
    );
    const sum = (arr, f) => arr.reduce((acc, x) => acc + f(x), 0);
    const invoiced = charges.filter((c) => c.invoiceId !== null);
    return {
      subjectId: subjectId || null,
      charges: charges.map((c) => this.presentCharge(c)),
      paymentRequests: [...this.requests.values()]
        .filter((r) => (!subjectId || r.subjectId === subjectId) && (!memberId || r.memberId === memberId))
        .map((r) => this.presentRequest(r)),
      invoices: [...this.invoices.values()]
        .filter((i) => (!subjectId || i.payeeSubjectId === subjectId) && (!memberId || i.memberId === memberId))
        .map((i) => this.presentInvoice(i)),
      receipts: [...receipts],
      payments: payments.map((p) => clone(p)),
      refunds: refunds.map((r) => clone(r)),
      totals: {
        invoicedAmount: sum(invoiced, (c) => c.amount),
        paidAmount: sum(payments, (p) => p.amount),
        refundedAmount: sum(refunds, (r) => r.amount),
        outstandingAmount: sum(charges, (c) => this._outstanding(c)),
      },
    };
  }

  // -- 路由 ------------------------------------------------------------------

  handle(method, rawUrl, body = null) {
    const url = new URL(rawUrl, 'http://localhost');
    const path = url.pathname;
    const q = url.searchParams;
    const qs = (k) => (q.get(k) === null ? undefined : q.get(k));
    let m;

    if (method === 'GET' && path === '/api/health') {
      return { status: 200, body: { ok: true, now: this.now() } };
    }
    if (method === 'GET' && path === '/api/demo') {
      return { status: 200, body: this.demo() };
    }
    if (method === 'GET' && path === '/api/billing-subjects') {
      return { status: 200, body: { items: [...this.subjects.values()] } };
    }
    if (method === 'GET' && path === '/api/members') {
      return {
        status: 200,
        body: {
          items: [...this.members.values()].map((mm) => ({
            ...mm,
            subscriptions: [...this.subscriptions.values()]
              .filter((s) => s.memberId === mm.memberId)
              .map((s) => this._presentSubscription(s)),
          })),
        },
      };
    }
    if (method === 'GET' && path === '/api/projects') {
      return {
        status: 200,
        body: {
          items: [...this.projects.values()].map((p) => ({
            projectId: p.projectId,
            name: p.name,
            fundingSubjectId: this.effectiveSubjectId(p),
            prices: clone(p.prices),
            subscriptionIds: [...this.subscriptions.values()]
              .filter((s) => s.projectId === p.projectId)
              .map((s) => s.subscriptionId),
          })),
        },
      };
    }
    if (method === 'GET' && path === '/api/subscriptions') {
      const memberId = qs('memberId');
      const projectId = qs('projectId');
      return {
        status: 200,
        body: {
          items: [...this.subscriptions.values()]
            .filter((s) => (!memberId || s.memberId === memberId) && (!projectId || s.projectId === projectId))
            .map((s) => this._presentSubscription(s)),
        },
      };
    }
    if (method === 'GET' && path === '/api/acceptances') {
      const subscriptionId = qs('subscriptionId');
      return {
        status: 200,
        body: {
          items: [...this.acceptances.values()]
            .filter((a) => !subscriptionId || a.subscriptionId === subscriptionId)
            .map((a) => this._presentAcceptance(a)),
        },
      };
    }
    if (method === 'GET' && path === '/api/charges') {
      const items = [...this.charges.values()]
        .filter((c) => (!qs('projectId') || c.projectId === qs('projectId')) &&
          (!qs('memberId') || c.memberId === qs('memberId')) &&
          (!qs('subscriptionId') || c.subscriptionId === qs('subscriptionId')) &&
          (!qs('status') || c.status === qs('status')) &&
          (!qs('subjectId') || c.fundingSubjectId === qs('subjectId')))
        .sort((a, b) => a._seq - b._seq)
        .map((c) => this.presentCharge(c));
      return { status: 200, body: { items, total: items.reduce((x, c) => x + c.dueAmount, 0) } };
    }
    if (method === 'GET' && (m = path.match(/^\/api\/charges\/([^/]+)$/))) {
      const c = this.getCharge(decodeURIComponent(m[1]));
      return {
        status: 200,
        body: {
          ...this.presentCharge(c),
          acceptances: [...this.acceptances.values()].filter((a) => a.chargeId === c.chargeId).map((a) => this._presentAcceptance(a)),
        },
      };
    }
    if (method === 'GET' && path === '/api/invoices') {
      return {
        status: 200,
        body: {
          items: [...this.invoices.values()]
            .filter((i) => !qs('memberId') || i.memberId === qs('memberId'))
            .map((i) => this.presentInvoice(i)),
        },
      };
    }
    if (method === 'GET' && (m = path.match(/^\/api\/invoices\/([^/]+)$/))) {
      const inv = this.invoices.get(decodeURIComponent(m[1]));
      if (!inv) throw notFound(`账单不存在: ${m[1]}`);
      return { status: 200, body: this.presentInvoice(inv) };
    }
    if (method === 'GET' && path === '/api/payment-requests') {
      return {
        status: 200,
        body: {
          items: [...this.requests.values()]
            .filter((r) => (!qs('memberId') || r.memberId === qs('memberId')) &&
              (!qs('subjectId') || r.subjectId === qs('subjectId')) &&
              (!qs('status') || r.status === qs('status')))
            .map((r) => this.presentRequest(r)),
        },
      };
    }
    if (method === 'GET' && (m = path.match(/^\/api\/payment-requests\/([^/]+)$/))) {
      const req = this.requests.get(decodeURIComponent(m[1]));
      if (!req) throw notFound(`付款请求不存在: ${m[1]}`);
      return { status: 200, body: this.presentRequest(req) };
    }
    if (method === 'GET' && path === '/api/payments') {
      return {
        status: 200,
        body: {
          items: [...this.payments.values()]
            .filter((p) => (!qs('chargeId') || p.chargeId === qs('chargeId')) &&
              (!qs('subjectId') || p.payeeSubjectId === qs('subjectId')))
            .map((p) => clone(p)),
        },
      };
    }
    if (method === 'GET' && (m = path.match(/^\/api\/payments\/([^/]+)$/))) {
      const p = this.payments.get(decodeURIComponent(m[1]));
      if (!p) throw notFound(`支付记录不存在: ${m[1]}`);
      return { status: 200, body: clone(p) };
    }
    if (method === 'GET' && path === '/api/receipts') {
      return {
        status: 200,
        body: {
          items: [...this.receipts.values()].filter((r) =>
            (!qs('kind') || r.kind === qs('kind')) &&
            (!qs('subjectId') || r.subjectId === qs('subjectId')) &&
            (!qs('chargeId') || r.chargeId === qs('chargeId')) &&
            (!qs('paymentId') || r.paymentId === qs('paymentId'))),
        },
      };
    }
    if (method === 'GET' && (m = path.match(/^\/api\/receipts\/([^/]+)$/))) {
      const r = this.receipts.get(decodeURIComponent(m[1]));
      if (!r) throw notFound(`回执不存在: ${m[1]}`);
      return { status: 200, body: r };
    }
    if (method === 'GET' && path === '/api/refunds') {
      return {
        status: 200,
        body: {
          items: [...this.refunds.values()].filter((r) =>
            (!qs('subjectId') || r.subjectId === qs('subjectId')) &&
            (!qs('chargeId') || r.chargeId === qs('chargeId'))),
        },
      };
    }
    if (method === 'GET' && (m = path.match(/^\/api\/refunds\/([^/]+)$/))) {
      const r = this.refunds.get(decodeURIComponent(m[1]));
      if (!r) throw notFound(`退款记录不存在: ${m[1]}`);
      return { status: 200, body: r };
    }
    if (method === 'GET' && path === '/api/ledger') {
      return {
        status: 200,
        body: this.ledger({ subjectId: qs('subjectId'), projectId: qs('projectId'), memberId: qs('memberId') }),
      };
    }
    if (method === 'GET' && path === '/api/migrations') {
      return { status: 200, body: { items: [...this.migrations.values()].map((x) => this.presentMigration(x)) } };
    }
    if (method === 'GET' && (m = path.match(/^\/api\/migrations\/([^/]+)$/))) {
      const mig = this.migrations.get(decodeURIComponent(m[1]));
      if (!mig) throw notFound(`迁移不存在: ${m[1]}`);
      return { status: 200, body: this.presentMigration(mig) };
    }
    if (method === 'GET' && path === '/api/events') {
      return { status: 200, body: { items: this.events.slice(-200) } };
    }

    if (method === 'POST' && (m = path.match(/^\/api\/projects\/([^/]+)\/bill$/))) {
      const out = this.billProject(decodeURIComponent(m[1]), body || {});
      if (out.replayed) {
        return { status: 200, body: { replayed: true, charges: out.chargeIds.map((id) => this.presentCharge(this.charges.get(id))) } };
      }
      const charges = out.chargeIds.map((id) => this.presentCharge(this.charges.get(id)));
      return {
        status: 201,
        body: {
          replayed: false,
          charges,
          invoice: this.presentInvoice(this.invoices.get(this.charges.get(out.chargeIds[0]).invoiceId)),
          summary: {
            count: charges.length,
            totalAmount: charges.reduce((a, c) => a + c.amount, 0),
            subjectIds: [...new Set(charges.map((c) => c.payeeSubjectId))],
          },
        },
      };
    }
    if (method === 'PATCH' && (m = path.match(/^\/api\/projects\/([^/]+)\/pricing$/))) {
      return { status: 200, body: this.updatePricing(decodeURIComponent(m[1]), body || {}) };
    }
    if (method === 'POST' && (m = path.match(/^\/api\/subscriptions\/([^/]+)\/renewal\/accept$/))) {
      const out = this.acceptRenewal(decodeURIComponent(m[1]), body || {});
      return { status: out.replayed ? 200 : 201, body: { replayed: out.replayed, ...out.acceptance } };
    }
    if (method === 'POST' && (m = path.match(/^\/api\/acceptances\/([^/]+)\/bill$/))) {
      return { status: 200, body: this.billAcceptance(decodeURIComponent(m[1]), body || {}) };
    }
    if (method === 'POST' && (m = path.match(/^\/api\/charges\/([^/]+)\/pay$/))) {
      const out = this.payCharge(decodeURIComponent(m[1]), body || {});
      return { status: 200, body: out };
    }
    if (method === 'POST' && (m = path.match(/^\/api\/charges\/([^/]+)\/refund$/))) {
      return { status: 200, body: this.refundCharge(decodeURIComponent(m[1]), body || {}) };
    }
    if (method === 'POST' && path === '/api/migrations') {
      const out = this.createMigration(body || {});
      return { status: out.replayed ? 200 : 201, body: { replayed: out.replayed, ...out.migration } };
    }
    if (method === 'POST' && (m = path.match(/^\/api\/migrations\/([^/]+)\/revoke$/))) {
      const out = this.revokeMigration(decodeURIComponent(m[1]), body || {});
      return { status: 200, body: { replayed: out.replayed, ...out.migration } };
    }

    throw notFound(`未知接口: ${method} ${path}`);
  }

  _presentSubscription(s) {
    return {
      subscriptionId: s.subscriptionId,
      memberId: s.memberId,
      memberSnapshot: s.memberSnapshot,
      projectId: s.projectId,
      projectSnapshot: s.projectSnapshot,
      cycle: s.cycle,
      startMonth: s.startMonth,
      planId: s.planId,
      autoRenew: s.autoRenew,
      noticeDays: s.noticeDays,
      status: s.status,
      billingSubjectId: s.billingSubjectId,
      previousBillingSubjectId: s.previousBillingSubjectId,
      billingEffectiveFrom: s.billingEffectiveFrom,
      migratedToSubjectId: s.migratedToSubjectId,
      migrationEffectiveFrom: s.migrationEffectiveFrom,
    };
  }

  demo() {
    return {
      description: '公益服务平台模拟环境：续期接受、主体迁移、账款与回执查询。金额单位为分。',
      subjects: [...this.subjects.values()],
      demoMembers: [
        { memberId: 'M001', name: '张明', subscriptionId: this.s1.subscriptionId, projectId: 'P-A', note: 'P-A 按月；迁移成员，演示续期并发/撤回' },
        { memberId: 'M002', name: '李华', subscriptionId: this.s2.subscriptionId, projectId: 'P-A', note: 'P-A 按年；迁移成员，演示未开账续期由原主体开账' },
        { memberId: 'M003', name: '王芳', subscriptionId: this.s3.subscriptionId, projectId: 'P-B', note: 'P-B 未迁移，继续原合同' },
        { memberId: 'M004', name: '陈静', subscriptionId: this.s4.subscriptionId, projectId: 'P-A', note: '同在 P-A 但未被列迁移，继续原合同' },
      ],
      seededCharges: this.seededChargeIds,
      example: {
        acceptRenewal: {
          method: 'POST',
          path: `/api/subscriptions/${this.s1.subscriptionId}/renewal/accept`,
          body: { acceptId: 'REN-DEMO-1', asOf: '2026-09-20T10:00:00Z' },
        },
        createMigration: {
          method: 'POST',
          path: '/api/migrations',
          body: {
            fromSubjectId: 'subj_old',
            toSubjectId: 'subj_new',
            effectiveFrom: '2026-10',
            projects: [{ projectId: 'P-A' }],
            subscriptions: [{ subscriptionId: this.s1.subscriptionId }, { subscriptionId: this.s2.subscriptionId }],
            idempotencyKey: 'mig-demo-1',
            requestedBy: 'admin',
            asOf: '2026-09-25T00:00:00Z',
          },
        },
        billInFuture: {
          method: 'POST',
          path: '/api/projects/P-A/bill',
          body: { cycle: 'monthly', subscriptions: [{ subscriptionId: this.s1.subscriptionId, period: '2026-11' }], idempotencyKey: 'bill-2026-11' },
        },
        query: ['/api/charges', '/api/payment-requests', '/api/invoices', '/api/receipts', '/api/ledger?subjectId=subj_old', '/api/migrations'],
      },
    };
  }
}

// ---------------------------------------------------------------------------
// HTTP 适配
// ---------------------------------------------------------------------------

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        reject(new ApiError(413, 'PAYLOAD_TOO_LARGE', '请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve(null);
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve(null);
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new ApiError(400, 'INVALID_JSON', '请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function createServer(platform = new Platform()) {
  return http.createServer(async (req, res) => {
    const send = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(payload));
    };
    try {
      const body = req.method === 'GET' || req.method === 'HEAD' ? null : await readBody(req);
      const out = platform.handle(req.method, req.url, body);
      send(out.status, out.body);
    } catch (err) {
      if (err instanceof ApiError) {
        send(err.status, { error: { code: err.code, message: err.message } });
      } else {
        console.error(err);
        send(500, { error: { code: 'INTERNAL', message: '服务器内部错误' } });
      }
    }
  });
}

module.exports = { Platform, createServer, ApiError };

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  createServer().listen(port, () => {
    console.log(`公益服务平台已启动: http://localhost:${port}`);
    console.log('演示引导: GET /api/demo');
  });
}
