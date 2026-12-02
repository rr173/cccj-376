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
// 被合并结账占用（等待付款）的账款：既不可被其他结账/单笔支付占用
const ST_LOCKED = 'LOCKED';

const SETTLEMENT_OPEN = 'OPEN';
const SETTLEMENT_PAID = 'PAID';
const SETTLEMENT_EXPIRED = 'EXPIRED';
const SETTLEMENT_CANCELLED = 'CANCELLED';

// 合并结账占用有效期为 10 分钟（截止时刻即视为到期）
const SETTLEMENT_TTL_MS = 10 * 60 * 1000;

// 排课场次状态
const SESSION_OPEN = 'OPEN';             // 正常场次（可报名 / 可作为补课目标）
const SESSION_CANCELLED = 'CANCELLED';   // 开课前停开

// 报名状态
const ENR_ENROLLED = 'ENROLLED';             // 已占有效席位、未签到
const ENR_CHECKED_IN = 'CHECKED_IN';         // 已签到（月度资格视为已使用）
const ENR_PENDING_MAKEUP = 'PENDING_MAKEUP'; // 原场次停开，转为待补
const ENR_REVOKED = 'REVOKED';               // 凭据账款退款，报名被撤销

// 渠道对账方向 / 行状态 / 匹配状态
const RECON_PAYMENT = 'PAYMENT'; // 收款方向
const RECON_REFUND = 'REFUND';  // 退款方向
const RECON_ROW_ACTIVE = 'ACTIVE';
const RECON_ROW_VOID = 'VOID';
const MATCH_MATCHED = 'MATCHED';
const MATCH_NO_RECEIPT = 'NO_RECEIPT';
const MATCH_AMOUNT_MISMATCH = 'AMOUNT_MISMATCH';

// 划款明细行状态
const PAYOUT_HELD = 'HELD';       // 批次已发出、占用中、等待渠道最终结果（在途）
const PAYOUT_SUCCESS = 'SUCCESS';  // 渠道回报成功 → 计入已划/实付
const PAYOUT_FAILED = 'FAILED';    // 渠道回报失败 → 解除占用

// UTC 自然月（YYYY-MM）：按 ISO 时间换算到 UTC 后取年月
function utcMonthOf(iso) {
  return new Date(iso).toISOString().slice(0, 7);
}

/**
 * 账款覆盖区间是否包含某个 UTC 自然月。
 * 月账 coverage = { from: 'YYYY-MM', to: 'YYYY-MM' } 且 from === to（单月）；
 * 年账沿用 [from, to) 语义（如 2026-09 ~ 2027-09 覆盖 2026-09..2027-08 共 12 个月）。
 */
function coverageIncludesMonth(coverage, month) {
  if (!coverage || !coverage.from) return false;
  if (coverage.from === coverage.to) return coverage.from === month;
  return coverage.from <= month && month < coverage.to;
}

/**
 * 容量约束 + (会员, 场次) 唯一约束下的最大匹配（Ford-Fulkerson / BFS 增广）。
 * 图结构：源 -> 报名(容量1) -> (会员,场次) 对节点 -> 场次节点(容量=剩余席位) -> 汇。
 * “对节点 -> 场次”容量为 1，保证同一会员在同一场次至多安排一个席位。
 * graph: Map<nodeId, Array<{to, cap, rev}>>
 */
function maxFlowValue(graph, source, sink) {
  let flow = 0;
  for (;;) {
    const parent = new Map();
    parent.set(source, null);
    const queue = [source];
    while (queue.length > 0 && !parent.has(sink)) {
      const u = queue.shift();
      const edges = graph.get(u) || [];
      for (let idx = 0; idx < edges.length; idx += 1) {
        const edge = edges[idx];
        if (edge.cap > 0 && !parent.has(edge.to)) {
          parent.set(edge.to, { u, idx });
          queue.push(edge.to);
        }
      }
    }
    if (!parent.has(sink)) break;
    let aug = Infinity;
    for (let v = sink; v !== source; v = parent.get(v).u) {
      const { u, idx } = parent.get(v);
      aug = Math.min(aug, graph.get(u)[idx].cap);
    }
    for (let v = sink; v !== source; v = parent.get(v).u) {
      const { u, idx } = parent.get(v);
      const edge = graph.get(u)[idx];
      edge.cap -= aug;
      graph.get(edge.to)[edge.rev].cap += aug;
    }
    flow += aug;
  }
  return flow;
}

class ApiError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const bad = (message, details = null) => new ApiError(400, 'INVALID_REQUEST', message, details);
const notFound = (message, details = null) => new ApiError(404, 'NOT_FOUND', message, details);
const conflict = (code, message, details = null) => new ApiError(409, code, message, details);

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

    // 补助合并结账
    this.subsidyPools = new Map(); // poolId -> pool
    this.settlements = new Map(); // settlementId -> settlement
    this.settlementByNo = new Map(); // settlementNo -> settlement
    this.settlementBillRefunds = new Map(); // chargeId -> { refund, receipt }
    this.externalRefIndex = new Map(); // externalRef -> { type, id, paymentId }

    // 排课 / 报名 / 停课补排 / 签到
    this.sessions = new Map(); // sessionId -> session
    this.enrollments = new Map(); // enrollmentId -> enrollment
    this.rebookBatches = new Map(); // batchId -> batch result
    this.enrollmentOrderSeq = 0; // 原报名先后（全局单调，含跨批次）

    // 渠道对账 + 模拟批次划款
    this.reconBatches = new Map(); // reconBatchId -> 对账批次
    this.reconBatchByNo = new Map(); // batchNo -> reconBatch
    this.reconLines = new Map(); // `${channel}::${lineNo}` -> 对账明细行（含版本历史）
    this.accountEntries = []; // 主体结算账户流水（追加式，带符号金额）
    this.payoutBatches = new Map(); // payoutBatchId -> 划款批次
    this.payoutBatchByNo = new Map(); // batchNo -> payoutBatch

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

    // 模拟补助池（初始空池，仅用于演示/测试预设；也可通过 API 创建）
    this.seededPoolIds = {
      oldGeneral: this._seedSubsidyPool({
        subjectId: 'subj_old', name: '原主体·通用补助池',
        availableAmount: 100000, coveredProjectIds: [],
      }).poolId,
      oldProjectA: this._seedSubsidyPool({
        subjectId: 'subj_old', name: '原主体·P-A 专项补助池',
        availableAmount: 50000, coveredProjectIds: ['P-A'],
      }).poolId,
      newGeneral: this._seedSubsidyPool({
        subjectId: 'subj_new', name: '新主体·通用补助池',
        availableAmount: 100000, coveredProjectIds: [],
      }).poolId,
    };
  }

  _seedSubsidyPool({ subjectId, name, availableAmount, coveredProjectIds }) {
    const poolId = this.nextId('pool_', 3);
    const pool = {
      poolId,
      name,
      subjectId,
      subjectSnapshot: this.subjectSnapshot(subjectId),
      availableAmount,
      initialAmount: availableAmount,
      usedAmount: 0,
      lockedAmount: 0,
      refundedAmount: 0,
      coveredProjectIds: [...coveredProjectIds],
      active: true,
      createdAt: this.now(),
      _seq: ++this.seq,
    };
    this.subsidyPools.set(poolId, pool);
    return pool;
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
    if (charge.status === ST_LOCKED) return 0;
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

  // -- 补助合并结账 -----------------------------------------------------------
  //
  // 会员一次结清自己的多张付款请求（可跨结算主体），每张可指定一个模拟补助池
  // 及补助金额，其余由会员自付。核心口径：
  //   - 开单即锁定全部付款请求所需数额 + 补助池额度，10 分钟有效；
  //   - 任一账单不合格/已付/被占用，或任一池余额不足 → 整单不产生占用（先全量校验后提交）；
  //   - 同一结账号（settlementNo）重送同一申请返回原单，账单顺序无关；
  //   - 等待付款期间其他结账与单笔支付都不能占用这些付款请求；
  //   - 取消/到期（截止时刻即到期）释放全部占用；
  //   - 有效期内到账：全部账单一次结清，各自按原收款主体入账；
  //   - 取消/到期后迟到的成功通知：原渠道退回整笔自付款，不回滚已释放的账单/补助池；
  //   - 账目按“每笔一次”统计各主体实际的收款与退款。

  _lockCharge(charge) {
    charge.statusBeforeLock = charge.status;
    charge.status = ST_LOCKED;
    charge.lockedBySettlementId = null;
  }

  _releaseLock(charge, settlementId, fallbackStatus = ST_PENDING) {
    if (!charge || charge.status !== ST_LOCKED) return;
    if (settlementId && charge.lockedBySettlementId && charge.lockedBySettlementId !== settlementId) return;
    charge.status = charge.statusBeforeLock || fallbackStatus;
    charge.statusBeforeLock = null;
    charge.lockedBySettlementId = null;
  }

  _chargeBlockReason(charge) {
    if (charge.status === ST_PAID) return 'PAID';
    if (charge.status === ST_REFUNDED) return 'REFUNDED';
    if (charge.status === ST_PARTIAL_REFUNDED) return 'REFUNDED';
    if (charge.status === ST_LOCKED) return 'OCCUPIED';
    if (!charge.invoiceId) return 'NOT_INVOICED';
    return null;
  }

  _chargesEquivalent(a, b) {
    if (!a || !b) return false;
    if (a.amount !== b.amount || a.fundingSubjectId !== b.fundingSubjectId) return false;
    const pa = a.projectId || null;
    const pb = b.projectId || null;
    return pa === pb;
  }

  /**
   * 校验“某补助池能否为某账单承担 amount 分”。全部用当前状态计算，
   * 因此过期/已付款的池会立即反映在可用余额上。
   */
  _poolError(pool, charge, amount) {
    if (!pool) return 'POOL_NOT_FOUND';
    if (pool.active === false) return 'POOL_INACTIVE';
    if (pool.subjectId !== charge.fundingSubjectId) return 'POOL_SUBJECT_MISMATCH';
    if (pool.coveredProjectIds.length > 0 && !pool.coveredProjectIds.includes(charge.projectId)) {
      return 'POOL_PROJECT_MISMATCH';
    }
    const remaining = Math.max(0, pool.availableAmount - pool.lockedAmount);
    if (amount > remaining) return 'POOL_INSUFFICIENT_BALANCE';
    return null;
  }

  _findExternalRefOwner(externalRef) {
    const direct = this.externalRefIndex.get(externalRef);
    if (direct) return direct;
    for (const pay of this.payments.values()) {
      if (pay.externalRef === externalRef) return { type: 'CHARGE', id: pay.chargeId, paymentId: pay.paymentId };
    }
    for (const st of this.settlements.values()) {
      for (const bill of st.bills) {
        if (bill.status === 'PAID' && bill.cashExternalRef === externalRef) {
          return { type: 'SETTLEMENT', id: st.settlementId, paymentId: bill.paymentId };
        }
      }
    }
    return null;
  }

  /** 规范化结账单：按付款请求（或账款）排序，使“账单顺序不影响重送判定”。 */
  _normalizeSettlementBills(rawBills, memberId) {
    if (!Array.isArray(rawBills) || rawBills.length < 2) {
      throw bad('合并结账至少需要两张付款请求（charges）');
    }
    const used = new Set();
    const bills = rawBills.map((raw, index) => {
      if (!raw || typeof raw !== 'object') {
        throw bad('charges/requests 条目必须是 {requestId|chargeId, poolId, subsidyAmount} 对象');
      }
      const requestId = optStr(raw, 'requestId');
      const chargeIdIn = optStr(raw, 'chargeId');
      if (!requestId && !chargeIdIn) {
        throw bad('每张账单必须给出 requestId（或 chargeId）');
      }
      let charge;
      if (requestId) {
        const req = this.requests.get(requestId);
        if (!req) throw notFound(`付款请求不存在: ${requestId}`);
        const ids = req.chargeIds;
        if (!ids.length) throw bad(`付款请求 ${requestId} 没有关联账款`);
        const first = this.getCharge(ids[0]);
        const multi = ids.length > 1 && ids.some((id) => !this._chargesEquivalent(this.charges.get(id), first));
        if (multi) {
          throw conflict('UNSUPPORTED_REQUEST', `付款请求 ${requestId} 含多笔不同账款，暂不支持合并结账`);
        }
        charge = first;
        if (chargeIdIn && ids.includes(chargeIdIn)) {
          charge = this.getCharge(chargeIdIn);
        }
      } else {
        charge = this.getCharge(chargeIdIn);
        if (!charge.paymentRequestId) throw bad(`账款 ${chargeIdIn} 尚无付款请求`);
      }
      if (used.has(charge.chargeId)) {
        throw bad(`同一付款请求在申请中重复出现: ${charge.chargeId}`);
      }
      used.add(charge.chargeId);
      if (charge.memberId !== memberId) {
        throw conflict('MEMBER_MISMATCH', `付款请求 ${charge.paymentRequestId} 不属于会员 ${memberId}`);
      }

      const poolId = optStr(raw, 'poolId');
      let subsidyAmount = 0;
      let pool = null;
      if (poolId) {
        pool = this.subsidyPools.get(poolId);
        if (!pool) throw notFound(`补助池不存在: ${poolId}`);
        const rawAmount = raw.subsidyAmount;
        if (!Number.isSafeInteger(rawAmount) || rawAmount <= 0) {
          throw bad(`指定补助池时必须给出正整数 subsidyAmount（单位：分）`);
        }
        subsidyAmount = rawAmount;
        if (subsidyAmount > charge.amount) {
          throw bad(`账单 ${charge.chargeId} 的补助金额 ${subsidyAmount} 超过应付金额 ${charge.amount}`);
        }
      } else {
        if (raw.subsidyAmount !== undefined && raw.subsidyAmount !== null &&
          raw.subsidyAmount !== 0) {
          throw bad(`未指定 poolId 时不能给出 subsidyAmount（账单 ${charge.chargeId}）`);
        }
        if (raw.poolId !== undefined && raw.poolId !== null) throw bad('poolId 不能为空');
      }
      const selfPayAmount = charge.amount - subsidyAmount;
      if (subsidyAmount === 0 && selfPayAmount === 0) {
        throw bad(`账单 ${charge.chargeId} 金额为 0，无法结账`);
      }
      return {
        order: index,
        charge,
        requestId: charge.paymentRequestId,
        request: this.requests.get(charge.paymentRequestId),
        invoiceId: charge.invoiceId,
        memberId: charge.memberId,
        subjectId: charge.fundingSubjectId,
        subjectSnapshot: charge.fundingSubjectSnapshot,
        projectId: charge.projectId,
        amount: charge.amount,
        subsidyAmount,
        selfPayAmount,
        pool,
        poolId: pool ? pool.poolId : null,
      };
    });
    const sorted = [...bills].sort((a, b) => {
      const x = a.requestId || '';
      const y = b.requestId || '';
      if (x < y) return -1;
      if (x > y) return 1;
      const cx = a.charge.chargeId;
      const cy = b.charge.chargeId;
      return cx < cy ? -1 : cx > cy ? 1 : 0;
    });
    return { bills, sorted };
  }

  /** 比较重送申请与既有结账单是否“同一申请”（顺序无关）。 */
  _matchesSettlement(existing, incoming) {
    if (!existing) return false;
    if (existing._sig.length !== incoming.sorted.length) return false;
    return incoming.sorted.every((b, i) => {
      const prev = existing._sig[i];
      return prev.requestId === b.requestId &&
        (prev.poolId || null) === (b.poolId || null) &&
        prev.subsidyAmount === b.subsidyAmount;
    });
  }

  _expireSettlement(settlement, at) {
    if (settlement.status !== SETTLEMENT_OPEN) return;
    settlement.status = SETTLEMENT_EXPIRED;
    settlement.expiredAt = at;
    settlement.closedAt = at;
    this._releaseSettlementLocks(settlement);
    this.log('settlement.expired', { settlementId: settlement.settlementId, expiredAt: at });
  }

  _releaseSettlementLocks(settlement) {
    for (const bill of settlement.bills) {
      const charge = this.charges.get(bill.chargeId);
      if (!charge) continue;
      if (charge.status !== ST_LOCKED) continue;
      if (charge.lockedBySettlementId && charge.lockedBySettlementId !== settlement.settlementId) continue;
      this._releaseLock(charge, settlement.settlementId);
    }
    for (const bill of settlement.bills) {
      if (!bill.subsidyPoolId || !bill.subsidyAmount) continue;
      const pool = this.subsidyPools.get(bill.subsidyPoolId);
      if (pool) {
        pool.lockedAmount = Math.max(0, pool.lockedAmount - bill.subsidyAmount);
      }
    }
  }

  /** 惰性到期：所有读取路径在返回前推进过期状态。 */
  _refreshSettlements(asOfIso) {
    const asOf = asOfIso || this.now();
    for (const st of this.settlements.values()) {
      if (st.status === SETTLEMENT_OPEN && asOf >= st.expiresAt) {
        this._expireSettlement(st, asOf);
      }
    }
  }

  createSubsidyPool(body = {}) {
    const subjectId = reqStr(body, 'subjectId');
    this.getSubject(subjectId);
    const availableAmount = reqInt(body, 'availableAmount', { min: 0 });
    const name = optStr(body, 'name') || null;
    const coveredProjectIds = this._normalizeProjectScope(body.coveredProjectIds);
    const asOf = this.at(body.asOf);
    const poolId = this.nextId('pool_', 3);
    const pool = {
      poolId,
      name,
      subjectId,
      subjectSnapshot: this.subjectSnapshot(subjectId),
      availableAmount,
      initialAmount: availableAmount,
      usedAmount: 0,
      lockedAmount: 0,
      refundedAmount: 0,
      coveredProjectIds,
      active: true,
      createdAt: asOf,
      _seq: ++this.seq,
    };
    this.subsidyPools.set(poolId, pool);
    this.log('subsidyPool.created', { poolId, subjectId, availableAmount, coveredProjectIds });
    return this.presentSubsidyPool(pool, asOf);
  }

  _normalizeProjectScope(raw) {
    if (raw === undefined || raw === null) return [];
    if (typeof raw === 'string' && raw.trim() !== '') {
      this.getProject(raw);
      return [raw];
    }
    if (!Array.isArray(raw)) throw bad('coveredProjectIds 必须是项目 ID 数组');
    const seen = new Set();
    for (const item of raw) {
      if (!isNonEmptyString(item)) throw bad('coveredProjectIds 条目必须是非空字符串');
      this.getProject(item);
      if (seen.has(item)) throw bad(`coveredProjectIds 重复: ${item}`);
      seen.add(item);
    }
    return [...seen];
  }

  getSubsidyPool(poolId, asOf) {
    const pool = this.subsidyPools.get(poolId);
    if (!pool) throw notFound(`补助池不存在: ${poolId}`);
    const at = this.at(asOf, 'asOf');
    this._refreshSettlements(at);
    return this.presentSubsidyPool(pool, at);
  }

  listSubsidyPools(asOf) {
    const at = this.at(asOf, 'asOf');
    this._refreshSettlements(at);
    return [...this.subsidyPools.values()]
      .sort((a, b) => a._seq - b._seq)
      .map((pool) => this.presentSubsidyPool(pool, at));
  }

  createSettlement(body = {}) {
    const settlementNo = reqStr(body, 'settlementNo');
    const memberId = reqStr(body, 'memberId');
    const member = this.members.get(memberId);
    if (!member) throw notFound(`会员不存在: ${memberId}`);
    const channel = reqStr(body, 'paymentChannel');
    if (body.paidAmount !== undefined && body.paidAmount !== null) {
      throw bad('paidAmount 由服务端按账单自付部分汇总，请勿传入');
    }
    const asOf = this.at(body.asOf);
    // 先推进过期：过期后的占用立即释放，可用余额与可结账资格马上反映给调用方
    this._refreshSettlements(asOf);

    const rawBills = body.charges !== undefined ? body.charges : body.requests;
    const incoming = this._normalizeSettlementBills(rawBills, memberId);

    // 幂等：同号重送
    const existing = this.settlementByNo.get(settlementNo);
    if (existing) {
      if (existing.memberId !== memberId || !this._matchesSettlement(existing, incoming)) {
        throw conflict('SETTLEMENT_NO_CONFLICT', `结账号 ${settlementNo} 已用于另一笔不同的合并结账申请`);
      }
      return { replayed: true, settlement: this.presentSettlement(existing, asOf) };
    }
    if (incoming.bills.length < 2) throw bad('合并结账至少需要两张付款请求（charges）');

    const selfPayTotal = incoming.sorted.reduce((acc, b) => acc + b.selfPayAmount, 0);
    if (selfPayTotal <= 0) {
      throw bad('整单须同时包含补助与自付：本申请自付合计为 0（请至少为一张账单指定部分自付）');
    }

    // 全量校验（任一不合格 → 整单不产生占用）
    for (const b of incoming.sorted) {
      const reason = this._chargeBlockReason(b.charge);
      if (reason) {
        const code = reason === 'PAID' ? 'CHARGE_ALREADY_PAID'
          : reason === 'OCCUPIED' ? 'PAYMENT_REQUEST_OCCUPIED'
            : reason === 'NOT_INVOICED' ? 'CHARGE_NOT_INVOICED'
              : 'CHARGE_NOT_SETTLEABLE';
        throw conflict(code, `账单 ${b.charge.chargeId} 当前状态为 ${b.charge.status}，不能并入本结账单`);
      }
      if (b.poolId) {
        const err = this._poolError(b.pool, b.charge, b.subsidyAmount);
        if (err === 'POOL_INSUFFICIENT_BALANCE') {
          throw conflict('SUBSIDY_POOL_INSUFFICIENT', `补助池 ${b.poolId} 可用余额不足（需 ${b.subsidyAmount} 分）`);
        }
        if (err) {
          throw conflict('SUBSIDY_POOL_MISMATCH', `补助池 ${b.poolId} 不适用于账单 ${b.charge.chargeId}: ${err}`);
        }
      }
    }
    // 同一补助池多张账单合计不能超过其可用余额
    const perPool = new Map();
    for (const b of incoming.sorted) {
      if (!b.poolId) continue;
      perPool.set(b.poolId, (perPool.get(b.poolId) || 0) + b.subsidyAmount);
    }
    for (const [poolId, needed] of perPool) {
      const pool = this.subsidyPools.get(poolId);
      const remaining = Math.max(0, pool.availableAmount - pool.lockedAmount);
      if (needed > remaining) {
        throw conflict('SUBSIDY_POOL_INSUFFICIENT', `补助池 ${poolId} 可用余额 ${remaining} 分不足以承担合计 ${needed} 分`);
      }
    }

    // 提交：锁定账款 + 补助额度
    const settlementId = this.nextId('stl_', 5);
    const expiresAt = new Date(Date.parse(asOf) + SETTLEMENT_TTL_MS).toISOString();
    const bills = incoming.sorted.map((b, idx) => {
      const bill = {
        billId: `bill_${String(idx + 1).padStart(2, '0')}`,
        chargeId: b.charge.chargeId,
        requestId: b.requestId,
        invoiceId: b.invoiceId,
        memberId: b.memberId,
        subjectId: b.subjectId,
        subjectSnapshot: b.subjectSnapshot,
        projectId: b.projectId,
        amount: b.amount,
        subsidyAmount: b.subsidyAmount,
        subsidyPoolId: b.poolId,
        subsidyPoolSnapshot: b.pool
          ? { poolId: b.pool.poolId, name: b.pool.name, subjectId: b.pool.subjectId }
          : null,
        selfPayAmount: b.selfPayAmount,
        status: 'PENDING',
        paymentId: null,
        cashReceiptId: null,
        cashExternalRef: null,
        paidAt: null,
        subsidyConsumed: false,
        subsidyLockedAt: b.poolId ? asOf : null,
        lateCash: null,
        refund: null,
      };
      return bill;
    });
    const settlement = {
      settlementId,
      settlementNo,
      memberId,
      memberSnapshot: { memberId, name: member.name },
      paymentChannel: channel,
      currency: 'CNY',
      status: SETTLEMENT_OPEN,
      bills,
      subsidyTotal: bills.reduce((a, b) => a + b.subsidyAmount, 0),
      selfPayTotal: bills.reduce((a, b) => a + b.selfPayAmount, 0),
      totalAmount: bills.reduce((a, b) => a + b.amount, 0),
      subjectIds: [...new Set(bills.map((b) => b.subjectId))],
      createdAt: asOf,
      expiresAt,
      paidAt: null,
      closedAt: null,
      expiredAt: null,
      cancelledAt: null,
      cancelReason: null,
      paymentId: null,
      receipt: null,
      cashReceipt: null,
      refunds: [],
      refundedAmount: 0,
      refundedSubsidyAmount: 0,
      refundedSelfPayAmount: 0,
      _sig: incoming.sorted.map((b) => ({
        requestId: b.requestId, poolId: b.poolId || null, subsidyAmount: b.subsidyAmount,
      })),
    };

    for (const bill of bills) {
      const charge = this.getCharge(bill.chargeId);
      this._lockCharge(charge);
      charge.lockedBySettlementId = settlementId;
      if (bill.subsidyPoolId) {
        const pool = this.subsidyPools.get(bill.subsidyPoolId);
        pool.lockedAmount += bill.subsidyAmount;
      }
    }
    this.settlements.set(settlementId, settlement);
    this.settlementByNo.set(settlementNo, settlement);
    this.log('settlement.created', {
      settlementId, settlementNo, memberId, paymentChannel: channel,
      totalAmount: settlement.totalAmount, subsidyTotal: settlement.subsidyTotal,
      selfPayTotal: settlement.selfPayTotal, expiresAt,
    });
    return { replayed: false, settlement: this.presentSettlement(settlement, asOf) };
  }

  getSettlement(id, asOf) {
    const st = this.settlements.get(id) || this.settlementByNo.get(id);
    if (!st) throw notFound(`结账单不存在: ${id}`);
    const at = this.at(asOf, 'asOf');
    this._refreshSettlements(at);
    return this.presentSettlement(st, at);
  }

  listSettlements(asOf) {
    const at = this.at(asOf, 'asOf');
    this._refreshSettlements(at);
    return [...this.settlements.values()]
      .sort((a, b) => a.createdAt === b.createdAt
        ? (a.settlementId < b.settlementId ? -1 : 1)
        : (a.createdAt < b.createdAt ? -1 : 1))
      .map((st) => this.presentSettlement(st, at));
  }

  cancelSettlement(id, body = {}) {
    const st = this.settlements.get(id) || this.settlementByNo.get(id);
    if (!st) throw notFound(`结账单不存在: ${id}`);
    const asOf = this.at(body.asOf, 'asOf');
    this._refreshSettlements(asOf);
    if (st.status === SETTLEMENT_PAID) {
      throw conflict('SETTLEMENT_ALREADY_PAID', '已结清的结账单只能按账单退款，不能取消');
    }
    if (st.status === SETTLEMENT_CANCELLED || st.status === SETTLEMENT_EXPIRED) {
      return { replayed: true, settlement: this.presentSettlement(st, asOf) };
    }
    st.status = SETTLEMENT_CANCELLED;
    st.cancelledAt = asOf;
    st.closedAt = asOf;
    st.cancelReason = optStr(body, 'reason') || null;
    this._releaseSettlementLocks(st);
    this.log('settlement.cancelled', { settlementId: st.settlementId, cancelledAt: asOf });
    return { replayed: false, settlement: this.presentSettlement(st, asOf) };
  }

  paySettlement(id, body = {}) {
    const st = this.settlements.get(id) || this.settlementByNo.get(id);
    if (!st) throw notFound(`结账单不存在: ${id}`);
    const externalRef = reqStr(body, 'externalRef');
    const asOf = this.at(body.paidAt, 'paidAt');
    this._refreshSettlements(asOf);

    const amount = optInt(body, 'amount');
    const channel = optStr(body, 'channel');

    // 已付款：重送同一外部流水 → 幂等；其他流水 → 冲突
    if (st.status === SETTLEMENT_PAID) {
      if (externalRef === st.cashExternalRef) {
        return { replayed: true, settlement: this.presentSettlement(st, asOf) };
      }
      throw conflict('PAYMENT_REF_REUSED', '该结账单已由另一笔外部扣款结清');
    }

    // 取消/到期后迟到的成功通知
    if (st.status === SETTLEMENT_CANCELLED || st.status === SETTLEMENT_EXPIRED) {
      return { replayed: false, settlement: this._receiveLateCash(st, { externalRef, channel, amount, asOf }) };
    }

    // 仍在有效期内（此刻已推进过期）
    if (channel === undefined) throw bad('缺少或非法的字段: channel');
    if (channel !== st.paymentChannel) {
      throw conflict('PAYMENT_CHANNEL_MISMATCH', `模拟渠道须为 ${st.paymentChannel}，收到 ${channel}`);
    }
    if (amount !== undefined && amount !== st.selfPayTotal) {
      throw conflict('PAYMENT_AMOUNT_MISMATCH', `实付总额须为 ${st.selfPayTotal} 分，收到 ${amount} 分`);
    }
    const owner = this._findExternalRefOwner(externalRef);
    if (owner) {
      throw conflict('PAYMENT_REF_REUSED', '该外部流水号已被其他结账或单笔支付使用，不能复用');
    }

    return { replayed: false, settlement: this._completeSettlement(st, { externalRef, channel, asOf }) };
  }

  _completeSettlement(st, { externalRef, channel, asOf }) {
    const paidAt = asOf;
    const receiptId = this.nextId('rcpt_', 5);
    const paymentId = this.nextId('pay_', 5);
    const member = this.members.get(st.memberId);
    const receipt = {
      receiptId,
      kind: 'PAYMENT',
      scope: 'SETTLEMENT',
      settlementId: st.settlementId,
      settlementNo: st.settlementNo,
      paymentId,
      requestId: null,
      invoiceId: null,
      chargeId: null,
      chargeIds: st.bills.map((b) => b.chargeId),
      memberId: st.memberId,
      memberSnapshot: member ? { memberId: member.memberId, name: member.name } : { memberId: st.memberId },
      subjectId: st.subjectIds.length === 1 ? st.subjectIds[0] : null,
      subjectSnapshot: st.subjectIds.length === 1 ? this.subjectSnapshot(st.subjectIds[0]) : null,
      subjectIds: [...st.subjectIds],
      amount: st.selfPayTotal,
      channel,
      externalRef,
      paidAt,
      receivedAt: this.now(),
      issuedAt: this.now(),
      note: '合并结账的同一笔现金回执；补助部分由各补助池承担，自付部分由本回执一次性扣除。',
    };
    this.receipts.set(receiptId, receipt);

    // 各账单按原收款主体入账
    for (const bill of st.bills) {
      const charge = this.getCharge(bill.chargeId);
      charge.status = charge.statusBeforeLock || ST_PENDING;
      charge.statusBeforeLock = null;
      charge.lockedBySettlementId = null;
      if (bill.subsidyPoolId && bill.subsidyAmount > 0) {
        const pool = this.subsidyPools.get(bill.subsidyPoolId);
        pool.lockedAmount = Math.max(0, pool.lockedAmount - bill.subsidyAmount);
        pool.availableAmount = Math.max(0, pool.availableAmount - bill.subsidyAmount);
        pool.usedAmount += bill.subsidyAmount;
        bill.subsidyConsumed = true;
      }
      charge.paidAmount = charge.amount;
      charge.paidAt = paidAt;
      charge.paymentId = paymentId;
      charge.paymentChannel = channel;
      charge.channelRef = externalRef;
      charge.status = ST_PAID;
      charge.settlementId = st.settlementId;
      charge.settlementBillId = bill.billId;

      const request = this.requests.get(bill.requestId);
      if (request) {
        request.paidAmount = bill.amount;
        request.status = 'PAID';
        request.paymentId = paymentId;
        request.paidAt = paidAt;
        request.settlementId = st.settlementId;
      }
      const invoice = this.invoices.get(bill.invoiceId);
      if (invoice) invoice.status = 'PAID';

      bill.status = 'PAID';
      bill.paymentId = paymentId;
      bill.cashReceiptId = receiptId;
      bill.cashExternalRef = externalRef;
      bill.paidAt = paidAt;
    }
    st.status = SETTLEMENT_PAID;
    st.paidAt = paidAt;
    st.closedAt = paidAt;
    st.paymentId = paymentId;
    st.receipt = receipt;
    st.cashReceipt = receipt;
    st.cashExternalRef = externalRef;
    st.cashChannel = channel;
    st.cashAmount = st.selfPayTotal;
    this.externalRefIndex.set(externalRef, { type: 'SETTLEMENT', id: st.settlementId, paymentId });
    this.log('settlement.paid', {
      settlementId: st.settlementId, settlementNo: st.settlementNo,
      paymentId, externalRef, channel, selfPayTotal: st.selfPayTotal, paidAt,
    });
    // 合并结账的一笔现金回执按各账单自付额归属；对账行若已先到，此刻立即匹配入账
    this._reconcileAndPost(paidAt);
    return this.presentSettlement(st, this.now());
  }

  _receiveLateCash(st, { externalRef, channel, amount, asOf }) {
    // 重送：同一迟到的外部流水返回同一退款结果
    if (st.lateCash && st.lateCash.externalRef === externalRef) {
      return this.presentSettlement(st, this.now());
    }
    // 每张结账单的有效成功通知只对应一笔外部扣款：已有一笔后不得再接受另一流水
    if (st.lateCash) {
      throw conflict('SETTLEMENT_ALREADY_CLOSED', '该结账单已有唯一一笔外部扣款通知，不能接受另一流水号');
    }
    const owner = this._findExternalRefOwner(externalRef);
    if (owner) {
      throw conflict('PAYMENT_REF_REUSED', '该外部流水号已被其他结账或单笔支付使用，不能复用');
    }
    if (channel !== undefined && channel !== st.paymentChannel) {
      throw conflict('PAYMENT_CHANNEL_MISMATCH', `模拟渠道须为 ${st.paymentChannel}，收到 ${channel}`);
    }
    const lateAmount = amount !== undefined ? amount : st.selfPayTotal;
    if (lateAmount !== st.selfPayTotal) {
      throw conflict('PAYMENT_AMOUNT_MISMATCH', `迟到通知金额须为原自付总额 ${st.selfPayTotal} 分`);
    }
    const receiptId = this.nextId('rcpt_', 5);
    const paymentId = this.nextId('pay_', 5);
    const refundedAt = asOf;
    const receipt = {
      receiptId,
      kind: 'PAYMENT',
      scope: 'SETTLEMENT',
      settlementId: st.settlementId,
      settlementNo: st.settlementNo,
      paymentId,
      requestId: null,
      invoiceId: null,
      chargeId: null,
      chargeIds: st.bills.map((b) => b.chargeId),
      memberId: st.memberId,
      memberSnapshot: st.memberSnapshot,
      subjectId: st.subjectIds.length === 1 ? st.subjectIds[0] : null,
      subjectIds: [...st.subjectIds],
      amount: lateAmount,
      channel: st.paymentChannel,
      externalRef,
      paidAt: refundedAt,
      receivedAt: this.now(),
      issuedAt: this.now(),
      late: true,
      autoRefunded: true,
      note: '结账单已取消/到期后收到的成功通知：整笔自付款原路退回，保留关联回执。',
    };
    this.receipts.set(receiptId, receipt);
    const refundRef = `${externalRef}-REFUND-${receiptId}`;
    const reversedReceipt = {
      receiptId: this.nextId('rcpt_', 5),
      kind: 'REFUND',
      scope: 'SETTLEMENT_LATE_CASH',
      settlementId: st.settlementId,
      settlementNo: st.settlementNo,
      paymentId,
      chargeId: null,
      chargeIds: st.bills.map((b) => b.chargeId),
      memberId: st.memberId,
      subjectId: receipt.subjectId,
      subjectIds: [...st.subjectIds],
      amount: lateAmount,
      channel: st.paymentChannel,
      originalReceiptId: receiptId,
      originalChannel: st.paymentChannel,
      originalExternalRef: externalRef,
      externalRef: refundRef,
      issuedAt: refundedAt,
      note: '取消/到期后的迟到扣款整笔原路退回；账单单据与补助池不受影响。',
    };
    this.receipts.set(reversedReceipt.receiptId, reversedReceipt);
    this.externalRefIndex.set(externalRef, { type: 'SETTLEMENT_LATE', id: st.settlementId, paymentId });
    st.lateCash = {
      receiptId,
      paymentId,
      externalRef,
      channel: st.paymentChannel,
      amount: lateAmount,
      refundedAt,
      refund: { receiptId: reversedReceipt.receiptId, externalRef: refundRef, amount: lateAmount, channel: st.paymentChannel },
      note: '迟到扣款已整笔退回；账单与补助池不受影响。',
    };
    this.log('settlement.lateCashRefunded', {
      settlementId: st.settlementId, externalRef, amount: lateAmount, receiptId,
    });
    // 迟到扣款整笔退回：匹配可见但归属份额为 0，不进入任何主体的可划款额度
    this._reconcileAndPost(asOf);
    return this.presentSettlement(st, this.now());
  }

  /** 财务按账单全额退款（既有退款入口：POST /api/charges/:chargeId/refund）。 */
  refundSettlementBill(chargeId, body = {}) {
    const charge = this.getCharge(chargeId);
    if (!charge.settlementId) {
      throw conflict('REFUND_NOT_ALLOWED', '该账款不属于合并结账单，不能按账单退款');
    }
    if (charge.status !== ST_PAID && charge.status !== ST_REFUNDED) {
      throw conflict('REFUND_NOT_ALLOWED', '只有已结清的合并结账账单才能按账单退款');
    }
    const prior = this.settlementBillRefunds.get(chargeId);
    if (prior) return this._presentBillRefundResult(prior, true);

    // 该账单（账款）已有签到 → 即使与其他账单共用一笔合并结账，也只拒绝本账单退款
    this._assertChargeNoCheckedInEnrollment(charge);

    const st = this.settlements.get(charge.settlementId);
    const bill = st.bills.find((b) => b.chargeId === chargeId);
    const amount = optInt(body, 'amount') ?? charge.paidAmount;
    if (amount !== charge.paidAmount) {
      throw bad(`合并结账账单只支持全额退款 ${charge.paidAmount} 分，收到 ${amount} 分`);
    }
    const requestedChannel = optStr(body, 'channel');
    if (requestedChannel && bill.cashExternalRef && requestedChannel !== st.cashChannel) {
      throw conflict('REFUND_CHANNEL_MISMATCH', `必须使用原付款渠道 ${st.cashChannel} 退款，收到 ${requestedChannel}`);
    }
    const requestedRef = optStr(body, 'originalExternalRef');
    if (requestedRef && bill.cashExternalRef && requestedRef !== bill.cashExternalRef) {
      throw conflict('REFUND_RECEIPT_MISMATCH', `原渠道现金流水应为 ${bill.cashExternalRef}，收到 ${requestedRef}`);
    }

    const requestedAt = this.at(body.asOf, 'asOf');
    const refundId = `REF-${String(this.refunds.size + 1).padStart(4, '0')}`;
    const refundReceiptId = this.nextId('rcpt_', 5);
    const subjectId = bill.subjectId;
    const subject = bill.subjectSnapshot;
    const refundReceipt = {
      receiptId: refundReceiptId,
      kind: 'REFUND',
      scope: 'SETTLEMENT_BILL',
      refundId,
      settlementId: st.settlementId,
      settlementNo: st.settlementNo,
      billId: bill.billId,
      paymentId: bill.paymentId,
      requestId: bill.requestId,
      invoiceId: bill.invoiceId,
      chargeId,
      memberId: bill.memberId,
      subjectId,
      subjectSnapshot: subject,
      amount: bill.selfPayAmount,
      subsidyAmount: bill.subsidyAmount,
      channel: st.cashChannel,
      originalChannel: st.cashChannel,
      originalExternalRef: bill.cashExternalRef,
      originalReceiptId: bill.cashReceiptId,
      externalRef: `${bill.cashExternalRef}-REFUND-${refundId}`,
      issuedAt: requestedAt,
      billSummary: { chargeId, subjectId, amount: bill.amount, subsidyAmount: bill.subsidyAmount, selfPayAmount: bill.selfPayAmount },
      note: '合并结账按账单全额退款：补助部分回到原补助池，自付部分沿原结账单渠道及现金流水退回。',
    };
    this.receipts.set(refundReceiptId, refundReceipt);

    const subsidyReceipt = bill.subsidyPoolId ? {
      receiptId: this.nextId('rcpt_', 5),
      kind: 'REFUND',
      scope: 'SUBSIDY_POOL_RETURN',
      refundId,
      settlementId: st.settlementId,
      billId: bill.billId,
      chargeId,
      subjectId,
      poolId: bill.subsidyPoolId,
      amount: bill.subsidyAmount,
      issuedAt: requestedAt,
      note: '补助部分回到原补助池，可再次用于其他结账。',
    } : null;
    if (subsidyReceipt) this.receipts.set(subsidyReceipt.receiptId, subsidyReceipt);

    const refund = {
      refundId,
      mode: 'SETTLEMENT_BILL_FULL',
      chargeId,
      settlementId: st.settlementId,
      settlementNo: st.settlementNo,
      billId: bill.billId,
      requestId: bill.requestId,
      invoiceId: bill.invoiceId,
      paymentId: bill.paymentId,
      memberId: bill.memberId,
      amount: bill.amount,
      subsidyRefundAmount: bill.subsidyAmount,
      cashRefundAmount: bill.selfPayAmount,
      selfPayRefundAmount: bill.selfPayAmount,
      status: 'SUCCEEDED',
      subjectId,
      subjectSnapshot: subject,
      channel: st.cashChannel,
      originalReceipt: {
        receiptId: bill.cashReceiptId,
        channel: st.cashChannel,
        externalRef: bill.cashExternalRef,
        amount: st.selfPayTotal,
      },
      receipt: refundReceipt,
      subsidyReceipt,
      createdAt: requestedAt,
      note: '只影响本账单：补助回原池，自付沿原渠道/现金流水退回；重试返回同一结果。',
    };
    this.refunds.set(refundId, refund);

    // 现金退款当即扣减原主体结算账户（只扣自付现金部分；补助回池不经过主体现金）。
    // 渠道退款对账行之后只核实流水，不会再扣第二次。
    const billDebitEntry = this._postRefundDebit({
      subjectId: bill.subjectId,
      amount: bill.selfPayAmount,
      at: requestedAt,
      source: {
        type: 'REFUND',
        refundId,
        chargeId,
        settlementId: st.settlementId,
        settlementNo: st.settlementNo,
        billId: bill.billId,
        paymentId: bill.paymentId,
        channel: st.cashChannel,
        refundExternalRef: refundReceipt.externalRef,
        originalExternalRef: bill.cashExternalRef,
        mode: 'SETTLEMENT_BILL_FULL',
      },
    });
    refund.accountDebitEntryId = billDebitEntry ? billDebitEntry.entryId : null;

    // 补助池回补
    if (bill.subsidyPoolId && bill.subsidyAmount > 0) {
      const pool = this.subsidyPools.get(bill.subsidyPoolId);
      pool.usedAmount = Math.max(0, pool.usedAmount - bill.subsidyAmount);
      pool.availableAmount = Math.min(pool.initialAmount, pool.availableAmount + bill.subsidyAmount);
      pool.refundedAmount += bill.subsidyAmount;
    }

    charge.refundId = refundId;
    charge.refundedAmount = bill.amount;
    charge.refundedAt = requestedAt;
    charge.status = ST_REFUNDED;
    const invoice = this.invoices.get(bill.invoiceId);
    if (invoice) invoice.status = 'REFUNDED';
    const request = this.requests.get(bill.requestId);
    if (request) request.status = 'REFUNDED';
    bill.status = 'REFUNDED';
    bill.refund = {
      refundId, receiptId: refundReceiptId,
      subsidyReceiptId: subsidyReceipt ? subsidyReceipt.receiptId : null,
      subsidyAmount: bill.subsidyAmount, selfPayAmount: bill.selfPayAmount,
      amount: bill.amount, refundedAt: requestedAt,
    };
    st.refunds.push({ billId: bill.billId, chargeId, refundId, amount: bill.amount });
    st.refundedAmount = (st.refundedAmount || 0) + bill.amount;
    st.refundedSubsidyAmount = (st.refundedSubsidyAmount || 0) + bill.subsidyAmount;
    st.refundedSelfPayAmount = (st.refundedSelfPayAmount || 0) + bill.selfPayAmount;

    // 仅撤销本账单（本账款）支持的报名；同一合并结账中的其他账单独立处理
    const revokedEnrollmentIds = this._revokeEnrollmentsSupportedByCharge(charge, { refundId, at: requestedAt });
    refund.revokedEnrollmentIds = [...revokedEnrollmentIds];

    const record = { refund, receipt: refundReceipt, subsidyReceipt, revokedEnrollmentIds };
    this.settlementBillRefunds.set(chargeId, record);
    this.log('settlement.billRefunded', {
      refundId, settlementId: st.settlementId, chargeId,
      subsidyAmount: bill.subsidyAmount, selfPayAmount: bill.selfPayAmount,
      revokedEnrollmentIds,
    });
    return this._presentBillRefundResult(record, false);
  }

  _presentBillRefundResult(record, replayed) {
    return {
      replayed,
      refund: clone(record.refund),
      receipt: clone(record.receipt),
      ...(record.subsidyReceipt ? { subsidyReceipt: clone(record.subsidyReceipt) } : {}),
      revokedEnrollmentIds: [...(record.revokedEnrollmentIds || [])],
    };
  }

  presentSubsidyPool(pool, asOf) {
    const at = asOf || this.now();
    const activeLocks = [...this.settlements.values()].filter(
      (st) => st.status === SETTLEMENT_OPEN && at < st.expiresAt,
    );
    const lockedBy = [];
    let lockedSum = 0;
    for (const st of activeLocks) {
      for (const bill of st.bills) {
        if (bill.subsidyPoolId !== pool.poolId) continue;
        if (bill.status !== 'PENDING') continue;
        lockedSum += bill.subsidyAmount;
        lockedBy.push({
          settlementId: st.settlementId,
          billId: bill.billId,
          chargeId: bill.chargeId,
          amount: bill.subsidyAmount,
          expiresAt: st.expiresAt,
        });
      }
    }
    const available = pool.availableAmount - pool.lockedAmount;
    return {
      poolId: pool.poolId,
      name: pool.name,
      subjectId: pool.subjectId,
      subjectSnapshot: pool.subjectSnapshot,
      availableAmount: pool.availableAmount,
      initialAmount: pool.initialAmount,
      usedAmount: pool.usedAmount,
      refundedAmount: pool.refundedAmount,
      lockedAmount: pool.lockedAmount,
      allocatableAmount: available,
      totalAvailableAmount: available,
      coveredProjectIds: [...pool.coveredProjectIds],
      projectScopeNote: pool.coveredProjectIds.length ? '仅限指定项目' : '不限项目',
      active: pool.active !== false,
      lockedBy,
      createdAt: pool.createdAt,
      note: '可分配余额 = 可用金额 - 生效中结账占用；过期占用立即释放。',
    };
  }

  presentSettlement(st, asOf) {
    const at = asOf || this.now();
    return {
      settlementId: st.settlementId,
      settlementNo: st.settlementNo,
      memberId: st.memberId,
      memberSnapshot: st.memberSnapshot,
      paymentChannel: st.paymentChannel,
      currency: st.currency,
      status: st.status,
      bills: st.bills.map((b) => ({
        billId: b.billId,
        chargeId: b.chargeId,
        requestId: b.requestId,
        invoiceId: b.invoiceId,
        memberId: b.memberId,
        subjectId: b.subjectId,
        subjectSnapshot: b.subjectSnapshot,
        projectId: b.projectId,
        amount: b.amount,
        subsidyAmount: b.subsidyAmount,
        subsidyPoolId: b.subsidyPoolId,
        subsidyPoolSnapshot: b.subsidyPoolSnapshot,
        selfPayAmount: b.selfPayAmount,
        status: b.status,
        mixed: b.subsidyAmount > 0 && b.selfPayAmount > 0,
        subsidyConsumed: !!b.subsidyConsumed,
        paymentId: b.paymentId,
        cashReceiptId: b.cashReceiptId,
        cashExternalRef: b.cashExternalRef,
        paidAt: b.paidAt,
        refund: b.refund ? clone(b.refund) : null,
      })),
      subsidyTotal: st.subsidyTotal,
      selfPayTotal: st.selfPayTotal,
      totalAmount: st.totalAmount,
      subjectIds: [...st.subjectIds],
      createdAt: st.createdAt,
      expiresAt: st.expiresAt,
      effectiveNow: at,
      paidAt: st.paidAt,
      closedAt: st.closedAt,
      expiredAt: st.expiredAt,
      cancelledAt: st.cancelledAt,
      cancelReason: st.cancelReason,
      paymentId: st.paymentId,
      cashReceiptId: st.cashReceipt ? st.cashReceipt.receiptId : null,
      cashReceipt: st.cashReceipt ? clone(st.cashReceipt) : null,
      cashExternalRef: st.cashExternalRef || null,
      cashChannel: st.cashChannel || null,
      cashAmount: st.cashAmount ?? null,
      lateCash: st.lateCash ? clone(st.lateCash) : null,
      refunds: clone(st.refunds || []),
      refundedAmount: st.refundedAmount || 0,
      refundedSubsidyAmount: st.refundedSubsidyAmount || 0,
      refundedSelfPayAmount: st.refundedSelfPayAmount || 0,
      note: '账单顺序无关；同一结账号重送同一申请返回本单。补助池须匹配原付款请求的收款主体与项目限制。',
    };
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
    const asOf = this.at(body.paidAt, 'paidAt');
    // 先推进惰性到期，保证过期结账释放占用后即可单笔支付
    this._refreshSettlements(asOf);
    if (charge.status === ST_LOCKED) {
      throw conflict('PAYMENT_REQUEST_OCCUPIED', '该付款请求已被合并结账占用，等待付款期间不能单笔支付');
    }
    const existing = [...this.payments.values()].find((p) => p.externalRef === externalRef);
    if (existing) {
      if (existing.chargeId !== chargeId) throw conflict('PAYMENT_REF_REUSED', '该外部流水号已用于其他账款');
      return { replayed: true, payment: clone(existing), charge: this.presentCharge(charge) };
    }
    if (this._findExternalRefOwner(externalRef)) {
      throw conflict('PAYMENT_REF_REUSED', '该外部流水号已被合并结账使用，不能在单笔支付中复用');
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
    this.externalRefIndex.set(externalRef, { type: 'CHARGE', id: chargeId, paymentId });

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
    // 回执后到（对账明细可能先到）：立即按既有对账行完成匹配并入账
    this._reconcileAndPost(asOf);
    return { replayed: false, payment: clone(payment), charge: this.presentCharge(charge) };
  }

  refundCharge(chargeId, body = {}) {
    const charge = this.getCharge(chargeId);
    // 排课联动前置：该账款只要已有一次签到，任何退款入口（含合并结账账单）都拒绝
    this._assertChargeNoCheckedInEnrollment(charge);
    // 合并结账中的账单：财务按账单全额退款（补助回原池、自付沿原现金流水退回）
    if (charge.settlementId) return this.refundSettlementBill(chargeId, body);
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
    const requestedAt = this.at(body.asOf ?? body.refundedAt, 'asOf');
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

    // 成功的现金退款当即扣减原收款主体余额（部分退款按实退金额）；
    // 后续渠道退款对账只核实该流水，不再重复扣减。
    const refundDebitEntry = this._postRefundDebit({
      subjectId,
      amount,
      at: requestedAt,
      source: {
        type: 'REFUND',
        refundId,
        chargeId,
        paymentId: payment.paymentId,
        channel: refundReceipt.channel,
        refundExternalRef: refundReceipt.externalRef,
        originalExternalRef: originalReceipt.externalRef,
        mode: 'CHARGE_REFUND',
      },
    });
    refund.accountDebitEntryId = refundDebitEntry ? refundDebitEntry.entryId : null;

    charge.refundId = refundId;
    charge.refundedAmount = amount;
    charge.refundedAt = requestedAt;
    charge.status = amount === charge.paidAmount ? ST_REFUNDED : ST_PARTIAL_REFUNDED;
    const invoice = this.invoices.get(charge.invoiceId);
    if (invoice) invoice.status = 'REFUNDED';
    // 退款成功后联动撤销该账款支持的全部待补/未签到报名并释放席位
    const revokedEnrollmentIds = this._revokeEnrollmentsSupportedByCharge(charge, { refundId, at: requestedAt });
    refund.revokedEnrollmentIds = [...revokedEnrollmentIds];
    this.log('refund.succeeded', {
      refundId, chargeId, subjectId, amount, channel: refund.channel, revokedEnrollmentIds,
    });
    return { refund: clone(refund), receipt: clone(refundReceipt), revokedEnrollmentIds };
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

  // -- 排课 / 报名 / 停课补排 / 签到 -----------------------------------------
  //
  // 资格口径（与 README「排课与补课」一节逐条对应）：
  //   - 运营为收费项目开设带开始时间 startAt 与固定容量 capacity 的场次；
  //   - 会员凭本人「已结清 PAID 且未退款」的账款报名；普通单笔付款与补助合并
  //     结账到账后的账款都是 PAID，均可作为凭据，enrollment.credentialChargeId
  //     在报名时固化，补课始终沿用；
  //   - 每份订阅在账款覆盖的每个 UTC 自然月有一次上课资格：月账覆盖单月，
  //     年账沿用 [from,to) 覆盖区间；普通报名占用「场次开课 UTC 月」资格，
  //     报名即占用，签到后视为已使用；
  //   - 同一会员在同一场次只能有一个有效席位；
  //   - 开课前停开：在场报名全部转 PENDING_MAKEUP（待补），释放原场次席位，
  //     originalSessionId 永不变更；补课可跨月，但仍用原账款与原月份资格，
  //     目标限同项目、执行时尚未开始的 OPEN 正常场次；
  //   - 批次补排先全量校验（任一报名/场次引用无效 → 整批拒绝、零改动），
  //     再按「安排数最大 → 原报名先后 → 个人偏好排序」求字典序最优匹配，
  //     席位按执行时剩余量计算；已有其他报名（含历史补排）不参与调整且优先；
  //   - 签到从 startAt 起开放，重复确认只记一次；账款已有任一签到即拒绝退款；
  //   - 退款成功（任意金额）即撤销该账款支持的全部待补/未签到报名并释放席位；
  //     合并结账中各账单（账款）独立处理，共用一笔现金回执不影响隔离性。

  getSession(id) {
    const s = this.sessions.get(id);
    if (!s) throw notFound(`场次不存在: ${id}`);
    return s;
  }

  getEnrollment(id) {
    const e = this.enrollments.get(id);
    if (!e) throw notFound(`报名记录不存在: ${id}`);
    return e;
  }

  /** 场次当前仍占席位的报名（ENROLLED / CHECKED_IN）。 */
  _sessionHolders(session) {
    return [...this.enrollments.values()].filter((e) =>
      e.sessionId === session.sessionId &&
      (e.status === ENR_ENROLLED || e.status === ENR_CHECKED_IN));
  }

  /** 同一会员在同一场次是否已有有效席位（可排除某条报名自身）。 */
  _memberSeatInSession(memberId, sessionId, excludeEnrollmentId = null) {
    return [...this.enrollments.values()].find((e) =>
      e.memberId === memberId &&
      e.sessionId === sessionId &&
      e.enrollmentId !== excludeEnrollmentId &&
      (e.status === ENR_ENROLLED || e.status === ENR_CHECKED_IN)) || null;
  }

  /** 某订阅某 UTC 月的资格是否已被一条未撤销报名占用。 */
  _quotaEnrollment(subscriptionId, month, excludeEnrollmentId = null) {
    return [...this.enrollments.values()].find((e) =>
      e.subscriptionId === subscriptionId &&
      e.entitlementMonth === month &&
      e.enrollmentId !== excludeEnrollmentId &&
      e.status !== ENR_REVOKED) || null;
  }

  createSession(body = {}) {
    const projectId = reqStr(body, 'projectId');
    const project = this.getProject(projectId);
    let startAtRaw = null;
    for (const key of ['startAt', 'startsAt', 'startTime']) {
      if (isNonEmptyString(body[key])) { startAtRaw = body[key]; break; }
    }
    if (!startAtRaw) throw bad('缺少或非法的字段: startAt（ISO 时间字符串）');
    const startAt = this.at(startAtRaw, 'startAt');
    const capacity = reqInt(body, 'capacity', { min: 1 });
    const asOf = this.at(body.asOf);
    const sessionId = this.nextId('ses_', 4);
    const session = {
      sessionId,
      projectId,
      projectSnapshot: { projectId, name: project.name },
      title: optStr(body, 'title') || optStr(body, 'name') || `${project.name}·场次`,
      startAt,
      startMonth: utcMonthOf(startAt),
      capacity,
      location: optStr(body, 'location') || null,
      note: optStr(body, 'note') || null,
      status: SESSION_OPEN,
      createdAt: asOf,
      createdBy: optStr(body, 'operator') || 'admin',
      cancelledAt: null,
      cancelReason: null,
      cancelledBy: null,
      cancelledEnrollmentIds: [],
      enrollmentIds: [],
      batchSeq: 0,
      _seq: ++this.seq,
    };
    this.sessions.set(sessionId, session);
    this.log('session.created', {
      sessionId, projectId, startAt, startMonth: session.startMonth, capacity,
    });
    return { replayed: false, session: this.presentSession(session, asOf) };
  }

  listSessions(query = {}) {
    const at = this.at(query.asOf, 'asOf');
    return [...this.sessions.values()]
      .filter((s) => (!query.projectId || s.projectId === query.projectId))
      .filter((s) => (!query.status || s.status === query.status))
      .sort((a, b) => (a.startAt === b.startAt ? a._seq - b._seq : (a.startAt < b.startAt ? -1 : 1)))
      .map((s) => this.presentSession(s, at));
  }

  enrollSession(sessionId, body = {}) {
    const session = this.getSession(sessionId);
    const asOf = this.at(body.asOf);
    const memberId = reqStr(body, 'memberId');
    const member = this.members.get(memberId);
    if (!member) throw notFound(`会员不存在: ${memberId}`);

    if (session.status !== SESSION_OPEN) {
      throw conflict('SESSION_CANCELLED', `场次 ${sessionId} 已停开（状态 ${session.status}），不能报名`);
    }
    if (Date.parse(asOf) >= Date.parse(session.startAt)) {
      throw conflict('SESSION_STARTED', `场次 ${sessionId} 已于 ${session.startAt} 开课；报名须在开课前提交`);
    }
    const month = session.startMonth || utcMonthOf(session.startAt);

    // 选择凭据账款：显式 chargeId 必须满足归属/项目/结清未退/覆盖开课月；
    // 未显式指定时，在该会员本项目、覆盖该月的已结清账款中选第一张资格空闲者。
    let charge;
    const explicitChargeId = optStr(body, 'chargeId');
    if (explicitChargeId) {
      charge = this.getCharge(explicitChargeId);
      if (charge.memberId !== memberId) {
        throw conflict('CHARGE_MEMBER_MISMATCH', `账款 ${charge.chargeId} 不属于会员 ${memberId}`);
      }
      if (charge.projectId !== session.projectId) {
        throw conflict('CHARGE_PROJECT_MISMATCH', `账款 ${charge.chargeId} 属于项目 ${charge.projectId}，不能用于项目 ${session.projectId} 的场次`);
      }
      if (charge.status !== ST_PAID) {
        throw conflict('CHARGE_NOT_SETTLED', `账款 ${charge.chargeId} 当前状态为 ${charge.status}；报名凭据须为已结清且未退款（PAID）账款`);
      }
      if (!coverageIncludesMonth(charge.coverage, month)) {
        throw conflict('CHARGE_MONTH_NOT_COVERED',
          `账款 ${charge.chargeId} 覆盖 ${charge.coverage.from}~${charge.coverage.to}，不含场次开课 UTC 月 ${month}`);
      }
    } else {
      const candidates = [...this.charges.values()]
        .filter((c) => c.memberId === memberId &&
          c.projectId === session.projectId &&
          c.status === ST_PAID &&
          coverageIncludesMonth(c.coverage, month))
        .sort((a, b) => a._seq - b._seq);
      if (!candidates.length) {
        throw conflict('ELIGIBLE_ENTITLEMENT_NOT_FOUND',
          `会员 ${memberId} 没有覆盖 UTC 月 ${month} 的已结清未退款 ${session.projectId} 账款，不能报名`);
      }
      charge = candidates.find((c) => !this._quotaEnrollment(c.subscriptionId, month));
      if (!charge) {
        throw conflict('MONTHLY_QUOTA_OCCUPIED', `会员 ${memberId} 可覆盖 ${month} 的订阅资格均已被报名占用`);
      }
    }

    // 同一会员同一场次只能有一个席位
    const seatOwner = this._memberSeatInSession(memberId, session.sessionId);
    if (seatOwner) {
      throw conflict('ALREADY_ENROLLED_IN_SESSION',
        `会员 ${memberId} 在场次 ${session.sessionId} 已有席位（报名 ${seatOwner.enrollmentId}，${seatOwner.status}）`);
    }
    // 每份订阅每个 UTC 自然月一次资格（报名即占用）
    const quotaOwner = this._quotaEnrollment(charge.subscriptionId, month);
    if (quotaOwner) {
      throw conflict('MONTHLY_QUOTA_OCCUPIED',
        `订阅 ${charge.subscriptionId} 的 ${month} 上课资格已被报名 ${quotaOwner.enrollmentId} 占用`);
    }
    // 固定容量
    const holders = this._sessionHolders(session);
    if (holders.length >= session.capacity) {
      throw conflict('SESSION_FULL', `场次 ${session.sessionId} 固定容量 ${session.capacity} 已满（剩余席位 0）`);
    }

    const enrollmentId = this.nextId('enr_', 5);
    const enrollmentOrder = ++this.enrollmentOrderSeq;
    const enrollment = {
      enrollmentId,
      enrollmentOrder,
      memberId,
      memberSnapshot: { memberId, name: member.name },
      projectId: session.projectId,
      projectSnapshot: session.projectSnapshot,
      subscriptionId: charge.subscriptionId,
      credentialChargeId: charge.chargeId,
      credentialSnapshot: {
        chargeId: charge.chargeId,
        amount: charge.amount,
        kind: charge.kind,
        coverage: clone(charge.coverage),
        fundingSubjectId: charge.fundingSubjectId,
        paymentId: charge.paymentId || null,
        settlementId: charge.settlementId || null,
        paymentChannel: charge.paymentChannel || null,
      },
      entitlementMonth: month,
      originalSessionId: session.sessionId,
      sessionId: session.sessionId,
      status: ENR_ENROLLED,
      enrolledAt: asOf,
      checkIn: null,
      checkedInAt: null,
      becamePendingAt: null,
      batchId: null,
      lastBatchId: null,
      revokedAt: null,
      revokeReason: null,
      refundId: null,
      rebookings: [],
      history: [
        { type: 'ENROLLED', at: asOf, sessionId: session.sessionId, chargeId: charge.chargeId, month },
      ],
      createdAt: this.now(),
      _seq: ++this.seq,
    };
    this.enrollments.set(enrollmentId, enrollment);
    session.enrollmentIds.push(enrollmentId);
    this.log('enrollment.created', {
      enrollmentId, enrollmentOrder, memberId, sessionId: session.sessionId,
      chargeId: charge.chargeId, month,
    });
    return { replayed: false, enrollment: this.presentEnrollment(enrollment), session: this.presentSession(session, asOf) };
  }

  listEnrollments(query = {}) {
    return [...this.enrollments.values()]
      .filter((e) => (!query.memberId || e.memberId === query.memberId))
      .filter((e) => (!query.sessionId || e.sessionId === query.sessionId))
      .filter((e) => (!query.originalSessionId || e.originalSessionId === query.originalSessionId))
      .filter((e) => (!query.projectId || e.projectId === query.projectId))
      .filter((e) => (!query.status || e.status === query.status))
      .filter((e) => (!query.chargeId || e.credentialChargeId === query.chargeId))
      .filter((e) => (!query.entitlementMonth || e.entitlementMonth === query.entitlementMonth))
      .sort((a, b) => a.enrollmentOrder - b.enrollmentOrder)
      .map((e) => this.presentEnrollment(e));
  }

  /** 开课前停开：在场全部 ENROLLED 报名转为待补，席位立即释放。重复停开幂等。 */
  cancelSession(sessionId, body = {}) {
    const session = this.getSession(sessionId);
    const asOf = this.at(body.asOf);
    if (session.status === SESSION_CANCELLED) {
      return {
        replayed: true,
        session: this.presentSession(session, asOf),
        convertedEnrollmentIds: [...session.cancelledEnrollmentIds],
      };
    }
    if (Date.parse(asOf) >= Date.parse(session.startAt)) {
      throw conflict('SESSION_ALREADY_STARTED',
        `场次 ${sessionId} 开课时刻为 ${session.startAt}，执行时刻 ${asOf} 已到开课时间；只有开课前的停开才会把报名转为待补`);
    }
    const checked = this._sessionHolders(session).filter((e) => e.status === ENR_CHECKED_IN);
    if (checked.length) {
      throw conflict('SESSION_HAS_CHECKIN', `场次 ${sessionId} 已有 ${checked.length} 条签到，不能停开`);
    }
    const reason = optStr(body, 'reason') || null;
    session.status = SESSION_CANCELLED;
    session.cancelledAt = asOf;
    session.cancelReason = reason;
    session.cancelledBy = optStr(body, 'operator') || 'admin';

    const convertedEnrollmentIds = [];
    for (const e of this._sessionHolders(session)) {
      e.status = ENR_PENDING_MAKEUP;
      e.sessionId = null; // 释放原场次席位
      e.becamePendingAt = asOf;
      e.history.push({ type: 'SESSION_CANCELLED', at: asOf, sessionId: session.sessionId, reason });
      session.cancelledEnrollmentIds.push(e.enrollmentId);
      convertedEnrollmentIds.push(e.enrollmentId);
    }
    this.log('session.cancelled', { sessionId, at: asOf, converted: convertedEnrollmentIds, reason });
    return {
      replayed: false,
      session: this.presentSession(session, asOf),
      convertedEnrollmentIds,
    };
  }

  /** 运营对仍在有效席位的会员确认签到；重复确认只记一次（幂等返回原记录）。 */
  checkInEnrollment(enrollmentId, body = {}) {
    const e = this.getEnrollment(enrollmentId);
    const asOf = this.at(body.asOf ?? body.checkedAt, 'asOf');
    if (e.status === ENR_REVOKED) {
      throw conflict('ENROLLMENT_REVOKED',
        `报名 ${enrollmentId} 已因账款 ${e.refundId || e.revokedAt} 退款被撤销，不能签到`);
    }
    if (e.status === ENR_PENDING_MAKEUP) {
      throw conflict('ENROLLMENT_NOT_SEATED', `报名 ${enrollmentId} 仍为待补状态，尚未安排有效场次，不能签到`);
    }
    if (e.status === ENR_CHECKED_IN) {
      return { replayed: true, enrollment: this.presentEnrollment(e), checkIn: clone(e.checkIn) };
    }
    const session = this.sessions.get(e.sessionId);
    if (!session || session.status !== SESSION_OPEN) {
      throw conflict('SESSION_NOT_AVAILABLE', `报名 ${enrollmentId} 的当前场次不可用`);
    }
    if (Date.parse(asOf) < Date.parse(session.startAt)) {
      throw conflict('SESSION_NOT_STARTED',
        `场次 ${session.sessionId} 开课时刻为 ${session.startAt}；签到从开课时刻起开放（当前 ${asOf}）`);
    }
    const operator = optStr(body, 'operator') || 'admin';
    e.status = ENR_CHECKED_IN;
    e.checkedInAt = asOf;
    e.checkIn = { at: asOf, operator, recordedAt: this.now() };
    e.history.push({ type: 'CHECKED_IN', at: asOf, operator });
    this.log('enrollment.checkedIn', { enrollmentId, sessionId: session.sessionId, at: asOf, operator });
    return { replayed: false, enrollment: this.presentEnrollment(e), session: this.presentSession(session, asOf) };
  }

  /** 场次维度签到：给出 enrollmentId，或给出 memberId（定位该场有效席位）。 */
  checkInAtSession(sessionId, body = {}) {
    const session = this.getSession(sessionId);
    let enrollmentId = optStr(body, 'enrollmentId');
    if (!enrollmentId) {
      const memberId = reqStr(body, 'memberId');
      const holder = this._sessionHolders(session).find((e) => e.memberId === memberId);
      if (!holder) throw notFound(`会员 ${memberId} 在场次 ${sessionId} 没有有效席位的报名`);
      enrollmentId = holder.enrollmentId;
    }
    return this.checkInEnrollment(enrollmentId, body);
  }

  /**
   * 批次补排。
   * 1) 全量校验：报名必须存在且 PENDING_MAKEUP；偏好场次必须存在、同项目、
   *    OPEN、执行时刻尚未开始；批次内报名/偏好不重复。任一失败 → 整体拒绝，
   *    不产生任何状态变化。
   * 2) 纯计算求最优方案：先最大化安排数 K（容量 + 同会员同场唯一）；再按
   *    enrollmentOrder（原报名先后）逐一做字典序贪心——为当前报名选择仍能
   *    扩展成 K 个安排的最高偏好场次，否则留待补。
   * 3) 一次性提交：所有决策同时落账。
   */
  rebookBatch(body = {}) {
    const asOf = this.at(body.asOf ?? body.executedAt, 'asOf');
    const rawItems = Array.isArray(body.items) ? body.items
      : Array.isArray(body.rebookings) ? body.rebookings
        : Array.isArray(body.batch) ? body.batch : null;
    if (!rawItems) throw bad('缺少 items 数组：每项为 { enrollmentId, preferences: [sessionId, ...] }');
    if (rawItems.length === 0) throw bad('items 必须是非空数组');
    const operator = optStr(body, 'operator') || 'admin';

    const validated = rawItems.map((raw, index) => {
      if (!raw || typeof raw !== 'object') throw bad(`items[${index}] 必须是对象`);
      const enrollmentId = isNonEmptyString(raw.enrollmentId) ? raw.enrollmentId
        : (isNonEmptyString(raw.enrollment) ? raw.enrollment : raw.id);
      if (!isNonEmptyString(enrollmentId)) throw bad(`items[${index}] 缺少 enrollmentId`);
      const e = this.enrollments.get(enrollmentId);
      if (!e) throw notFound(`待补报名不存在: ${enrollmentId}`);
      if (e.status !== ENR_PENDING_MAKEUP) {
        throw conflict('REBOOK_ENROLLMENT_NOT_PENDING',
          `报名 ${enrollmentId} 当前状态为 ${e.status}；只有 PENDING_MAKEUP 的待补报名可以提交补排`);
      }
      let rawPrefs = raw.preferences ?? raw.preferredSessionIds ?? raw.sessionIds ?? raw.sessions;
      if (rawPrefs === undefined || rawPrefs === null) rawPrefs = [];
      if (!Array.isArray(rawPrefs)) throw bad(`items[${index}].preferences 必须是按偏好排序的场次 ID 数组`);
      const seenPref = new Set();
      const prefs = rawPrefs.map((p, rank) => {
        let sid = null;
        if (typeof p === 'string') sid = p;
        else if (p && typeof p === 'object') sid = p.sessionId ?? p.session ?? null;
        if (!isNonEmptyString(sid)) throw bad(`items[${index}].preferences[${rank}] 必须是非空场次 ID`);
        if (seenPref.has(sid)) throw bad(`items[${index}] 的偏好场次重复: ${sid}`);
        seenPref.add(sid);
        const s = this.sessions.get(sid);
        if (!s) throw notFound(`补排目标场次不存在: ${sid}`);
        if (s.projectId !== e.projectId) {
          throw conflict('REBOOK_SESSION_PROJECT_MISMATCH',
            `报名 ${e.enrollmentId} 属于项目 ${e.projectId}，偏好场次 ${sid} 属于项目 ${s.projectId}；补课限同项目`);
        }
        if (s.status !== SESSION_OPEN) {
          throw conflict('REBOOK_SESSION_NOT_OPEN',
            `补课目标场次 ${sid} 状态为 ${s.status}；只能选择尚未停开的正常（OPEN）场次`);
        }
        if (Date.parse(asOf) >= Date.parse(s.startAt)) {
          throw conflict('REBOOK_SESSION_STARTED',
            `补课目标场次 ${sid} 开始于 ${s.startAt}，批次执行时刻 ${asOf} 已到/超过开课时间；只能安排尚未开始的场次`);
        }
        return { sessionId: sid, session: s, rank };
      });
      return { index, raw, e, prefs };
    });

    const seenEnrollment = new Set();
    for (const v of validated) {
      if (seenEnrollment.has(v.e.enrollmentId)) {
        throw bad(`批次中同一待补报名重复出现: ${v.e.enrollmentId}`);
      }
      seenEnrollment.add(v.e.enrollmentId);
    }

    // 优先级：原报名先后（enrollmentOrder），ID 作为确定性兜底
    const ordered = [...validated].sort((a, b) =>
      a.e.enrollmentOrder - b.e.enrollmentOrder ||
      (a.e.enrollmentId < b.e.enrollmentId ? -1 : a.e.enrollmentId > b.e.enrollmentId ? 1 : 0));

    const K = this._rebookMaxAssignments(ordered, []);
    const decision = new Map(); // enrollmentId -> { sessionId, rank } | null
    const locks = []; // 已确定的安排 { memberId, sessionId, enrollmentId }
    let fixedCount = 0;
    for (let i = 0; i < ordered.length; i += 1) {
      const it = ordered[i];
      const later = ordered.slice(i + 1);
      const lockUsage = new Map();
      for (const lk of locks) lockUsage.set(lk.sessionId, (lockUsage.get(lk.sessionId) || 0) + 1);

      let picked = null;
      for (const p of it.prefs) {
        const s = p.session;
        // 既有其他报名已在该场占座（含同会员）→ 该偏好对本报名不可用
        if (this._memberSeatInSession(it.e.memberId, s.sessionId)) continue;
        // 本批次已固定的同会员同场安排 → 唯一席位约束
        if (locks.some((lk) => lk.memberId === it.e.memberId && lk.sessionId === s.sessionId)) continue;
        const baseRemaining = Math.max(0, s.capacity - this._sessionHolders(s).length);
        if ((lockUsage.get(s.sessionId) || 0) >= baseRemaining) continue;

        const candidateLocks = locks.concat([{
          memberId: it.e.memberId, sessionId: s.sessionId, enrollmentId: it.e.enrollmentId,
        }]);
        const laterMax = this._rebookMaxAssignments(later, candidateLocks);
        // 该选择必须仍能扩展到全局最大安排数 K
        if (fixedCount + 1 + laterMax === K) {
          picked = { sessionId: s.sessionId, rank: p.rank };
          break; // 偏好序最高的可行选择
        }
      }
      if (picked) {
        decision.set(it.e.enrollmentId, picked);
        locks.push({ memberId: it.e.memberId, sessionId: picked.sessionId, enrollmentId: it.e.enrollmentId });
        fixedCount += 1;
      } else {
        decision.set(it.e.enrollmentId, null); // 未分到：继续待补
      }
    }

    const batchId = this.nextId('rbk_', 4);
    const results = validated.map((it) => {
      const d = decision.get(it.e.enrollmentId);
      const preferenceIds = it.prefs.map((p) => p.sessionId);
      if (!d) {
        return {
          enrollmentId: it.e.enrollmentId,
          memberId: it.e.memberId,
          status: 'UNASSIGNED',
          sessionId: null,
          preferenceRank: null,
          preferences: preferenceIds,
          reason: it.prefs.length === 0 ? 'NO_PREFERENCE' : 'NO_FEASIBLE_SEAT',
        };
      }
      return {
        enrollmentId: it.e.enrollmentId,
        memberId: it.e.memberId,
        status: 'ASSIGNED',
        sessionId: d.sessionId,
        preferenceRank: d.rank,
        preferences: preferenceIds,
        reason: null,
      };
    });
    const assignedCount = results.filter((r) => r.status === 'ASSIGNED').length;
    const batch = {
      batchId,
      at: asOf,
      operator,
      status: 'APPLIED',
      total: results.length,
      assignedCount,
      unassignedCount: results.length - assignedCount,
      results,
      createdAt: this.now(),
      _seq: ++this.seq,
    };
    this.rebookBatches.set(batchId, batch);

    // 一次生效：落账（此前全部为纯计算与校验）
    for (const it of validated) {
      const e = it.e;
      const d = decision.get(e.enrollmentId);
      e.lastBatchId = batchId;
      e.lastRebookAt = asOf;
      if (d) {
        e.status = ENR_ENROLLED; // 从待补回到有效席位
        e.sessionId = d.sessionId;
        e.batchId = batchId;
        e.rebookings.push({
          batchId, at: asOf, sessionId: d.sessionId, rank: d.rank,
          preferences: it.prefs.map((p) => p.sessionId),
        });
        e.history.push({ type: 'REBOOKED', at: asOf, batchId, sessionId: d.sessionId, rank: d.rank });
      } else {
        e.history.push({ type: 'REBOOK_BATCH_UNASSIGNED', at: asOf, batchId });
      }
    }
    this.log('makeup.rebooked', {
      batchId, at: asOf, total: batch.total, assigned: assignedCount,
      unassigned: batch.unassignedCount,
    });

    const affectedSessionIds = [...new Set(results.map((r) => r.sessionId).filter(Boolean))];
    return {
      batchId,
      replayed: false,
      at: asOf,
      operator,
      summary: { total: batch.total, assigned: assignedCount, unassigned: batch.unassignedCount },
      items: results.map((r) => ({ ...r, enrollment: this.presentEnrollment(this.enrollments.get(r.enrollmentId)) })),
      batch: this.presentRebookBatch(batch),
      sessions: affectedSessionIds.map((id) => this.presentSession(this.sessions.get(id), asOf)),
      note: '整批先校验后生效；分配按最大安排数、原报名先后与偏好序的字典序最优；未分到的报名保持 PENDING_MAKEUP。',
    };
  }

  /**
   * 计算给定（部分）待补报名在既有锁定安排下的最大可安排数。
   * @param {Array<{e:object,prefs:Array}>} subset 尚未决策的报名
   * @param {Array<{memberId:string,sessionId:string}>} locks 已固定安排
   */
  _rebookMaxAssignments(subset, locks) {
    const lockUsage = new Map();
    const lockedPairs = new Set();
    for (const lk of locks) {
      lockUsage.set(lk.sessionId, (lockUsage.get(lk.sessionId) || 0) + 1);
      lockedPairs.add(`${lk.memberId}::${lk.sessionId}`);
    }
    const sessionIds = new Set();
    for (const it of subset) for (const p of it.prefs) sessionIds.add(p.sessionId);
    for (const lk of locks) sessionIds.add(lk.sessionId);

    const residual = new Map();
    for (const sid of sessionIds) {
      const s = this.sessions.get(sid);
      const occupied = this._sessionHolders(s).length;
      const baseRemaining = Math.max(0, s.capacity - occupied);
      residual.set(sid, Math.max(0, baseRemaining - (lockUsage.get(sid) || 0)));
    }

    const SRC = '__rebook_src__';
    const SNK = '__rebook_sink__';
    const graph = new Map();
    const ensure = (id) => { if (!graph.has(id)) graph.set(id, []); return id; };
    const addEdge = (u, v, cap) => {
      ensure(u); ensure(v);
      const gu = graph.get(u);
      const gv = graph.get(v);
      gu.push({ to: v, cap, rev: gv.length });
      gv.push({ to: u, cap: 0, rev: gu.length - 1 });
    };
    ensure(SRC); ensure(SNK);
    const pairEdgeAdded = new Set();
    for (const it of subset) {
      const enNode = `E::${it.e.enrollmentId}`;
      addEdge(SRC, enNode, 1);
      for (const p of it.prefs) {
        const pairKey = `${it.e.memberId}::${p.sessionId}`;
        if (lockedPairs.has(pairKey)) continue;
        // 既有其他报名已占同会员同场席位 → 该边不可用
        if (this._memberSeatInSession(it.e.memberId, p.sessionId)) continue;
        const pairNode = `P::${pairKey}`;
        addEdge(enNode, pairNode, 1);
        if (!pairEdgeAdded.has(pairKey)) {
          pairEdgeAdded.add(pairKey);
          addEdge(pairNode, `S::${p.sessionId}`, 1); // (会员,场次) 唯一
        }
      }
    }
    for (const sid of sessionIds) {
      addEdge(`S::${sid}`, SNK, residual.get(sid) || 0);
    }
    return maxFlowValue(graph, SRC, SNK);
  }

  listRebookBatches() {
    return [...this.rebookBatches.values()]
      .sort((a, b) => a._seq - b._seq)
      .map((b) => this.presentRebookBatch(b));
  }

  getRebookBatch(id) {
    const b = this.rebookBatches.get(id);
    if (!b) throw notFound(`补排批次不存在: ${id}`);
    return this.presentRebookBatch(b);
  }

  presentRebookBatch(b) {
    return {
      batchId: b.batchId,
      at: b.at,
      operator: b.operator,
      status: b.status,
      summary: { total: b.total, assigned: b.assignedCount, unassigned: b.unassignedCount },
      items: clone(b.results),
      createdAt: b.createdAt,
    };
  }

  presentSession(s, asOf) {
    const at = asOf || this.now();
    const holders = this._sessionHolders(s);
    const checkedInCount = holders.filter((e) => e.status === ENR_CHECKED_IN).length;
    const pendingFromHere = [...this.enrollments.values()]
      .filter((e) => e.originalSessionId === s.sessionId && e.status === ENR_PENDING_MAKEUP);
    const ref = (x) => x ? {
      sessionId: x.sessionId,
      title: x.title,
      projectId: x.projectId,
      startAt: x.startAt,
      startMonth: x.startMonth,
      capacity: x.capacity,
      status: x.status,
    } : null;
    return {
      sessionId: s.sessionId,
      projectId: s.projectId,
      projectSnapshot: s.projectSnapshot,
      title: s.title,
      startAt: s.startAt,
      startMonth: s.startMonth || utcMonthOf(s.startAt),
      capacity: s.capacity,
      location: s.location,
      sessionNote: s.note,
      status: s.status,
      started: Date.parse(at) >= Date.parse(s.startAt),
      occupiedSeats: holders.length,
      checkedInCount,
      remainingSeats: Math.max(0, s.capacity - holders.length),
      pendingMakeupCount: pendingFromHere.length,
      createdAt: s.createdAt,
      createdBy: s.createdBy,
      cancelledAt: s.cancelledAt,
      cancelReason: s.cancelReason,
      cancelledBy: s.cancelledBy,
      cancelledEnrollmentIds: [...s.cancelledEnrollmentIds],
      enrollments: holders.map((e) => this.presentEnrollment(e, at)),
      note: '余位 = 固定容量 - 有效席位（ENROLLED+CHECKED_IN）；停开后原报名转待补且不再占用本场席位。',
    };
  }

  presentEnrollment(e) {
    const orig = this.sessions.get(e.originalSessionId);
    const cur = e.sessionId ? this.sessions.get(e.sessionId) : null;
    const ref = (s) => s ? {
      sessionId: s.sessionId,
      title: s.title,
      projectId: s.projectId,
      startAt: s.startAt,
      startMonth: s.startMonth || utcMonthOf(s.startAt),
      capacity: s.capacity,
      status: s.status,
    } : null;
    return {
      enrollmentId: e.enrollmentId,
      enrollmentOrder: e.enrollmentOrder,
      memberId: e.memberId,
      memberSnapshot: e.memberSnapshot,
      projectId: e.projectId,
      projectSnapshot: e.projectSnapshot,
      subscriptionId: e.subscriptionId,
      credentialChargeId: e.credentialChargeId,
      credential: clone(e.credentialSnapshot),
      entitlementMonth: e.entitlementMonth,
      originalSessionId: e.originalSessionId,
      originalSession: ref(orig),
      sessionId: e.sessionId,
      currentSession: ref(cur),
      status: e.status,
      seatOccupied: e.status === ENR_ENROLLED || e.status === ENR_CHECKED_IN,
      quotaOccupied: e.status !== ENR_REVOKED,
      enrolledAt: e.enrolledAt,
      checkedInAt: e.checkedInAt,
      checkIn: e.checkIn ? clone(e.checkIn) : null,
      becamePendingAt: e.becamePendingAt,
      batchId: e.batchId,
      lastBatchId: e.lastBatchId,
      lastRebookAt: e.lastRebookAt || null,
      revokedAt: e.revokedAt,
      revokeReason: e.revokeReason,
      refundId: e.refundId,
      rebookings: clone(e.rebookings),
      history: clone(e.history),
      createdAt: e.createdAt,
    };
  }

  /** 退款联动：账款已有任一签到 → 拒绝退款。 */
  _assertChargeNoCheckedInEnrollment(charge) {
    const checked = [...this.enrollments.values()].filter(
      (e) => e.credentialChargeId === charge.chargeId && e.status === ENR_CHECKED_IN,
    );
    if (checked.length) {
      throw conflict('REFUND_BLOCKED_BY_CHECKIN',
        `账款 ${charge.chargeId} 已支撑 ${checked.length} 次签到（报名 ${checked.map((e) => e.enrollmentId).join('、')}）；该账款已有签到，按规则不能退款`);
    }
  }

  /**
   * 退款成功后的排课联动：撤销该账款支持的全部未签到/待补报名，
   * 清空当前场次以释放仍占用的席位。调用前必须已通过签到拦截。
   */
  _revokeEnrollmentsSupportedByCharge(charge, { refundId, at }) {
    const revokedEnrollmentIds = [];
    for (const e of this.enrollments.values()) {
      if (e.credentialChargeId !== charge.chargeId) continue;
      if (e.status === ENR_REVOKED) continue;
      if (e.status === ENR_CHECKED_IN) {
        throw conflict('REFUND_BLOCKED_BY_CHECKIN', `账款 ${charge.chargeId} 存在已签到报名 ${e.enrollmentId}，不能退款`);
      }
      e.status = ENR_REVOKED;
      e.sessionId = null; // ENROLLED → 释放席位；PENDING_MAKEUP 本就无当前场次
      e.revokedAt = at;
      e.revokeReason = 'CHARGE_REFUNDED';
      e.refundId = refundId;
      e.history.push({ type: 'ENROLLMENT_REVOKED_BY_REFUND', at, refundId, chargeId: charge.chargeId });
      revokedEnrollmentIds.push(e.enrollmentId);
    }
    return revokedEnrollmentIds;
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
      settlementId: charge.settlementId || null,
      settlementBillId: charge.settlementBillId || null,
      lockedBySettlementId: charge.lockedBySettlementId || null,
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
      settlementId: req.settlementId || null,
      note: '付款请求归属开出它的主体，后续到账不改变归属',
    };
  }

  _presentAcceptance(a) {    return {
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

    // 合并结账：现金一次扣除，但收支须按“各主体账单”分别归属，且每笔只计一次。
    // 已结清/已退回的账单按账单实际金额计入对应主体，不重复累加同一笔现金回执。
    const settlementLines = [];
    for (const st of this.settlements.values()) {
      for (const bill of st.bills) {
        if (bill.status !== 'PAID' && bill.status !== 'REFUNDED') continue;
        if (subjectId && bill.subjectId !== subjectId) continue;
        if (memberId && bill.memberId !== memberId) continue;
        if (projectId && bill.projectId !== projectId) continue;
        settlementLines.push({
          settlementId: st.settlementId,
          settlementNo: st.settlementNo,
          billId: bill.billId,
          chargeId: bill.chargeId,
          subjectId: bill.subjectId,
          projectId: bill.projectId,
          billAmount: bill.amount,
          subsidyAmount: bill.subsidyAmount,
          selfPayAmount: bill.selfPayAmount,
          status: bill.status,
          settlementStatus: st.status,
          cashReceiptId: bill.cashReceiptId,
          cashExternalRef: bill.cashExternalRef,
          paidAt: bill.paidAt,
          refundedAmount: bill.refund ? bill.amount : 0,
        });
      }
    }
    const settledBillAmount = sum(
      settlementLines.filter((l) => l.status === 'PAID' || l.status === 'REFUNDED'),
      (l) => l.billAmount,
    );
    const settlementCashAmount = sum(
      settlementLines.filter((l) => l.status === 'PAID' || l.status === 'REFUNDED'),
      (l) => l.selfPayAmount,
    );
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
      settlementBills: settlementLines,
      totals: {
        invoicedAmount: sum(invoiced, (c) => c.amount),
        paidAmount: sum(payments, (p) => p.amount) + settledBillAmount,
        refundedAmount: sum(refunds, (r) => r.amount),
        outstandingAmount: sum(charges, (c) => this._outstanding(c)),
        settlementSettledAmount: settledBillAmount,
        settlementCashAmount,
      },
    };
  }

  // -- 渠道对账 + 模拟批次划款 -----------------------------------------------
  //
  // 资金口径（测试见 tests/recon-payout.test.js，演示见 scripts/recon-payout-demo.js）：
  //  1. 渠道按 (channel, lineNo) 提交带版本的对账明细：高版本替换/作废原行，
  //     旧版本不得覆盖新版本；同版本同内容可重送（幂等），同版本改内容冲突；
  //     批次先全量校验再一次生效；生效后 (channel,direction,externalRef) 至多一条有效行。
  //  2. 有效对账行与系统现金回执按「同渠道 + 同方向 + 同流水 + 同金额」匹配，
  //     MATCHED / NO_RECEIPT（缺回执）/ AMOUNT_MISMATCH（金额不符）三态可查询区分；
  //     明细与回执任一先到均可，后到一侧立即驱动匹配与主体额度更新。
  //  3. 只有 MATCHED 的收款行向主体结算账户入账，归属：
  //       - 普通收款 → 原回执的收款主体；
  //       - 合并结账的一笔实收 → 按各账单 selfPayAmount（自付额）分给原收费主体，
  //         补助部分不是渠道现金，不参与；
  //       - 取消/超时后收到又整笔退回的迟到款 → 归属份额 0，不参与划款。
  //  4. 成功现金退款在退款发生时立即扣减原主体（普通退款=实退额；合并账单=自付额）；
  //     渠道退款对账只核实流水，不能再扣一次。扣减后余额为负即显示待抵扣额，
  //     由后续对账实收入账冲抵。
  //  5. 对账行被更高版本更正/作废、或变为不匹配时，红字撤回（RECON_REVERSAL）
  //     相应入账，即便该主体已经划过款；已发出的划款不因此撤销。
  //  6. 划款批次凭 batchNo 一次提交多个主体、每主体一行；全部行金额都能从各自
  //     可划款余额扣留时才整批发出并逐行占用，不部分发出、不重复占用；
  //     同 batchNo 同内容重放返回原批，换内容 409 冲突。
  //  7. 渠道按批次明细行分别、乱序回报最终结果：SUCCESS 计入实付（占用转为已划），
  //     FAILED 解除占用并按当时余额重算可划款额；同结果重报幂等，异结果冲突；
  //     结果回报不做余额校验，余额转负也不得拒收结果。

  _reconLineKey(channel, lineNo) {
    return `${channel}::${lineNo}`;
  }

  _normalizeReconDirection(v) {
    if (v === undefined || v === null) throw bad('对账行缺少 direction（PAYMENT 收款 / REFUND 退款）');
    const s = String(v).trim().toUpperCase();
    if (['PAYMENT', 'PAY', 'RECEIPT', 'RECEIVE', 'RECEIVED', 'COLLECTION', 'IN', 'CREDIT', '收款', '收'].includes(s)) {
      return RECON_PAYMENT;
    }
    if (['REFUND', 'REFUNDED', 'RETURN', 'OUT', 'DEBIT', '退款', '退'].includes(s)) {
      return RECON_REFUND;
    }
    throw bad(`对账行 direction 只能是 PAYMENT（收款）或 REFUND（退款），收到: ${v}`);
  }

  _normalizeReconAction(raw) {
    const a = raw.action !== undefined && raw.action !== null ? String(raw.action).trim().toUpperCase() : 'UPSERT';
    if (['VOID', 'VOIDED', 'DELETE', 'DELETED', 'CANCEL', 'CANCELLED', 'INVALIDATE', '作废'].includes(a)) {
      return RECON_ROW_VOID;
    }
    if (['UPSERT', 'UPDATE', 'REPLACE', 'REPLACED', 'INSERT', 'ACTIVE', '正常', '替换'].includes(a)) {
      return RECON_ROW_ACTIVE;
    }
    throw bad(`对账行 action 只能是 UPSERT（默认）或 VOID（作废），收到: ${raw.action}`);
  }

  /** 规范化一行对账明细；结构错误直接 400（批次尚未写入任何状态）。 */
  _normalizeReconRow(raw, defaultChannel, index) {
    if (!raw || typeof raw !== 'object') throw bad(`对账 rows[${index}] 必须是对象`);
    const channel = optStr(raw, 'channel') || defaultChannel;
    if (!isNonEmptyString(channel)) throw bad(`对账 rows[${index}] 缺少 channel（行内或批次级 channel）`);
    let lineNo = raw.lineNo ?? raw.line ?? raw.rowNo;
    if (typeof lineNo === 'number') {
      if (!Number.isSafeInteger(lineNo) || lineNo < 1) {
        throw bad(`对账 rows[${index}].lineNo 必须是正整数或非空字符串`);
      }
      lineNo = String(lineNo);
    } else if (isNonEmptyString(lineNo)) {
      lineNo = lineNo.trim();
    } else {
      throw bad(`对账 rows[${index}] 缺少 lineNo（行号）`);
    }
    const version = reqInt(raw, 'version', { min: 1 });
    const direction = this._normalizeReconDirection(raw.direction);
    const externalRef = reqStr(raw, 'externalRef');
    const amount = reqInt(raw, 'amount', { min: 0 });
    let action = this._normalizeReconAction(raw);
    if (raw.voided === true || raw.void === true || raw.status === 'VOID') action = RECON_ROW_VOID;
    return {
      channel,
      lineNo,
      key: this._reconLineKey(channel, lineNo),
      version,
      direction,
      externalRef,
      amount,
      action,
    };
  }

  _reconRowSig(r) {
    return JSON.stringify([r.channel, r.lineNo, r.version, r.direction, r.externalRef, r.amount, r.action]);
  }

  _reconRowView(r) {
    return {
      channel: r.channel,
      lineNo: r.lineNo,
      version: r.version,
      direction: r.direction,
      externalRef: r.externalRef,
      amount: r.amount,
      action: r.action,
    };
  }

  _reconContentEqual(row, cur) {
    return row.direction === cur.direction &&
      row.externalRef === cur.externalRef &&
      row.amount === cur.amount &&
      row.action === cur.action;
  }

  /**
   * 渠道批量提交对账明细。整批先在工作副本上完成版本规则与唯一约束校验，
   * 全部通过后才统一落账并触发匹配/入账；任一失败抛错且零写入。
   */
  submitReconBatch(body = {}) {
    const asOf = this.at(body.asOf);
    const batchNo = optStr(body, 'batchNo') || optStr(body, 'idempotencyKey') || null;
    const operator = optStr(body, 'operator') || 'channel-bot';
    const defaultChannel = optStr(body, 'channel');
    const rawRows = body.rows ?? body.items ?? body.details ?? body.entries;
    if (!Array.isArray(rawRows) || rawRows.length === 0) {
      throw bad('对账批次必须包含非空数组 rows；每行给出 channel、lineNo、version、direction、externalRef、amount');
    }
    const rows = rawRows.map((raw, i) => this._normalizeReconRow(raw, defaultChannel, i));
    const sig = JSON.stringify(rows.map((r) => this._reconRowSig(r)));

    // 批次号幂等：同号同内容重放原批；换内容冲突
    if (batchNo) {
      const existingBatch = this.reconBatchByNo.get(batchNo);
      if (existingBatch) {
        if (existingBatch.sig !== sig) {
          throw conflict('RECON_BATCH_NO_CONFLICT', `对账批次号 ${batchNo} 已提交过不同内容，不能覆盖`, { batchNo });
        }
        return { replayed: true, reconBatch: this.presentReconBatch(existingBatch) };
      }
    }

    // 计划阶段：同一 (channel,lineNo) 在批次内按数组顺序依次应用版本规则
    const working = new Map(); // key -> { line, eff }
    const plans = [];
    for (const row of rows) {
      const key = row.key;
      let w = working.get(key);
      if (!w) {
        const line = this.reconLines.get(key) || null;
        w = { line, eff: line ? { ...line.current } : null };
        working.set(key, w);
      }
      const cur = w.eff;
      if (cur) {
        if (row.version < cur.version) {
          throw conflict('RECON_VERSION_STALE',
            `对账行 ${key} 提交版本 ${row.version} 旧于当前有效版本 ${cur.version}：旧版本不能覆盖新版本`,
            { channel: row.channel, lineNo: row.lineNo, submittedVersion: row.version, currentVersion: cur.version });
        }
        if (row.version === cur.version) {
          if (this._reconContentEqual(row, cur)) {
            plans.push({ row, outcome: 'REPLAY' });
            continue;
          }
          throw conflict('RECON_VERSION_CONTENT_CONFLICT',
            `对账行 ${key} 的版本 ${row.version} 已存在且内容不同：同版本同内容可重送，修改内容必须使用更高版本`,
            { channel: row.channel, lineNo: row.lineNo, version: row.version });
        }
        plans.push({
          row,
          outcome: row.action === RECON_ROW_VOID ? 'VOIDED' : 'REPLACED',
          eff: this._buildReconEff(row, asOf),
        });
        w.eff = plans[plans.length - 1].eff;
      } else {
        plans.push({
          row,
          outcome: row.action === RECON_ROW_VOID ? 'VOID_INSERTED' : 'INSERTED',
          eff: this._buildReconEff(row, asOf),
        });
        w.eff = plans[plans.length - 1].eff;
      }
    }

    // 生效后唯一约束：同一渠道+方向+外部流水只允许一条 ACTIVE 有效行
    const finalEff = new Map();
    for (const [key, line] of this.reconLines) finalEff.set(key, line.current);
    for (const [key, w] of working) if (w.eff) finalEff.set(key, w.eff);
    const refOwners = new Map();
    for (const [key, eff] of finalEff) {
      if (!eff || eff.status !== RECON_ROW_ACTIVE) continue;
      const refKey = `${eff.channel}::${eff.direction}::${eff.externalRef}`;
      const owner = refOwners.get(refKey);
      if (owner && owner !== key) {
        throw conflict('RECON_DUPLICATE_EXTERNAL_REF',
          `渠道 ${eff.channel} ${eff.direction} 流水 ${eff.externalRef} 已有有效行 ${owner}；同一渠道和方向的同一外部流水只允许一条有效行`,
          {
            channel: eff.channel, direction: eff.direction, externalRef: eff.externalRef,
            existingLineKey: owner, duplicateLineKey: key,
          });
      }
      refOwners.set(refKey, key);
    }

    // 提交：落批次、落行版本历史
    const reconBatchId = this.nextId('rcb_', 4);
    const batchRows = [];
    for (const plan of plans) {
      batchRows.push({ ...this._reconRowView(plan.row), outcome: plan.outcome });
      if (plan.outcome === 'REPLAY') continue;
      const key = plan.row.key;
      let line = this.reconLines.get(key);
      if (!line) {
        line = {
          reconLineId: this.nextId('rln_', 5),
          key,
          channel: plan.row.channel,
          lineNo: plan.row.lineNo,
          current: null,
          history: [],
          posted: null,
          _seq: ++this.seq,
        };
        this.reconLines.set(key, line);
      }
      const eff = plan.eff;
      eff.batchId = reconBatchId;
      line.history.push({ ...eff, recordedAt: asOf });
      line.current = eff;
    }
    const batch = {
      reconBatchId,
      batchNo,
      operator,
      channel: defaultChannel || null,
      status: 'ACCEPTED',
      submittedAt: asOf,
      receivedAt: this.now(),
      rowCount: rows.length,
      rows: batchRows,
      sig,
      _seq: ++this.seq,
    };
    this.reconBatches.set(reconBatchId, batch);
    if (batchNo) this.reconBatchByNo.set(batchNo, batch);
    this.log('recon.batchSubmitted', {
      reconBatchId, batchNo, rowCount: rows.length,
      outcomes: batchRows.map((r) => `${r.lineNo}:${r.outcome}`),
    });
    // 批次一次生效后立即重算匹配与主体入账（更正/作废会红字冲回）
    this._reconcileAndPost(asOf);
    return { replayed: false, reconBatch: this.presentReconBatch(batch) };
  }

  _buildReconEff(row, asOf) {
    return {
      channel: row.channel,
      lineNo: row.lineNo,
      key: row.key,
      version: row.version,
      direction: row.direction,
      externalRef: row.externalRef,
      amount: row.amount,
      action: row.action,
      status: row.action === RECON_ROW_VOID ? RECON_ROW_VOID : RECON_ROW_ACTIVE,
      updatedAt: asOf,
      batchId: null,
    };
  }

  /**
   * 现金回执索引：所有带渠道与外部流水的回执（PAYMENT/REFUND）。
   * 同一流水在既有支付/结账中已由 externalRefIndex 保证唯一。
   */
  _cashReceiptIndex() {
    const idx = new Map();
    for (const r of this.receipts.values()) {
      if (!r.channel || !r.externalRef) continue;
      const key = `${r.channel}::${r.kind}::${r.externalRef}`;
      if (!idx.has(key)) idx.set(key, r);
    }
    return idx;
  }

  _matchContent(content, index) {
    const idx = index || this._cashReceiptIndex();
    const receipt = idx.get(`${content.channel}::${content.direction}::${content.externalRef}`) || null;
    if (!receipt) {
      return { matchStatus: MATCH_NO_RECEIPT, receipt: null, receiptAmount: null, amountDifference: null };
    }
    if (receipt.amount !== content.amount) {
      return {
        matchStatus: MATCH_AMOUNT_MISMATCH,
        receipt: this._receiptMatchSummary(receipt),
        receiptAmount: receipt.amount,
        amountDifference: content.amount - receipt.amount,
      };
    }
    return {
      matchStatus: MATCH_MATCHED,
      receipt: this._receiptMatchSummary(receipt),
      receiptAmount: receipt.amount,
      amountDifference: 0,
    };
  }

  _matchReconRow(eff, index) {
    return this._matchContent(eff, index);
  }

  _receiptMatchSummary(r) {
    return {
      receiptId: r.receiptId,
      kind: r.kind,
      scope: r.scope || null,
      channel: r.channel,
      externalRef: r.externalRef,
      amount: r.amount,
      issuedAt: r.issuedAt || r.paidAt || null,
      subjectId: r.subjectId || null,
      subjectIds: r.subjectIds || null,
      chargeId: r.chargeId || null,
      settlementId: r.settlementId || null,
      late: r.late === true,
      autoRefunded: r.autoRefunded === true,
    };
  }

  /**
   * 一笔已匹配收款回执对各结算主体的现金归属份额（合计 = 回执金额）：
   *  - 迟到后整笔退回的款 → 空份额（不参与划款）；
   *  - 合并结账现金回执 → 按各账单自付额 selfPayAmount 归原收费主体
   *    （补助额不是渠道现金，天然不出现）；
   *  - 普通单笔收款 → 回执上的原收款主体。
   */
  _attributionForReceipt(receipt) {
    if (!receipt || receipt.kind !== 'PAYMENT') return [];
    if (receipt.late === true) return [];
    if (receipt.scope === 'SETTLEMENT' && receipt.settlementId) {
      const st = this.settlements.get(receipt.settlementId);
      if (st) {
        return st.bills
          .filter((b) => b.selfPayAmount > 0)
          .map((b) => ({
            subjectId: b.subjectId,
            amount: b.selfPayAmount,
            attribution: 'SETTLEMENT_BILL_SELF_PAY',
            chargeId: b.chargeId,
            billId: b.billId,
            settlementId: st.settlementId,
          }));
      }
    }
    if (receipt.chargeId) {
      return [{
        subjectId: receipt.subjectId,
        amount: receipt.amount,
        attribution: 'CHARGE_RECEIPT_SUBJECT',
        chargeId: receipt.chargeId,
        billId: null,
        settlementId: null,
      }];
    }
    if (receipt.subjectId) {
      return [{ subjectId: receipt.subjectId, amount: receipt.amount, attribution: 'RECEIPT_SUBJECT' }];
    }
    return [];
  }

  _addAccountEntry({ kind, subjectId, signedAmount, at, source }) {
    const entry = {
      entryId: this.nextId('ae_', 5),
      kind,
      subjectId,
      signedAmount,
      amount: Math.abs(signedAmount),
      direction: signedAmount >= 0 ? 'IN' : 'OUT',
      at: at || this.now(),
      source: clone(source || {}),
      createdAt: this.now(),
    };
    this.accountEntries.push(entry);
    return entry;
  }

  /** 成功现金退款当即扣减原主体；金额为 0（如全额补助账单）时不产生条目。 */
  _postRefundDebit({ subjectId, amount, at, source }) {
    if (!Number.isSafeInteger(amount) || amount <= 0) return null;
    return this._addAccountEntry({
      kind: 'REFUND_DEBIT',
      subjectId,
      signedAmount: -amount,
      at,
      source,
    });
  }

  /**
   * 对账匹配 → 主体入账/冲回的唯一结算通道。幂等：
   * 每条对账行按「当前有效内容 + 匹配回执 + 归属份额」指纹维护 posted；
   * 指纹变化（高版本更正/作废/匹配状态变化）先红字冲回旧份额，再入新份额。
   * 任何查询/写入入口都可安全重复调用。
   */
  _reconcileAndPost(atIso) {
    const at = atIso || this.now();
    const index = this._cashReceiptIndex();
    for (const line of this.reconLines.values()) {
      const eff = line.current;
      if (!eff) continue;
      const match = this._matchReconRow(eff, index);
      let desired = null;
      if (eff.status === RECON_ROW_ACTIVE &&
        eff.direction === RECON_PAYMENT &&
        match.matchStatus === MATCH_MATCHED) {
        const receipt = index.get(`${eff.channel}::${RECON_PAYMENT}::${eff.externalRef}`) || null;
        const shares = this._attributionForReceipt(receipt);
        if (shares.length > 0) {
          const fingerprint = JSON.stringify({
            v: eff.version,
            d: eff.direction,
            ref: eff.externalRef,
            amt: eff.amount,
            rid: receipt.receiptId,
            shares: shares.map((s) => [s.subjectId, s.amount]).sort(),
          });
          desired = { fingerprint, shares, receiptId: receipt.receiptId };
        }
      }

      const prev = line.posted || null;
      if (prev && (!desired || prev.fingerprint !== desired.fingerprint)) {
        const reversalEntryIds = [];
        const reason = eff.status === RECON_ROW_VOID
          ? 'RECON_ROW_VOIDED'
          : (match.matchStatus === MATCH_NO_RECEIPT ? 'RECEIPT_MISSING'
            : match.matchStatus === MATCH_AMOUNT_MISMATCH ? 'AMOUNT_MISMATCH'
              : 'RECON_VERSION_CORRECTED');
        for (const share of prev.shares) {
          const e = this._addAccountEntry({
            kind: 'RECON_REVERSAL',
            subjectId: share.subjectId,
            signedAmount: -share.amount,
            at,
            source: {
              type: 'RECON_CREDIT_REVERSAL',
              reconLineId: line.reconLineId,
              channel: eff.channel,
              lineNo: eff.lineNo,
              version: eff.version,
              reason,
              reversedCreditEntryIds: [...(prev.creditEntryIds || [])],
              originalReceiptId: prev.receiptId || null,
            },
          });
          reversalEntryIds.push(e.entryId);
        }
        this.log('recon.creditReversed', {
          reconLineId: line.reconLineId, channel: eff.channel, lineNo: eff.lineNo,
          reason, amounts: prev.shares.map((s) => ({ subjectId: s.subjectId, amount: s.amount })),
          reversalEntryIds,
        });
        line.posted = null;
      }

      if (desired && (!prev || prev.fingerprint !== desired.fingerprint)) {
        const creditEntryIds = [];
        for (const share of desired.shares) {
          const e = this._addAccountEntry({
            kind: 'RECON_CREDIT',
            subjectId: share.subjectId,
            signedAmount: share.amount,
            at,
            source: {
              type: 'RECON_MATCHED_CASH',
              reconLineId: line.reconLineId,
              reconBatchId: eff.batchId || null,
              channel: eff.channel,
              lineNo: eff.lineNo,
              version: eff.version,
              externalRef: eff.externalRef,
              receiptId: desired.receiptId,
              attribution: share.attribution || 'RECEIPT_SUBJECT',
              chargeId: share.chargeId || null,
              billId: share.billId || null,
              settlementId: share.settlementId || null,
            },
          });
          creditEntryIds.push(e.entryId);
        }
        line.posted = {
          fingerprint: desired.fingerprint,
          shares: clone(desired.shares),
          creditEntryIds,
          receiptId: desired.receiptId,
          postedAt: at,
        };
        this.log('recon.creditPosted', {
          reconLineId: line.reconLineId, channel: eff.channel, lineNo: eff.lineNo,
          receiptId: desired.receiptId,
          shares: desired.shares.map((s) => ({ subjectId: s.subjectId, amount: s.amount })),
          creditEntryIds,
        });
      }
    }
  }

  presentReconLine(line) {
    const eff = line.current;
    const match = this._matchReconRow(eff);
    let attribution = [];
    if (match.matchStatus === MATCH_MATCHED && eff.direction === RECON_PAYMENT) {
      const receipt = this._cashReceiptIndex()
        .get(`${eff.channel}::${RECON_PAYMENT}::${eff.externalRef}`) || null;
      attribution = this._attributionForReceipt(receipt);
    }
    const exclusionReason = match.matchStatus === MATCH_MATCHED &&
      eff.direction === RECON_PAYMENT && attribution.length === 0
      ? (match.receipt && match.receipt.late ? 'LATE_CASH_REFUNDED' : 'NO_ATTRIBUTABLE_SUBJECT')
      : null;
    return {
      reconLineId: line.reconLineId,
      channel: eff.channel,
      lineNo: eff.lineNo,
      version: eff.version,
      direction: eff.direction,
      externalRef: eff.externalRef,
      amount: eff.amount,
      action: eff.action,
      status: eff.status,
      effective: eff.status === RECON_ROW_ACTIVE,
      updatedAt: eff.updatedAt,
      batchId: eff.batchId || null,
      matchStatus: match.matchStatus,
      matched: match.matchStatus === MATCH_MATCHED,
      receipt: match.receipt,
      receiptAmount: match.receiptAmount,
      amountDifference: match.amountDifference,
      attribution,
      allocatable: eff.status === RECON_ROW_ACTIVE &&
        eff.direction === RECON_PAYMENT &&
        match.matchStatus === MATCH_MATCHED &&
        attribution.length > 0,
      exclusionReason,
      posted: line.posted ? {
        postedAt: line.posted.postedAt,
        receiptId: line.posted.receiptId,
        creditEntryIds: [...line.posted.creditEntryIds],
        shares: clone(line.posted.shares),
      } : null,
      versionHistory: line.history.map((h) => ({
        version: h.version,
        direction: h.direction,
        externalRef: h.externalRef,
        amount: h.amount,
        action: h.action,
        status: h.status,
        batchId: h.batchId || null,
        recordedAt: h.recordedAt,
      })),
    };
  }

  getReconLine(id) {
    const line = [...this.reconLines.values()].find((l) => l.reconLineId === id);
    if (!line) throw notFound(`对账明细行不存在: ${id}`);
    return line;
  }

  listReconLines(filter = {}) {
    const at = this.at(filter.asOf, 'asOf');
    this._reconcileAndPost(at);
    let items = [...this.reconLines.values()]
      .sort((a, b) => a._seq - b._seq)
      .map((l) => this.presentReconLine(l));
    if (filter.channel) items = items.filter((x) => x.channel === filter.channel);
    if (filter.direction) items = items.filter((x) => x.direction === filter.direction);
    if (filter.matchStatus) items = items.filter((x) => x.matchStatus === filter.matchStatus);
    if (filter.status) items = items.filter((x) => x.status === filter.status);
    if (filter.externalRef) items = items.filter((x) => x.externalRef === filter.externalRef);
    if (filter.lineNo !== undefined && filter.lineNo !== null && filter.lineNo !== '') {
      items = items.filter((x) => String(x.lineNo) === String(filter.lineNo));
    }
    const active = items.filter((x) => x.effective);
    const summary = {
      totalLines: items.length,
      activeLines: active.length,
      byMatchStatus: { [MATCH_MATCHED]: 0, [MATCH_NO_RECEIPT]: 0, [MATCH_AMOUNT_MISMATCH]: 0 },
      activeAmountByDirection: { [RECON_PAYMENT]: 0, [RECON_REFUND]: 0 },
      allocatablePaymentAmount: 0,
    };
    for (const x of active) {
      summary.byMatchStatus[x.matchStatus] = (summary.byMatchStatus[x.matchStatus] || 0) + 1;
      summary.activeAmountByDirection[x.direction] += x.amount;
      if (x.allocatable) summary.allocatablePaymentAmount += x.amount;
    }
    return { items, summary, effectiveNow: at };
  }

  presentReconBatch(batch) {
    const index = this._cashReceiptIndex();
    return {
      reconBatchId: batch.reconBatchId,
      batchNo: batch.batchNo,
      operator: batch.operator,
      channel: batch.channel,
      status: batch.status,
      submittedAt: batch.submittedAt,
      receivedAt: batch.receivedAt,
      rowCount: batch.rowCount,
      rows: batch.rows.map((r) => {
        const m = this._matchContent(r, index);
        return {
          ...r,
          outcome: r.outcome,
          matchStatus: m.matchStatus,
          receiptId: m.receipt ? m.receipt.receiptId : null,
          receiptAmount: m.receiptAmount,
          amountDifference: m.amountDifference,
        };
      }),
    };
  }

  listReconBatches() {
    return [...this.reconBatches.values()]
      .sort((a, b) => a._seq - b._seq)
      .map((b) => this.presentReconBatch(b));
  }

  getReconBatch(id) {
    const b = this.reconBatches.get(id) || this.reconBatchByNo.get(id);
    if (!b) throw notFound(`对账批次不存在: ${id}`);
    return this.presentReconBatch(b);
  }

  _presentAccountEntry(e) {
    return clone(e);
  }

  /**
   * 主体结算账户视图。余额恒等于全部账户条目带符号和：
   *   余额 = 对账入账 - 更正撤回 - 退款扣减 - 在途占用(HELD) - 已划成功 + 失败解除
   * 其中成功行的 HOLD 条目保留（资金已离开平台），失败行追加 RELEASE 冲回，
   * 因而恒等化简为：余额 = 入账净额 - 在途金额 - 已划金额。
   * pendingDeduction = max(0, -余额)，由后续入账冲抵。
   */
  _subjectAccountView(subjectId, asOf) {
    this.getSubject(subjectId);
    const at = this.at(asOf, 'asOf');
    this._reconcileAndPost(at);
    const entries = this.accountEntries.filter((e) => e.subjectId === subjectId);
    const gross = {
      creditedAmount: 0,
      reversalAmount: 0,
      refundDebitedAmount: 0,
      payoutHoldAmount: 0,
      payoutReleaseAmount: 0,
    };
    for (const e of entries) {
      if (e.kind === 'RECON_CREDIT') gross.creditedAmount += e.signedAmount;
      else if (e.kind === 'RECON_REVERSAL') gross.reversalAmount += e.amount;
      else if (e.kind === 'REFUND_DEBIT') gross.refundDebitedAmount += e.amount;
      else if (e.kind === 'PAYOUT_HOLD') gross.payoutHoldAmount += e.amount;
      else if (e.kind === 'PAYOUT_RELEASE') gross.payoutReleaseAmount += e.amount;
    }
    const payoutLines = [];
    let inTransitAmount = 0;
    let paidAmount = 0;
    let failedAmount = 0;
    for (const b of this.payoutBatches.values()) {
      for (const it of b.items) {
        if (it.subjectId !== subjectId) continue;
        payoutLines.push(this._presentPayoutLine(b, it));
        if (it.status === PAYOUT_HELD) inTransitAmount += it.amount;
        else if (it.status === PAYOUT_SUCCESS) paidAmount += it.amount;
        else if (it.status === PAYOUT_FAILED) failedAmount += it.amount;
      }
    }
    const ledgerBalanceAmount = entries.reduce((acc, e) => acc + e.signedAmount, 0);
    return {
      subjectId,
      subjectSnapshot: this.subjectSnapshot(subjectId),
      currency: 'CNY',
      asOf: at,
      creditedAmount: gross.creditedAmount,
      reversalAmount: gross.reversalAmount,
      refundDebitedAmount: gross.refundDebitedAmount,
      payoutHoldAmount: gross.payoutHoldAmount,
      payoutReleaseAmount: gross.payoutReleaseAmount,
      inTransitAmount,
      paidAmount,
      failedAmount,
      ledgerBalanceAmount,
      availableAmount: Math.max(0, ledgerBalanceAmount),
      pendingDeductionAmount: Math.max(0, -ledgerBalanceAmount),
      entries: entries.map((e) => this._presentAccountEntry(e)),
      payoutLines,
      note: '可划款额=当前账户余额（已扣除在途占用与已划金额，负时显示 0）；待抵扣额=余额为负的缺口，由后续对账入账冲抵。退款在发生时即扣减，渠道退款对账不重复扣。',
    };
  }

  listSettlementAccounts(asOf) {
    const ids = new Set([...this.subjects.keys()]);
    for (const e of this.accountEntries) ids.add(e.subjectId);
    for (const b of this.payoutBatches.values()) {
      for (const it of b.items) ids.add(it.subjectId);
    }
    return [...ids].map((id) => this._subjectAccountView(id, asOf));
  }

  _presentPayoutLine(batch, item) {
    return {
      payoutBatchId: batch.payoutBatchId,
      batchNo: batch.batchNo,
      lineNo: item.lineNo,
      subjectId: item.subjectId,
      subjectSnapshot: this.subjectSnapshot(item.subjectId),
      amount: item.amount,
      status: item.status,
      result: item.status === PAYOUT_HELD ? null : item.status,
      channelSerial: item.channelSerial,
      reason: item.reason,
      reportedAt: item.reportedAt,
      paidAt: item.paidAt,
      holdEntryId: item.holdEntryId,
      releaseEntryId: item.releaseEntryId || null,
    };
  }

  presentPayoutBatch(batch) {
    const lines = batch.items.map((it) => this._presentPayoutLine(batch, it));
    const summary = {
      lineCount: lines.length,
      heldCount: lines.filter((l) => l.status === PAYOUT_HELD).length,
      successCount: lines.filter((l) => l.status === PAYOUT_SUCCESS).length,
      failedCount: lines.filter((l) => l.status === PAYOUT_FAILED).length,
      totalAmount: batch.totalAmount,
      heldAmount: lines.filter((l) => l.status === PAYOUT_HELD).reduce((a, l) => a + l.amount, 0),
      successAmount: lines.filter((l) => l.status === PAYOUT_SUCCESS).reduce((a, l) => a + l.amount, 0),
      failedAmount: lines.filter((l) => l.status === PAYOUT_FAILED).reduce((a, l) => a + l.amount, 0),
    };
    return {
      payoutBatchId: batch.payoutBatchId,
      batchNo: batch.batchNo,
      operator: batch.operator,
      status: batch.status,
      createdAt: batch.createdAt,
      issuedAt: batch.issuedAt,
      completedAt: batch.completedAt,
      totalAmount: batch.totalAmount,
      lines,
      summary,
      note: '批次整批校验、整批发出并逐行占用；渠道可按行乱序回报；成功计实付，失败解除占用。',
    };
  }

  getPayoutBatch(id) {
    const b = this.payoutBatches.get(id) || this.payoutBatchByNo.get(id);
    if (!b) throw notFound(`划款批次不存在: ${id}`);
    return b;
  }

  listPayoutBatches(filter = {}) {
    let items = [...this.payoutBatches.values()].sort((a, b) => a._seq - b._seq);
    if (filter.batchNo) items = items.filter((b) => b.batchNo === filter.batchNo || b.payoutBatchId === filter.batchNo);
    if (filter.status) items = items.filter((b) => b.status === filter.status);
    if (filter.subjectId) items = items.filter((b) => b.items.some((it) => it.subjectId === filter.subjectId));
    if (filter.lineStatus) items = items.filter((b) => b.items.some((it) => it.status === filter.lineStatus));
    return items.map((b) => this.presentPayoutBatch(b));
  }

  /**
   * 财务提交划款批次：batchNo 幂等；每个主体一行且不可重复；
   * 全部行都能从各自账户余额扣留时才整批发出并写 PAYOUT_HOLD 占用。
   */
  createPayoutBatch(body = {}) {
    const batchNo = reqStr(body, 'batchNo');
    const operator = optStr(body, 'operator') || 'finance';
    const asOf = this.at(body.asOf);
    const rawLines = body.lines ?? body.items ?? body.rows;
    if (!Array.isArray(rawLines) || rawLines.length === 0) {
      throw bad('划款批次必须包含非空数组 lines，每行 { subjectId, amount }（可带 lineNo）');
    }
    this._reconcileAndPost(asOf);

    const lines = rawLines.map((raw, i) => {
      if (!raw || typeof raw !== 'object') throw bad(`lines[${i}] 必须是 {subjectId, amount} 对象`);
      const subjectId = reqStr(raw, 'subjectId');
      this.getSubject(subjectId);
      const amount = reqInt(raw, 'amount', { min: 1 });
      let lineNo = raw.lineNo ?? raw.line ?? raw.id ?? `L${i + 1}`;
      if (typeof lineNo === 'number') {
        if (!Number.isSafeInteger(lineNo) || lineNo < 1) throw bad(`lines[${i}].lineNo 必须是正整数或非空字符串`);
        lineNo = String(lineNo);
      } else if (isNonEmptyString(lineNo)) {
        lineNo = lineNo.trim();
      } else {
        throw bad(`lines[${i}].lineNo 必须是非空字符串`);
      }
      return { lineNo, subjectId, amount };
    });
    const lineNoSeen = new Set();
    const subjectSeen = new Set();
    for (const l of lines) {
      if (lineNoSeen.has(l.lineNo)) throw bad(`划款批次内行号重复: ${l.lineNo}`);
      lineNoSeen.add(l.lineNo);
      if (subjectSeen.has(l.subjectId)) {
        throw bad(`划款批次内同一结算主体只能有一行: ${l.subjectId}`);
      }
      subjectSeen.add(l.subjectId);
    }
    const sig = JSON.stringify(lines.map((l) => [l.lineNo, l.subjectId, l.amount]));

    // 同批次号重送：同内容返回原批（不重复占用），换内容冲突
    const existing = this.payoutBatchByNo.get(batchNo);
    if (existing) {
      if (existing.sig !== sig) {
        throw conflict('PAYOUT_BATCH_NO_CONFLICT', `划款批次号 ${batchNo} 已提交过不同的主体/金额明细`, { batchNo });
      }
      return { replayed: true, payoutBatch: this.presentPayoutBatch(existing) };
    }

    // 全量余额校验：任一主体不足 → 整批拒绝，不写批次、不占用
    const shortages = [];
    const balances = new Map();
    for (const l of lines) {
      const view = this._subjectAccountView(l.subjectId, asOf);
      balances.set(l.subjectId, view.ledgerBalanceAmount);
      if (l.amount > view.ledgerBalanceAmount) {
        shortages.push({
          lineNo: l.lineNo,
          subjectId: l.subjectId,
          requestedAmount: l.amount,
          ledgerBalanceAmount: view.ledgerBalanceAmount,
          availableAmount: view.availableAmount,
          pendingDeductionAmount: view.pendingDeductionAmount,
        });
      }
    }
    if (shortages.length > 0) {
      throw conflict('PAYOUT_INSUFFICIENT_AVAILABLE',
        '批次中存在主体可划款余额不足；整批未发出、未占用任何金额（不能部分发出）',
        { shortages });
    }

    const payoutBatchId = this.nextId('pob_', 4);
    const items = lines.map((l) => ({
      lineNo: l.lineNo,
      subjectId: l.subjectId,
      amount: l.amount,
      status: PAYOUT_HELD,
      channelSerial: null,
      reason: null,
      reportedAt: null,
      paidAt: null,
      holdEntryId: null,
      releaseEntryId: null,
    }));
    const batch = {
      payoutBatchId,
      batchNo,
      operator,
      status: 'ISSUED',
      createdAt: asOf,
      issuedAt: asOf,
      completedAt: null,
      totalAmount: lines.reduce((a, l) => a + l.amount, 0),
      items,
      sig,
      _seq: ++this.seq,
    };
    this.payoutBatches.set(payoutBatchId, batch);
    this.payoutBatchByNo.set(batchNo, batch);
    for (const it of items) {
      const entry = this._addAccountEntry({
        kind: 'PAYOUT_HOLD',
        subjectId: it.subjectId,
        signedAmount: -it.amount,
        at: asOf,
        source: {
          type: 'PAYOUT_BATCH_HOLD',
          payoutBatchId,
          batchNo,
          lineNo: it.lineNo,
          operator,
        },
      });
      it.holdEntryId = entry.entryId;
    }
    this.log('payout.batchIssued', {
      payoutBatchId, batchNo, totalAmount: batch.totalAmount,
      lines: lines.map((l) => ({ lineNo: l.lineNo, subjectId: l.subjectId, amount: l.amount })),
    });
    return { replayed: false, payoutBatch: this.presentPayoutBatch(batch) };
  }

  _normalizePayoutResult(v) {
    if (v === undefined || v === null) throw bad('结果行缺少 result（SUCCESS 或 FAILED）');
    const s = String(v).trim().toUpperCase();
    if (['SUCCESS', 'SUCCEEDED', 'SUCCESSFUL', 'PAID', 'OK', '成功'].includes(s)) return PAYOUT_SUCCESS;
    if (['FAILED', 'FAIL', 'FAILURE', 'REJECTED', 'ERROR', '失败'].includes(s)) return PAYOUT_FAILED;
    throw bad(`划款结果只能是 SUCCESS 或 FAILED，收到: ${v}`);
  }

  /**
   * 渠道按批次明细行分别/乱序回报最终结果。整份回报先校验后原子落账：
   *  - 待处理行 → 应用 SUCCESS/FAILED；
   *  - 已终态且同结果 → 幂等重放（FAILED 不会二次解除占用）；
   *  - 已终态但异结果 → 409 冲突，整份回报零改动；
   *  - 不检查主体当前余额：对账更正/退款导致余额转负也不得拒收结果。
   */
  reportPayoutResults(id, body = {}) {
    const batch = this.getPayoutBatch(id);
    const at = this.at(body.asOf ?? body.reportedAt, 'asOf');
    const rawResults = body.results ?? body.items ?? body.reports ?? body.lines;
    if (!Array.isArray(rawResults) || rawResults.length === 0) {
      throw bad('结果回报必须包含非空数组 results，每行用 lineNo 或 subjectId 定位并给出 result');
    }
    this._reconcileAndPost(at);

    const seen = new Set();
    const plans = [];
    for (let i = 0; i < rawResults.length; i += 1) {
      const raw = rawResults[i];
      if (!raw || typeof raw !== 'object') throw bad(`results[${i}] 必须是对象`);
      const outcome = this._normalizePayoutResult(raw.result ?? raw.status ?? raw.outcome);
      const lineNoRaw = raw.lineNo ?? raw.line;
      const subjectId = optStr(raw, 'subjectId');
      let item = null;
      if (lineNoRaw !== undefined && lineNoRaw !== null && String(lineNoRaw).trim() !== '') {
        const ln = typeof lineNoRaw === 'number' ? String(lineNoRaw) : String(lineNoRaw).trim();
        item = batch.items.find((it) => it.lineNo === ln) || null;
        if (subjectId && item && item.subjectId !== subjectId) {
          throw bad(`results[${i}] 的 lineNo=${ln} 与 subjectId=${subjectId} 指向不同明细行`);
        }
      } else if (subjectId) {
        item = batch.items.find((it) => it.subjectId === subjectId) || null;
      }
      if (!item) {
        throw notFound(`划款批次 ${batch.payoutBatchId} 中找不到对应明细行`, {
          payoutBatchId: batch.payoutBatchId, lineNo: lineNoRaw ?? null, subjectId: subjectId || null,
        });
      }
      if (seen.has(item.lineNo)) throw bad(`同一份结果回报中明细行重复: ${item.lineNo}`);
      seen.add(item.lineNo);

      if (item.status === PAYOUT_HELD) {
        plans.push({ item, outcome, mode: 'apply', raw });
      } else if (item.status === outcome) {
        plans.push({ item, outcome, mode: 'replay', raw });
      } else {
        throw conflict('PAYOUT_RESULT_CONFLICT',
          `明细行 ${item.lineNo} 已回报最终结果 ${item.status}，不能再回报 ${outcome}（重复结果须一致重送）`,
          { payoutBatchId: batch.payoutBatchId, lineNo: item.lineNo, currentResult: item.status, incomingResult: outcome });
      }
    }

    const applied = [];
    const replayed = [];
    for (const plan of plans) {
      const { item, outcome, mode, raw } = plan;
      if (mode === 'replay') {
        replayed.push({ lineNo: item.lineNo, subjectId: item.subjectId, result: item.status });
        continue;
      }
      item.reportedAt = at;
      if (outcome === PAYOUT_SUCCESS) {
        item.status = PAYOUT_SUCCESS;
        item.channelSerial = optStr(raw, 'channelSerial') ?? optStr(raw, 'serial') ?? optStr(raw, 'channelRef') ?? null;
        item.reason = null;
        item.paidAt = raw.paidAt !== undefined && raw.paidAt !== null ? this.at(raw.paidAt, 'paidAt') : at;
      } else {
        item.status = PAYOUT_FAILED;
        item.reason = optStr(raw, 'reason') ?? optStr(raw, 'message') ?? null;
        const release = this._addAccountEntry({
          kind: 'PAYOUT_RELEASE',
          subjectId: item.subjectId,
          signedAmount: item.amount,
          at,
          source: {
            type: 'PAYOUT_RELEASE_ON_FAILED',
            payoutBatchId: batch.payoutBatchId,
            batchNo: batch.batchNo,
            lineNo: item.lineNo,
            holdEntryId: item.holdEntryId,
            reason: item.reason,
          },
        });
        item.releaseEntryId = release.entryId;
      }
      applied.push({ lineNo: item.lineNo, subjectId: item.subjectId, result: outcome, amount: item.amount });
      this.log('payout.lineResult', {
        payoutBatchId: batch.payoutBatchId, lineNo: item.lineNo,
        subjectId: item.subjectId, result: outcome, amount: item.amount,
      });
    }
    if (batch.items.every((it) => it.status !== PAYOUT_HELD)) {
      batch.status = 'COMPLETED';
      batch.completedAt = at;
    }
    return {
      replayed: applied.length === 0,
      payoutBatch: this.presentPayoutBatch(batch),
      applied,
      replayedResults: replayed,
    };
  }

  // -- 路由 ------------------------------------------------------------------

  handle(method, rawUrl, body = null) {
    const url = new URL(rawUrl, 'http://localhost');
    const path = url.pathname;
    const q = url.searchParams;
    const qs = (k) => (q.get(k) === null ? undefined : q.get(k));
    let m;

    // 惰性到期：任何一次调用都先按服务器时钟推进过期，确保释放占用立即可见
    this._refreshSettlements(this.now());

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
            (!qs('subjectId') || r.subjectId === qs('subjectId') || (r.subjectIds || []).includes(qs('subjectId'))) &&
            (!qs('chargeId') || r.chargeId === qs('chargeId') || (r.chargeIds || []).includes(qs('chargeId'))) &&
            (!qs('paymentId') || r.paymentId === qs('paymentId')) &&
            (!qs('settlementId') || r.settlementId === qs('settlementId'))),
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
    if (method === 'GET' && path === '/api/subsidy-pools') {
      return {
        status: 200,
        body: {
          items: this.listSubsidyPools(qs('asOf'))
            .filter((p) => !qs('subjectId') || p.subjectId === qs('subjectId'))
            .filter((p) => !qs('projectId') ||
              p.coveredProjectIds.length === 0 || p.coveredProjectIds.includes(qs('projectId'))),
        },
      };
    }
    if (method === 'GET' && (m = path.match(/^\/api\/subsidy-pools\/([^/]+)\/balance$/))) {
      const pool = this.getSubsidyPool(decodeURIComponent(m[1]), qs('asOf'));
      return { status: 200, body: { ...pool, balance: pool.allocatableAmount } };
    }
    if (method === 'GET' && (m = path.match(/^\/api\/subsidy-pools\/([^/]+)$/))) {
      return { status: 200, body: this.getSubsidyPool(decodeURIComponent(m[1]), qs('asOf')) };
    }
    if (method === 'GET' && path === '/api/settlements') {
      return {
        status: 200,
        body: {
          items: this.listSettlements(qs('asOf'))
            .filter((s) => !qs('memberId') || s.memberId === qs('memberId'))
            .filter((s) => !qs('status') || s.status === qs('status'))
            .filter((s) => !qs('subjectId') || s.subjectIds.includes(qs('subjectId'))),
        },
      };
    }
    if (method === 'GET' && (m = path.match(/^\/api\/settlements\/([^/]+)\/status$/))) {
      const st = this.getSettlement(decodeURIComponent(m[1]), qs('asOf'));
      return {
        status: 200,
        body: {
          settlementId: st.settlementId,
          settlementNo: st.settlementNo,
          status: st.status,
          expiresAt: st.expiresAt,
          items: st.bills.map((b) => ({
            billId: b.billId, chargeId: b.chargeId, requestId: b.requestId,
            status: b.status, amount: b.amount,
            subsidyAmount: b.subsidyAmount, selfPayAmount: b.selfPayAmount,
            subjectId: b.subjectId,
          })),
        },
      };
    }
    if (method === 'GET' && (m = path.match(/^\/api\/settlements\/([^/]+)$/))) {
      return { status: 200, body: this.getSettlement(decodeURIComponent(m[1]), qs('asOf')) };
    }

    // -- 排课 / 报名 / 补排 / 签到 查询 ---------------------------------------
    if (method === 'GET' && path === '/api/sessions') {
      return {
        status: 200,
        body: {
          items: this.listSessions({
            projectId: qs('projectId') || undefined,
            status: qs('status') || undefined,
            asOf: qs('asOf'),
          }),
        },
      };
    }
    if (method === 'GET' && (m = path.match(/^\/api\/sessions\/([^/]+)$/))) {
      const session = this.getSession(decodeURIComponent(m[1]));
      return { status: 200, body: this.presentSession(session, qs('asOf')) };
    }
    if (method === 'GET' && (m = path.match(/^\/api\/sessions\/([^/]+)\/enrollments$/))) {
      const session = this.getSession(decodeURIComponent(m[1]));
      return {
        status: 200,
        body: {
          sessionId: session.sessionId,
          items: this.listEnrollments({ sessionId: session.sessionId }),
        },
      };
    }
    if (method === 'GET' && path === '/api/enrollments') {
      return {
        status: 200,
        body: {
          items: this.listEnrollments({
            memberId: qs('memberId') || undefined,
            sessionId: qs('sessionId') || undefined,
            originalSessionId: qs('originalSessionId') || undefined,
            projectId: qs('projectId') || undefined,
            status: qs('status') || undefined,
            chargeId: qs('chargeId') || undefined,
            entitlementMonth: qs('entitlementMonth') || undefined,
          }),
        },
      };
    }
    if (method === 'GET' && (m = path.match(/^\/api\/enrollments\/([^/]+)$/))) {
      return { status: 200, body: this.presentEnrollment(this.getEnrollment(decodeURIComponent(m[1]))) };
    }
    if (method === 'GET' && (path === '/api/makeups' || path === '/api/makeup')) {
      return {
        status: 200,
        body: { items: this.listEnrollments({ status: ENR_PENDING_MAKEUP }) },
      };
    }
    if (method === 'GET' && path === '/api/rebook-batches') {
      return { status: 200, body: { items: this.listRebookBatches() } };
    }
    if (method === 'GET' && (m = path.match(/^\/api\/rebook-batches\/([^/]+)$/))) {
      return { status: 200, body: this.getRebookBatch(decodeURIComponent(m[1])) };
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
    if (method === 'POST' && (m = path.match(/^\/api\/billing-subjects\/([^/]+)\/subsidy-pools$/))) {
      const subjectId = decodeURIComponent(m[1]);
      this.getSubject(subjectId);
      if (body && body.subjectId !== undefined && body.subjectId !== subjectId) {
        throw bad(`请求体 subjectId 与路径不一致: ${body.subjectId}`);
      }
      return { status: 201, body: this.createSubsidyPool({ ...(body || {}), subjectId }) };
    }
    if (method === 'POST' && path === '/api/subsidy-pools') {
      return { status: 201, body: this.createSubsidyPool(body || {}) };
    }
    if (method === 'POST' && path === '/api/settlements') {
      const out = this.createSettlement(body || {});
      return { status: out.replayed ? 200 : 201, body: out };
    }
    if (method === 'POST' && (m = path.match(/^\/api\/settlements\/([^/]+)\/pay$/))) {
      return { status: 200, body: this.paySettlement(decodeURIComponent(m[1]), body || {}) };
    }
    if (method === 'POST' && (m = path.match(/^\/api\/settlements\/([^/]+)\/cancel$/))) {
      const out = this.cancelSettlement(decodeURIComponent(m[1]), body || {});
      return { status: 200, body: { replayed: out.replayed, ...out.settlement } };
    }

    // -- 渠道对账 -------------------------------------------------------------
    if (method === 'POST' && path === '/api/recon/batches') {
      const out = this.submitReconBatch(body || {});
      return { status: out.replayed ? 200 : 201, body: out };
    }
    if (method === 'GET' && path === '/api/recon/batches') {
      return { status: 200, body: { items: this.listReconBatches() } };
    }
    if (method === 'GET' && (m = path.match(/^\/api\/recon\/batches\/([^/]+)$/))) {
      return { status: 200, body: this.getReconBatch(decodeURIComponent(m[1])) };
    }
    if (method === 'GET' && path === '/api/recon/lines') {
      return {
        status: 200,
        body: this.listReconLines({
          channel: qs('channel'),
          direction: qs('direction'),
          matchStatus: qs('matchStatus'),
          status: qs('status'),
          externalRef: qs('externalRef'),
          lineNo: qs('lineNo'),
          asOf: qs('asOf'),
        }),
      };
    }
    if (method === 'GET' && (m = path.match(/^\/api\/recon\/lines\/([^/]+)$/))) {
      const line = this.getReconLine(decodeURIComponent(m[1]));
      this._reconcileAndPost(qs('asOf') ? this.at(qs('asOf'), 'asOf') : this.now());
      return { status: 200, body: this.presentReconLine(line) };
    }

    // -- 主体结算账户（入账/扣减来源、在途、已划、可划款、待抵扣） -------------
    if (method === 'GET' && path === '/api/settlement-accounts') {
      return { status: 200, body: { items: this.listSettlementAccounts(qs('asOf')) } };
    }
    if (method === 'GET' && (m = path.match(/^\/api\/settlement-accounts\/([^/]+)$/))) {
      return { status: 200, body: this._subjectAccountView(decodeURIComponent(m[1]), qs('asOf')) };
    }

    // -- 模拟批次划款 ----------------------------------------------------------
    if (method === 'POST' && path === '/api/payout-batches') {
      const out = this.createPayoutBatch(body || {});
      return { status: out.replayed ? 200 : 201, body: out };
    }
    if (method === 'GET' && path === '/api/payout-batches') {
      return {
        status: 200,
        body: {
          items: this.listPayoutBatches({
            batchNo: qs('batchNo'),
            status: qs('status'),
            subjectId: qs('subjectId'),
            lineStatus: qs('lineStatus'),
          }),
        },
      };
    }
    if (method === 'POST' && (m = path.match(/^\/api\/payout-batches\/([^/]+)\/results$/))) {
      return { status: 200, body: this.reportPayoutResults(decodeURIComponent(m[1]), body || {}) };
    }
    if (method === 'GET' && (m = path.match(/^\/api\/payout-batches\/([^/]+)$/))) {
      return { status: 200, body: this.presentPayoutBatch(this.getPayoutBatch(decodeURIComponent(m[1]))) };
    }

    // -- 排课 / 报名 / 停课补排 / 签到 操作 -----------------------------------
    if (method === 'POST' && path === '/api/sessions') {
      return { status: 201, body: this.createSession(body || {}) };
    }
    if (method === 'POST' && path === '/api/enrollments') {
      const sessionId = reqStr(body || {}, 'sessionId');
      const out = this.enrollSession(sessionId, body || {});
      return { status: 201, body: out };
    }
    if (method === 'POST' && (m = path.match(/^\/api\/projects\/([^/]+)\/sessions$/))) {
      const projectId = decodeURIComponent(m[1]);
      const payload = { ...(body || {}) };
      if (payload.projectId !== undefined && payload.projectId !== projectId) {
        throw bad(`请求体 projectId 与路径不一致: ${payload.projectId}`);
      }
      payload.projectId = projectId;
      return { status: 201, body: this.createSession(payload) };
    }
    if (method === 'POST' && (m = path.match(/^\/api\/sessions\/([^/]+)\/cancel$/))) {
      return { status: 200, body: this.cancelSession(decodeURIComponent(m[1]), body || {}) };
    }
    if (method === 'POST' && (m = path.match(/^\/api\/sessions\/([^/]+)\/(enrollments|enroll)$/))) {
      const out = this.enrollSession(decodeURIComponent(m[1]), body || {});
      return { status: 201, body: out };
    }
    if (method === 'POST' && (m = path.match(/^\/api\/sessions\/([^/]+)\/(check-in|checkin|check-ins)$/))) {
      return { status: 200, body: this.checkInAtSession(decodeURIComponent(m[1]), body || {}) };
    }
    if (method === 'POST' && (m = path.match(/^\/api\/enrollments\/([^/]+)\/(check-in|checkin|check-ins)$/))) {
      return { status: 200, body: this.checkInEnrollment(decodeURIComponent(m[1]), body || {}) };
    }
    if (method === 'POST' && (path === '/api/makeups/rebook' || path === '/api/makeup/rebook' ||
      path === '/api/makeups' || path === '/api/rebook-batches')) {
      return { status: 200, body: this.rebookBatch(body || {}) };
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
      scheduling: {
        description: '排课/报名/停课补排/签到（详见 README「排课、报名、停课补排与签到」）；完整可复跑演示见 scripts/scheduling-demo.js 与 npm run scheduling-demo',
        createSession: {
          method: 'POST',
          path: '/api/sessions',
          body: { projectId: 'P-A', startAt: '2026-11-10T10:00:00Z', capacity: 20, asOf: '2026-10-12T00:00:00Z' },
        },
        enroll: {
          method: 'POST',
          path: '/api/sessions/ses_0001/enrollments',
          body: { memberId: 'M001', chargeId: this.seededChargeIds.M001, asOf: '2026-10-05T00:00:00Z' },
        },
        cancelSession: { method: 'POST', path: '/api/sessions/ses_0001/cancel', body: { reason: '停开', asOf: '2026-10-10T00:00:00Z' } },
        rebook: {
          method: 'POST',
          path: '/api/makeups/rebook',
          body: { asOf: '2026-10-21T00:00:00Z', items: [{ enrollmentId: 'enr_00001', preferences: ['ses_0002', 'ses_0003'] }] },
        },
        checkIn: { method: 'POST', path: '/api/enrollments/enr_00001/check-in', body: { asOf: '2026-11-10T10:00:00Z' } },
        query: ['GET /api/sessions', 'GET /api/sessions/:id', 'GET /api/enrollments', 'GET /api/enrollments/:id', 'GET /api/makeups', 'GET /api/rebook-batches'],
        refundLink: 'POST /api/charges/:chargeId/refund 成功后自动撤销该账款支持的全部待补/未签到报名；已有签到返回 409 REFUND_BLOCKED_BY_CHECKIN',
      },
      reconPayout: {
        description: '渠道对账明细（版本化、幂等、唯一流水）+ 主体结算账户 + 模拟批次划款；完整故事见 scripts/recon-payout-demo.js（npm run recon-demo）与 tests/recon-payout.test.js',
        submitReconBatch: {
          method: 'POST',
          path: '/api/recon/batches',
          body: {
            batchNo: 'RECON-WX-0001',
            channel: 'wechat',
            asOf: '2026-12-02T10:00:00Z',
            rows: [
              { lineNo: 'L001', version: 1, direction: 'PAYMENT', externalRef: 'wx-xxx', amount: 20000 },
              { lineNo: 'L002', version: 1, direction: 'REFUND', externalRef: 'wx-xxx-REFUND-REF-0001', amount: 20000 },
            ],
          },
        },
        queryReconLines: 'GET /api/recon/lines?matchStatus=NO_RECEIPT|AMOUNT_MISMATCH|MATCHED&channel=&direction=',
        accounts: ['GET /api/settlement-accounts', 'GET /api/settlement-accounts/subj_old'],
        createPayoutBatch: {
          method: 'POST',
          path: '/api/payout-batches',
          body: {
            batchNo: 'PAY-20261202-001',
            operator: 'finance-wang',
            asOf: '2026-12-02T11:00:00Z',
            lines: [
              { lineNo: 'P1', subjectId: 'subj_old', amount: 100000 },
              { lineNo: 'P2', subjectId: 'subj_new', amount: 15000 },
            ],
          },
        },
        reportResults: {
          method: 'POST',
          path: '/api/payout-batches/pob_0001/results',
          body: { results: [{ lineNo: 'P2', result: 'SUCCESS', channelSerial: 'bank-ok-1' }, { subjectId: 'subj_old', result: 'FAILED', reason: '账户名不符' }] },
        },
        queryPayouts: ['GET /api/payout-batches', 'GET /api/payout-batches/:id'],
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
        send(err.status, {
          error: {
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
        });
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
