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

### 补助合并结账（新增）

会员一次结清属于自己的多张付款请求（可跨结算主体）。每张账单可指定一个模拟补助池并给出补助金额，其余由会员自付。金额单位仍为**分**。

| 规则 | 实现 |
| --- | --- |
| 运营方可设立模拟补助池：结算主体 + 可用金额 + 任选限定项目 | `POST /api/billing-subjects/:id/subsidy-pools`、`POST /api/subsidy-pools` |
| 补助池必须匹配原付款请求的收款主体及项目限制 | `_poolError`：`POOL_SUBJECT_MISMATCH` / `POOL_PROJECT_MISMATCH` |
| 申请提供结账号、会员、模拟渠道、≥2 张付款请求，可为每张指定池与金额 | `createSettlement`；`paymentChannel` 必须提供 |
| 至少一张账单为纯自付，整单须同时含补助与自付 | `selfPayTotal > 0`，否则 400 |
| 开单即锁定全部付款请求与所需补助额度，有效期 10 分钟 | 账款置 `LOCKED`；池 `lockedAmount +=` 补助额；`expiresAt = asOf + 10min` |
| 任一账单不合格/已付/被占用或任一池余额不足 → 整单不占用 | 先全量校验再提交，失败时不改任何状态 |
| 同一结账号重送同一申请返回原单，账单顺序无关；换内容冲突 | `_sig` 按 `requestId` 排序比对；`SETTLEMENT_NO_CONFLICT` |
| 等待付款期间其他结账与单笔支付都不能占用这些付款请求 | `payCharge` 遇到 `LOCKED` → `PAYMENT_REQUEST_OCCUPIED`；结账校验同样拒绝 |
| 到账前取消或到期即释放全部占用；截止时刻即到期 | `cancelSettlement` / `_expireSettlement`；`asOf >= expiresAt` 即过期 |
| 过期后的可用余额与可结账资格立即反映给调用方 | 所有读取/写入入口先执行 `_refreshSettlements`（惰性到期） |
| 有效期内到账：全部账单一次结清，各按原收款主体入账 | `_completeSettlement`；账单 `PAID`、补助占用转 `usedAmount` |
| 结账详情可查同一笔现金回执及各账单补助/自付明细 | `GET /api/settlements/:id` 的 `cashReceipt`、`bills[].subsidyAmount/selfPayAmount` |
| 模拟渠道以结账号、渠道、唯一外部流水、实付总额通知成功 | `POST /api/settlements/:id/pay`；`PAYMENT_CHANNEL_MISMATCH` / `PAYMENT_AMOUNT_MISMATCH` |
| 每张结账单的有效成功通知只对应一笔外部扣款，重送沿用同一流水 | 已付款重送同流水幂等；换流水 `PAYMENT_REF_REUSED` |
| 流水号在合并结账与单笔支付之间不得复用 | `externalRefIndex` + `_findExternalRefOwner` 双向校验 |
| 取消/到期后收到成功通知：整笔自付款原路退回，保留关联回执 | `_receiveLateCash`；生成迟到扣款回执 + 原路退款回执，`lateCash` |
| 迟到扣款不影响已释放的账单与补助池 | 迟到路径只记回执，不回写 `charge.status` / 池额度 |
| 重复通知不再次入账或退款 | 同流水重放返回同一 `lateCash`；另一流水 `SETTLEMENT_ALREADY_CLOSED` |
| 财务通过既有退款入口全额退回合并结账中的一张账单 | `POST /api/charges/:id/refund` → 内部走 `refundSettlementBill` |
| 补助回原池、自付沿原结账单渠道及现金流水退款，回执可定位账单 | 退款回执带 `billId/chargeId/settlementId`；另有补助回池回执 |
| 重试返回同一退款结果 | `settlementBillRefunds` 按 `chargeId` 缓存，`replayed: true` |
| 退款只影响该账单；各主体账目每笔只计一次 | 退款按账单主体记一次；`ledger` 的 `settlementBills` 按账单分别计入收支 |

> 交错语义：`createSettlement` / `cancelSettlement` / `paySettlement` 每次调用都先按当前时钟推进过期，再按调用时的状态判定。因此“取消 vs 到期 vs 到账”的任意交错，结果都与“以 `asOf` 排序后依次处理”一致（例如截止时刻到账视为到期后的迟到扣款）。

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
| GET | `/api/ledger?subjectId=&projectId=&memberId=` | 主体账目汇总（开票/收款/退款/应收/合并结账） |
| GET | `/api/subsidy-pools?subjectId=&projectId=` | 补助池列表（含占用与可分配余额） |
| GET | `/api/subsidy-pools/:id`、`/api/subsidy-pools/:id/balance` | 单池余额与占用明细 |
| GET | `/api/settlements?memberId=&status=&subjectId=` | 合并结账单列表 |
| GET | `/api/settlements/:id` | 结账详情（账单、现金回执、迟到扣款、退款） |
| GET | `/api/settlements/:id/status` | 结账状态（含各账单状态） |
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
| POST | `/api/billing-subjects/:subjectId/subsidy-pools` | 为结算主体设立补助池 |
| POST | `/api/subsidy-pools` | 同上（主体在请求体） |
| POST | `/api/settlements` | 创建补助合并结账单（锁定占用，10 分钟有效） |
| POST | `/api/settlements/:id/pay` | 模拟渠道到账通知（含迟到扣款原路退回） |
| POST | `/api/settlements/:id/cancel` | 取消结账单并释放占用 |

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

对**合并结账中的账单**，同一入口执行按账单全额退款：补助回原池、自付沿原结账单渠道与现金流水退回，`refund.mode = SETTLEMENT_BILL_FULL`，重试返回同一结果。

### 补助合并结账

设立补助池（任选限定项目，`coveredProjectIds` 省略/空数组表示不限）：

```json
POST /api/billing-subjects/subj_new/subsidy-pools
{ "name": "新主体·P-A 结账专用", "availableAmount": 30000, "coveredProjectIds": ["P-A"] }
```

创建结账单（每张账单的 `subsidyAmount` 可省略 = 纯自付；整个申请至少一张纯自付）：

```json
POST /api/settlements
{
  "settlementNo": "SET-2026-0001",
  "memberId": "M001",
  "paymentChannel": "wechat",
  "asOf": "2026-10-12T00:00:00Z",
  "charges": [
    { "requestId": "pr_00001", "poolId": "pool_001", "subsidyAmount": 8000 },
    { "requestId": "pr_00009", "poolId": "pool_004", "subsidyAmount": 12000 }
  ]
}
```

- 返回 `settlement`，其中 `status = OPEN`、`expiresAt = asOf + 10 分钟`、`selfPayTotal` 为需通知的实付总额
- 同号重送同一申请（账单顺序可打乱）→ `200` 且 `replayed: true`；换内容 → `409 SETTLEMENT_NO_CONFLICT`

到账通知：

```json
POST /api/settlements/stl_00001/pay
{ "channel": "wechat", "externalRef": "wx-set-0001", "amount": 25000, "paidAt": "2026-10-12T00:05:00Z" }
```

- `channel` 必须等于创建时的 `paymentChannel`，`amount`（可选）必须等于 `selfPayTotal`
- 有效期外（已取消/已到期）到达 → 记为 `lateCash`：整笔自付款原路退回并保留回执，账单与补助池不受影响

查询：`GET /api/settlements/:id`、`GET /api/settlements/:id/status`、`GET /api/subsidy-pools/:id/balance`。

## 错误格式

```json
{ "error": { "code": "DUPLICATE_CHARGE", "message": "订阅 sub_001 的期间 2026-09~2026-09 已出账（charge_00004）" } }
```

常见状态码：`400 INVALID_REQUEST`、`404 NOT_FOUND`、`409`（业务冲突，如 `DUPLICATE_MIGRATION`、`ACCEPTED_AMOUNT_LOCKED`、`REFUND_CHANNEL_MISMATCH`、`SUBSIDY_POOL_MISMATCH`、`SUBSIDY_POOL_INSUFFICIENT`、`PAYMENT_REQUEST_OCCUPIED`、`SETTLEMENT_NO_CONFLICT`）。

## 种子数据

| 主体 | 说明 |
| --- | --- |
| `subj_old` | 原结算主体·公益基金会 |
| `subj_new` | 新结算主体·区教育发展中心 |

| 补助池 | 主体 | 可用金额 | 项目限制 |
| --- | --- | --- | --- |
| `pool_001` | `subj_old` | 1000.00 元 | 不限 |
| `pool_002` | `subj_old` | 500.00 元 | 仅 P-A |
| `pool_003` | `subj_new` | 1000.00 元 | 不限 |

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
scripts/demo.js     固定时钟端到端演示（含补助合并结账）
tests/              node:test 测试（platform / edge / settlement）
```
