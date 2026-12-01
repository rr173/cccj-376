# 公益服务平台 —— 收费主体继受迁移 + 排课/报名/停课补排/签到模拟服务

用内存数据模拟公益服务平台的完整流程：

- **收费侧**：机构继受另一结算主体部分有名收费项目的完整流程——续期接受、迁移、账款、模拟支付与退款、回执查询、补助合并结账。
- **排课侧（新增）**：运营为收费项目开设带开始时间与固定容量的场次；会员凭本人已结清且未退款账款（普通付款、补助合并结账均可）按 UTC 自然月资格报名；开课前停开自动转待补；运营批量提交带偏好的补排，按“最大安排数 → 原报名先后 → 偏好序”分配；开课时刻起签到（幂等）；退款联动撤销全部受支持报名并释放席位，已有签到的账款拒绝退款。

- 运行时：Node.js 18+（仅标准库，无第三方依赖）
- 金额单位：**分**（整数，避免浮点误差）
- 时间：请求体可带 `asOf` / `paidAt`（ISO 字符串，时区按 UTC 换算自然月）模拟时钟；缺省取服务器当前时间

## 快速开始

```bash
npm start                       # 或 node server/index.js，默认 http://0.0.0.0:3000
PORT=8080 node server/index.js

npm run demo                    # 收费/迁移/合并结账固定时钟端到端演示
npm run scheduling-demo         # 排课→报名→停开→批量补排→签到→退款联动演示

npm test                        # node --test：自动发现 tests/ 下全部 *.test.js（58 个用例）
npm run test:all                # 等价：node --test tests/*.test.js
# 也可单跑：node --test tests/scheduling.test.js（21 个排课补课用例）
```

> 说明：本机 Node v22 下 `node --test tests/`（把目录作为位置参数）会被当作模块路径而报错；
> 不带参数的 `node --test` 会自动发现 `tests/` 中的测试文件，或用 shell 展开 `tests/*.test.js`。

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

## 排课、报名、停课补排与签到

### 业务口径与实现位置

| 规则 | 实现 |
| --- | --- |
| 运营为**收费项目**开设场次：`startAt`（ISO 开课时间）+ 固定 `capacity`（≥1 整数） | `createSession`；`POST /api/sessions` 或项目别名 `POST /api/projects/:projectId/sessions`；场次号 `ses_0001` |
| 场次可查余位：`remainingSeats = capacity - 有效席位数`，有效席位 = `ENROLLED + CHECKED_IN` | `presentSession` 的 `occupiedSeats/checkedInCount/remainingSeats`；`GET /api/sessions`、`GET /api/sessions/:id`（支持 `?projectId=&status=&asOf=`） |
| 会员凭**本人已结清（`PAID`）且未退款**账款报名；普通付款与补助合并结账到账后的账单都是 `PAID`，均可作凭据 | `enrollSession`：显式 `chargeId` 或省略由服务端自动选择；报名固化 `credentialChargeId` 与凭据快照（含 `settlementId`） |
| 凭据校验：归属同一会员、同一项目、状态 `PAID`、覆盖场次开课 **UTC 自然月** | `CHARGE_MEMBER_MISMATCH` / `CHARGE_PROJECT_MISMATCH` / `CHARGE_NOT_SETTLED` / `CHARGE_MONTH_NOT_COVERED`；UTC 月由 `utcMonthOf`（ISO→UTC 取 YYYY-MM）计算，`+08:00` 跨月按 UTC 归属 |
| 每份订阅在账款覆盖的每个 UTC 自然月有**一次上课资格**；月账覆盖单月，年账沿用 `[from,to)` 覆盖区间（如 `2026-09~2027-09` 覆盖 12 个月） | `coverageIncludesMonth`；资格键 `(subscriptionId, entitlementMonth)`，未撤销报名即占用；重复占用 → `MONTHLY_QUOTA_OCCUPIED` |
| 普通报名使用**场次开课月份**的资格；报名即占用，签到后视为已使用 | 报名写入 `entitlementMonth = session.startMonth`；签到仅改状态，不释放资格 |
| 同一会员在同一场次只能有一个席位 | `_memberSeatInSession`；重复 → `ALREADY_ENROLLED_IN_SESSION`；满员 → `SESSION_FULL` |
| 只能在开课前报名（`asOf < startAt`，截止时刻即关闭） | `SESSION_STARTED`；已停开场次 → `SESSION_CANCELLED` |
| 开课前停开：原有报名全部转 `PENDING_MAKEUP`（待补），释放原场次席位；`originalSessionId` 永不变更 | `cancelSession`：`POST /api/sessions/:id/cancel`；返回 `convertedEnrollmentIds`；重复停开幂等（`replayed:true`）；到点后停开 → `SESSION_ALREADY_STARTED`；已有签到 → `SESSION_HAS_CHECKIN` |
| 补课可跨月，但**始终使用原报名的账款与月份资格**；目标限**同项目、尚未开始的 OPEN 正常场次** | 补排落账只改 `sessionId/status`，`credentialChargeId/entitlementMonth/originalSessionId` 不变；目标校验 `REBOOK_SESSION_PROJECT_MISMATCH` / `REBOOK_SESSION_NOT_OPEN` / `REBOOK_SESSION_STARTED` |
| 运营一次提交一批待补报名及各自按偏好排序的可接受场次 | `rebookBatch`：`POST /api/makeups/rebook`（别名 `POST /api/rebook-batches`），体 `{asOf, operator, items:[{enrollmentId, preferences:[sessionId,...]}]}`；兼容 `rebookings/sessionIds` 等字段名 |
| **批次含无效报名或场次引用时整体拒绝**，有效批次一次生效 | 先全量校验（报名存在且 `PENDING_MAKEUP`、场次存在/同项目/OPEN/未开始、批次内报名与偏好不重复），校验阶段零写入；分配为纯计算后统一落账 |
| 按执行时剩余席位安排尽可能多的报名 | `_rebookMaxAssignments`：源→报名(容量1)→`(会员,场次)`对节点(容量1)→场次节点(容量=剩余席位)→汇的最大流；既有席位先扣容量，既有其他报名（含历史补排）**不参与调整且优先** |
| 同样多方案里，按**原报名先后**（`enrollmentOrder`，即首次报名的全局顺序）逐一优先；每人优先得到**偏好更高**的场次 | 字典序贪心：先求全局最大安排数 K，再按 `enrollmentOrder` 逐个选择“仍能扩展成 K 个安排”的最高偏好场次；偏好全不可行则留待补（`UNASSIGNED / NO_FEASIBLE_SEAT`）。批次 `items` 的提交顺序不影响优先级 |
| 同会员同场次唯一在补排中同样强制（含批次内两条待补、以及目标场已有该会员其他报名） | 流图 `(member,session)` 对节点容量 1 + 既有席位边剔除；被跳过的偏好 `preferenceRank` 反映实际命中的偏好位 |
| 未分到的人继续待补；可再次提交批次；补排后再次停课仍凭**同一份报名**待补 | 未分配仅追加 `REBOOK_BATCH_UNASSIGNED` 历史；再次停开走同一 `cancelSession` 路径；报名 ID 与资格不变，`rebookings[]` 累积每次安排 |
| 从开课时刻起运营可对仍在有效席位的会员确认签到；重复确认只记一次 | `POST /api/enrollments/:id/check-in` 或 `POST /api/sessions/:id/check-in`（`{enrollmentId}` 或 `{memberId}`）；`asOf >= startAt` 才开放，否则 `SESSION_NOT_STARTED`；已签到重放返回 `replayed:true` 与原 `checkedInAt` |
| 待补/已撤销报名不能签到 | `ENROLLMENT_NOT_SEATED` / `ENROLLMENT_REVOKED` |
| 原账款尚无任何签到时，既有退款入口成功退回**任何金额**，须同时撤销该账款支持的全部待补和未签到报名，释放仍占用席位 | 退款钩子统一在 `refundCharge` 与 `refundSettlementBill` 成功路径调用 `_revokeEnrollmentsSupportedByCharge`：报名置 `REVOKED`、`sessionId=null`、记 `refundId/revokeReason=CHARGE_REFUNDED`；响应含 `revokedEnrollmentIds`；普通账款部分退款同样触发 |
| 只要该账款已有一次签到就拒绝退款 | `_assertChargeNoCheckedInEnrollment` → `409 REFUND_BLOCKED_BY_CHECKIN`（在任何退款校验/写入之前）；退款失败不释放报名 |
| 其他账款即使与它共用一笔合并结账也独立处理 | 合并结账退款仍按账单（=账款）逐笔执行，撤销严格按 `credentialChargeId` 过滤；退一张账单不影响同结账其他账单的报名；带签到的账单退款同样被拦 |
| 退款与签到/补排交错按一致业务先后生效 | 每个 API 调用同步、原子：校验通过才写状态；调用顺序即业务先后（配合 `asOf`/模拟时钟）。退款后签到→`ENROLLMENT_REVOKED`；退款后批次含该报名→整批 `REBOOK_ENROLLMENT_NOT_PENDING`；签到后退款→拒绝 |
| API 可查看场次余位及每份报名的原场次、当前安排、签到或撤销状态 | `GET /api/enrollments`（`?memberId=&sessionId=&originalSessionId=&projectId=&status=&chargeId=&entitlementMonth=`）、`GET /api/enrollments/:id`；`GET /api/makeups` 列待补；`GET /api/rebook-batches[/:id]` 列批次结果；报名详情含 `originalSession/currentSession/checkIn/revokedAt/refundId/rebookings/history` |

### 补排分配算法（确定性，可复跑）

1. **校验**：整批所有 `items` 先过一遍业务校验，任一失败抛错且不写任何状态。
2. **最大安排数 K**：把每个待补报名作为源侧容量 1 的节点；每条偏好连到 `(会员, 场次)` 对节点；对节点以容量 1 连到场次节点（保证同会员同场至多一席）；场次节点以“执行时容量 − 现有有效席位”连到汇。BFS 增广求最大流 = K。
3. **字典序最优**：按 `enrollmentOrder`（原报名先后）排序报名；对当前报名按偏好 rank 升序枚举候选场次，把该候选加入锁定（占用容量与 `(会员,场次)` 对），用同一最大流Oracle 求剩余报名最大安排数 `f`；当 `已固定数 + 1 + f === K` 时选该候选（即不牺牲最大安排数的最高偏好）；都不可行则该报名保持待补。
4. **一次落账**：所有决策算出后统一更新报名状态/当前场次/历史与批次记录。

该算法保证：在所有安排数最多的方案中，最早报名者的结果（是否安排、命中第几偏好）字典序最优，然后是次早者，依此类推。简单的“按顺序贪心抢首选”会在“后来者只接受最早者也想要的场次”时少安排人，本实现以 K 为第一目标避免该问题（见 `tests/scheduling.test.js` 中“最大化安排数优先”用例）。

### 排课接口示例

开设场次（也可用 `POST /api/projects/P-A/sessions`）：

```json
POST /api/sessions
{
  "projectId": "P-A",
  "title": "11 月公益课·补课场 A",
  "startAt": "2026-11-10T10:00:00Z",
  "capacity": 20,
  "location": "社区活动中心 3 室",
  "operator": "admin",
  "asOf": "2026-10-12T00:00:00Z"
}
```

会员报名（`chargeId` 可省略，省略时服务端自动选覆盖场次开课月的已结清账款）：

```json
POST /api/sessions/ses_0001/enrollments
{ "memberId": "M001", "chargeId": "charge_00005", "asOf": "2026-10-05T00:00:00Z" }
```

停开（开课前）：

```json
POST /api/sessions/ses_0001/cancel
{ "reason": "讲师临时取消", "operator": "admin", "asOf": "2026-10-10T00:00:00Z" }
```

批量补排（`preferences` 即按偏好从高到低排序的场次 ID）：

```json
POST /api/makeups/rebook
{
  "asOf": "2026-10-21T00:00:00Z",
  "operator": "ops-li",
  "items": [
    { "enrollmentId": "enr_00003", "preferences": ["ses_0002", "ses_0005"] },
    { "enrollmentId": "enr_00001", "preferences": ["ses_0002", "ses_0003"] }
  ]
}
```

响应 `summary` 与每行 `status: ASSIGNED|UNASSIGNED`、`sessionId`、`preferenceRank`；未分到的报名仍为 `PENDING_MAKEUP`。

签到（开课时刻起；重复调用返回 `replayed:true`）：

```json
POST /api/enrollments/enr_00001/check-in
{ "asOf": "2026-11-10T10:00:00Z", "operator": "ops-zhang" }
// 或按场次+会员：POST /api/sessions/ses_0002/check-in { "memberId": "M001", "asOf": "..." }
```

退款联动沿用既有入口，无需新接口：

```json
POST /api/charges/charge_00002/refund
{ "amount": 200000, "asOf": "2026-10-12T00:00:00Z" }
// 200 响应新增 revokedEnrollmentIds: ["enr_00002","enr_00007", ...]
// 若该账款已有签到 → 409 REFUND_BLOCKED_BY_CHECKIN，报名与席位均不变
```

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
| GET | `/api/sessions?projectId=&status=&asOf=` | 场次列表（含余位/占用/签到数） |
| GET | `/api/sessions/:id` | 场次详情（余位、当前席位报名、停开信息、原属本场的待补数） |
| GET | `/api/enrollments?memberId=&sessionId=&originalSessionId=&projectId=&status=&chargeId=&entitlementMonth=` | 报名列表（原场次/当前安排/签到/撤销状态） |
| GET | `/api/enrollments/:id` | 单份报名详情（凭据账款、资格月、偏好与补排历史、签到/撤销） |
| GET | `/api/makeups` | 全部待补（`PENDING_MAKEUP`）报名 |
| GET | `/api/rebook-batches`、`/api/rebook-batches/:id` | 补排批次列表与单批结果 |
| GET | `/api/migrations`、`/api/migrations/:id` | 迁移详情 |
| GET | `/api/events` | 事件日志（最近 200 条，含 `session.*`/`enrollment.*`/`makeup.*`） |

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
| POST | `/api/sessions` | 运营开设场次（`projectId/startAt/capacity`） |
| POST | `/api/projects/:projectId/sessions` | 同上（项目在路径，请求体 `projectId` 须一致） |
| POST | `/api/sessions/:id/enrollments` | 会员报名（`memberId` + 可选 `chargeId` + `asOf`） |
| POST | `/api/sessions/:id/cancel` | 开课前停开：在场报名全部转待补 |
| POST | `/api/sessions/:id/check-in` | 场次维度签到（`enrollmentId` 或 `memberId`） |
| POST | `/api/enrollments/:id/check-in` | 报名维度签到（重复确认幂等） |
| POST | `/api/makeups/rebook` | 批次补排（整批校验、字典序最优分配，一次生效）；别名 `POST /api/rebook-batches` |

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

排课/补课相关冲突码（均为 `409`，除标注 `400/404` 外）：

- 报名凭据：`CHARGE_NOT_SETTLED`（账款未结清/已退款/被结账占用）、`CHARGE_MEMBER_MISMATCH`、`CHARGE_PROJECT_MISMATCH`、`CHARGE_MONTH_NOT_COVERED`、`ELIGIBLE_ENTITLEMENT_NOT_FOUND`、`MONTHLY_QUOTA_OCCUPIED`
- 席位与时间：`ALREADY_ENROLLED_IN_SESSION`、`SESSION_FULL`、`SESSION_STARTED`（开课后报名/停开边界）、`SESSION_CANCELLED`、`SESSION_ALREADY_STARTED`、`SESSION_HAS_CHECKIN`、`SESSION_NOT_STARTED`（签到早于开课）、`ENROLLMENT_NOT_SEATED`（待补签到）、`ENROLLMENT_REVOKED`（退款撤销后签到）
- 补排批次：`REBOOK_ENROLLMENT_NOT_PENDING`（含已分配/已签到/已撤销报名）、`REBOOK_SESSION_PROJECT_MISMATCH`、`REBOOK_SESSION_NOT_OPEN`、`REBOOK_SESSION_STARTED`；场次/报名不存在为 `404 NOT_FOUND`；批次结构、重复报名/偏好为 `400 INVALID_REQUEST`。任一校验失败整批拒绝、零改动
- 退款联动：`REFUND_BLOCKED_BY_CHECKIN`（该账款已有一次签到，任何退款入口拒绝；退款失败不释放报名）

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
package.json                       npm 脚本（start/demo/scheduling-demo/test）
server/app.js                      领域逻辑 + 路由（Platform.handle 可直接在测试中调用）
server/index.js                    HTTP 启动入口
scripts/demo.js                    收费/迁移/合并结账固定时钟端到端演示
scripts/scheduling-demo.js         排课/报名/停开/批量补排/签到/退款联动演示（断言失败即非零退出）
tests/platform.test.js             迁移、续期、退款、并发等测试（37 例）
tests/edge.test.js                 边界与 HTTP 层测试
tests/settlement.test.js           补助合并结账测试
tests/scheduling.test.js           排课/资格/停开/补排算法/签到/退款联动/HTTP/别名（21 例）
```

### 复跑方式

```bash
npm test                 # 自动发现 tests/*.test.js，当前共 58 个用例全部通过
node --test tests/scheduling.test.js   # 只跑排课补课套件
npm run scheduling-demo  # 打印完整业务故事并执行关键断言
```

测试与演示均使用可注入的模拟时钟（`new Platform({ clock })` 或请求体 `asOf/paidAt`），
不依赖网络与真实时间，可任意重复运行；每次新建 `Platform` 即回到种子状态。
