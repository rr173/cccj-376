# 公益服务平台 —— 收费主体继受迁移模拟服务

用内存数据模拟“机构继受另一结算主体部分有名收费项目”的完整流程：续期接受、迁移、账款、模拟支付与退款、回执查询。

- 运行时：Node.js 18+（仅标准库，无第三方依赖）
- 金额单位：**分**（整数，避免浮点误差）
- 时间：请求体可带 `asOf` / `paidAt`（ISO 字符串）模拟时钟；缺省取服务器当前时间

## 快速开始

```bash
node server/index.js          # 默认 http://0.0.0.0:3000
PORT=8080 node server/index.js

node scripts/demo.js          # 固定时钟的端到端演示（直接打印每步结果）
node --test tests/            # 运行测试（Node 内置 test runner）
```

## 业务规则与实现位置

| 规则 | 实现 |
| --- | --- |
| 迁移只继受“显式指定”的项目与成员订阅，不支持按名称模糊匹配 | `_validateMigration`：要求 `projects:[{projectId}]` + `subscriptions:[{subscriptionId}]`，出现 `projectNames`/`memberNames`/`name` 一律 400 |
| 迁移以**订阅**为粒度；同项目未列出的成员继续原合同 | 订阅上的 `billingSubjectId` / `billingEffectiveFrom`；出账用 `subjectIdForBilling` |
| 迁移只改变“今后开账”的主体 | 账款、账单、付款请求在开出时固化 `fundingSubjectId` |
| 迁移前已开出的付款请求，迁移后到账仍归原主体 | `payCharge` 取 `charge.fundingSubjectId`，与项目当前主体无关 |
| 迁移后新主体可独立修改未来收费 | `PATCH /api/projects/:id/pricing` 按 `subjectId` 分别定价 |
| 迁移前已接受、尚未开账的续期：按当时金额、原主体开账 | 接受时锁定 `acceptance.amount`；`billAcceptance` 强制使用承诺金额与承诺主体，传其他金额返回 `ACCEPTED_AMOUNT_LOCKED` |
| 已扣款退款必须走原付款渠道回执 | `refundCharge` 校验 `channel` 与 `originalExternalRef`，不符返回 `REFUND_CHANNEL_MISMATCH` / `REFUND_RECEIPT_MISMATCH` |
| 新主体余额不得被记成旧退款 | 退款记在 `payment.payeeSubjectId`（原收款主体）名下；`/api/ledger?subjectId=subj_new` 不含该退款 |
| 不相关成员继续原合同 | 未列入迁移的订阅主体/价格均不变 |
| 撤回迁移只交回“尚未接受金额的未来收费权” | `revokeMigration` 只回滚订阅主体；返回 `returnedFutureBillingRights` |
| 新主体已接受并冻结的续期留在新主体 | `revokeMigration` 不移除 `subjectId === toSubjectId` 的接受记录，返回 `retainedAcceptances` |
| 续期接受与迁移并发时只按一个主体给一次承诺 | `acceptRenewal` 依次判定：期间早于生效月 → 原主体；接受时刻早于迁移创建 → 原主体；否则 → 新主体。一次调用只生成一条接受记录 |
| 同一接受号重试返回原答 | `acceptIdempotency`（`acceptId::subscriptionId`），重放返回 `replayed: true` 与原答复 |

### 迁移生效月与期间口径

- 月度账期：`coverage = { from: 'YYYY-MM', to: 'YYYY-MM' }`
- 年度账期：`coverage = { from: 'YYYY-MM', to: 'YYYY-MM' }`，语义为 `[from, to)`（如 `2026-09 ~ 2027-09` 覆盖 12 个月）
- 迁移从 `effectiveFrom` 月**起**生效，不追溯既往期间

## 接口一览

### 查询

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/demo` | 演示数据与示例请求 |
| GET | `/api/health` | 健康检查 |
| GET | `/api/billing-subjects` | 结算主体 |
| GET | `/api/members` | 成员及其订阅 |
| GET | `/api/projects` | 项目（含各主体价格与当前主体） |
| GET | `/api/subscriptions?memberId=&projectId=` | 订阅 |
| GET | `/api/charges?memberId=&projectId=&subscriptionId=&status=&subjectId=` | 账款 |
| GET | `/api/charges/:id` | 单笔账款（含接受记录） |
| GET | `/api/invoices`、`/api/invoices/:id` | 账单 |
| GET | `/api/payment-requests?memberId=&subjectId=&status=` | 付款请求 |
| GET | `/api/payment-requests/:id` | 单笔付款请求 |
| GET | `/api/payments?chargeId=&subjectId=` | 支付流水 |
| GET | `/api/receipts?kind=PAYMENT|REFUND&subjectId=&chargeId=&paymentId=` | 回执 |
| GET | `/api/receipts/:id` | 单条回执 |
| GET | `/api/refunds?subjectId=&chargeId=` | 退款记录 |
| GET | `/api/acceptances?subscriptionId=` | 续期接受记录 |
| GET | `/api/ledger?subjectId=&projectId=&memberId=` | 主体账目汇总（开票/收款/退款/应收） |
| GET | `/api/migrations`、`/api/migrations/:id` | 迁移详情 |
| GET | `/api/events` | 事件日志（最近 200 条） |

### 操作

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/projects/:projectId/bill` | 出账，见下 |
| PATCH | `/api/projects/:projectId/pricing` | 按主体改价 |
| POST | `/api/subscriptions/:subscriptionId/renewal/accept` | 接受续期 |
| POST | `/api/acceptances/:acceptId/bill` | 将已接受续期开账 |
| POST | `/api/charges/:chargeId/pay` | 模拟支付 |
| POST | `/api/charges/:chargeId/refund` | 退款 |
| POST | `/api/migrations` | 创建迁移 |
| POST | `/api/migrations/:id/revoke` | 撤回迁移 |

## 请求示例

### 出账

```json
POST /api/projects/P-A/bill
{
  "cycle": "monthly",
  "subscriptions": [{ "subscriptionId": "sub_001", "period": "2026-11" }],
  "idempotencyKey": "bill-2026-11",
  "asOf": "2026-10-01T00:00:00Z"
}
```

- `subscriptions` 省略时对项目内全部 ACTIVE 订阅出账
- 幂等键重复提交返回首次结果（`replayed: true`）
- 同一订阅同一期间重复出账返回 `409 DUPLICATE_CHARGE`

### 接受续期

```json
POST /api/subscriptions/sub_001/renewal/accept
{ "acceptId": "REN-100001", "asOf": "2026-09-20T00:00:00Z" }
```

- 迁移前接受：`basis = ACCEPTED_BEFORE_MIGRATION`，`subjectId = subj_old`，金额锁定
- 迁移后接受：`basis = ACCEPTED_UNDER_MIGRATION`，`subjectId = subj_new`，`frozen = true`
- 同一 `acceptId` 重试：`200` 且 `replayed: true`，内容与首次一致

### 创建迁移

```json
POST /api/migrations
{
  "fromSubjectId": "subj_old",
  "toSubjectId": "subj_new",
  "effectiveFrom": "2026-10",
  "projects": [{ "projectId": "P-A" }],
  "subscriptions": [{ "subscriptionId": "sub_001" }, { "subscriptionId": "sub_002" }],
  "idempotencyKey": "mig-1",
  "requestedBy": "admin",
  "asOf": "2026-09-25T00:00:00Z"
}
```

响应中的 `renewalsRetainedByOldSubject` 列出迁移前已接受、将由原主体开账的续期；`requestsIssuedBeforeMigration` 列出仍归原主体的已开付款请求。

### 撤回迁移

```json
POST /api/migrations/mig_001/revoke
{ "reason": "管理员撤回", "asOf": "2026-10-10T00:00:00Z" }
```

响应 `revocation`：
- `returnedFutureBillingRights`：每笔订阅回到原主体，并列出尚未开账、未被接受的未来账款
- `retainedAcceptances`：新主体已接受并冻结的续期，仍留在新主体
- 已开出的账单/付款请求不回滚，其回执仍归开出主体

### 退款

```json
POST /api/charges/charge_00004/refund
{ "amount": 20000, "channel": "wechat", "originalExternalRef": "wx-001" }
```

`channel` 与 `originalExternalRef` 为可选校验参数，一旦提供必须与原付款回执一致。

## 错误格式

```json
{ "error": { "code": "DUPLICATE_CHARGE", "message": "订阅 sub_001 的期间 2026-09~2026-09 已出账（charge_00004）" } }
```

常见状态码：`400 INVALID_REQUEST`、`404 NOT_FOUND`、`409`（业务冲突，如 `DUPLICATE_MIGRATION`、`ACCEPTED_AMOUNT_LOCKED`、`REFUND_CHANNEL_MISMATCH`）。

## 种子数据

| 主体 | 说明 |
| --- | --- |
| `subj_old` | 原结算主体·公益基金会 |
| `subj_new` | 新结算主体·区教育发展中心 |

| 成员 | 订阅 | 项目 | 周期 | 起始 |
| --- | --- | --- | --- | --- |
| M001 张明 | `sub_001` | P-A | 月 200.00 元 | 2026-09 |
| M002 李华 | `sub_002` | P-A | 年 2000.00 元 | 2026-09 |
| M003 王芳 | `sub_003` | P-B | 月 150.00 元 | 2026-10 |
| M004 陈静 | `sub_004` | P-A | 月 200.00 元 | 2026-10 |

种子阶段已为四位成员各开出一笔付款请求（未支付），用于验证“迁移前已开出的请求仍归原主体”。

## 目录

```
server/app.js       领域逻辑 + 路由（Platform.handle 可直接在测试中调用）
server/index.js     HTTP 启动入口
scripts/demo.js     固定时钟端到端演示
tests/              node:test 测试
```
