# Voucher issuance: shared vs. duplicated code

## IMPORTANT — the three primary sources of unpaid vouchers

**Every unpaid voucher in this system is born in exactly one of three places. There are no
others. All three must stay in sync: a voucher issued from any of them must come out
indistinguishable from one issued by the other two, given the same inputs.**

| # | Where a user does it | Code path | Shares `create()`? |
|---|---|---|---|
| **1** | **`/fee-challan` page** — single issuance | `VouchersController.create()` → **`VouchersService.create()`** | ✅ yes |
| **2** | **Bulk voucher page** — bulk job | `BulkVoucherJobsService.processWorkItem()` → **`VouchersService.create()`** (per student, `bulkVoucherJobId` threaded through) | ✅ yes |
| **3** | **Split** — generating a new balance voucher | **`VouchersService.splitPartiallyPaid()`** | ❌ **no — hand-maintained duplicate** |

**(1) and (2) share real code.** Any change to `VouchersService.create()` automatically applies to
both single and bulk issuance. Bulk needs no separate edit.

**(3) does NOT call `create()`.** It runs its own `tx.vouchers.create()` calls and hand-mirrors
`create()`'s field-setting conventions — you'll find comments throughout `splitPartiallyPaid()`
like "mirrors create()" and "mirror the single-issuance form" that say so explicitly. This is a
known, accepted duplication, not an oversight.

### The rule this file exists to state

**Any change to voucher-issuance behavior — new fields, watermarks, due/validity date policy,
status defaults, head selection, arrears/supersession handling, anything that affects what a
newly-created voucher row looks like — must be made in both `VouchersService.create()` and
`VouchersService.splitPartiallyPaid()`.** They do not share code, only shared conventions
enforced by comments and human discipline.

### Sync checklist — run all three after any issuance change

1. Issue a single voucher from `/fee-challan`.
2. Issue the same student through a bulk job.
3. Split a `PARTIALLY_PAID` voucher and inspect the new balance voucher.

Compare the three resulting rows: same status defaults, same date policy, same head set and
ordering, same totals, same watermark flags, same PDF columns written. A field that appears on
one and not the others is a bug in this rule, not a feature of that flow.

A pre-existing, unrelated example of what happens when this isn't done: the `due_date`/
`validity_date` *default* (when the user hasn't typed one in) is computed three different, non-
shared ways across the frontend — `+10/+15 days` in the single-issuance form, no default in the
bulk job config, and "inherit from original" in the split settings panel. That drift already
exists; this task didn't need to fix it, just don't add to the pile.

## Regenerate reissues through `create()` (TAFSD-550, Rule B)

Regenerate on a student's **latest** voucher is not a fourth source: `POST /vouchers/:id/regenerate`
→ `regenerateVoucher()` builds a `CreateVoucherDto` from the voucher (student, class, campus,
section, fee date, academic year, month, its heads as `orderedFeeIds`) plus the caller's
issuance settings (`RegenerateVoucherDto`, picked from `CreateVoucherDto`) and calls `create()`.
Same fee date, so supersession voids the old voucher and links it (Rule A). Guards: latest only
(same ordering as `remove()`), status `UNPAID`/`OVERDUE`/`EXPIRED`, a fee date, an issue date not
before the old one, not every head waived. Anything else on the Vouchers page gets the old
PDF-only "Refresh PDF" (`generate-pdf` with `regenerate: true`). `regenerate-voucher.spec.ts`,
`test/db/voucher-regenerate.db-spec.ts`.

## PAY IMMEDIATELY — the rules

A voucher issued to a student who has not paid their last two vouchers is a **PAY IMMEDIATELY**
voucher. These rules apply **identically in all three sources above** — single, bulk, and the
split balance voucher. If a change makes one of them behave differently, the change is wrong.

### Rule 1 — when a voucher is PAY IMMEDIATELY

Look only at the student's **arrears** — unpaid heads whose `fee_date` is **strictly before** the
new voucher's own `fee_date`. **Ignore the current fee_date.** Arrears come from
`computeArrears()` and nowhere else (it already excludes `PAID`, `DISCOUNT`, `WAIVED`, surcharge
and discount rows, and heads with nothing outstanding).

The voucher is PAY IMMEDIATELY when those arrears span **both**:

- **at least 2 different `fee_date`s**, and
- **at least 2 different target months** (distinct `(academic_year, target_month)`).

Two fee_dates with two target months means two vouchers were issued to the family and neither
was paid. **Both conditions are required** — this is the part that is easy to get wrong:

| Arrears | Fee dates | Target months | PAY IMMEDIATELY? |
|---|---|---|---|
| Aug voucher + Sep voucher unpaid | 2 | 2 | **yes** |
| Aug, Sep, Oct, Nov all unpaid | 4 | 4 | **yes** |
| A whole year billed on **one** fee_date, unpaid | 1 | 12 | **no** — one unpaid voucher |
| Two fee_dates for the same month | 2 | 1 | **no** |
| Only last month unpaid | 1 | 1 | no |

The annual-billing row is real: counting target months alone (the first implementation did)
wrongly flagged 25 of the 550 students with arrears on 2026-09-11.

Any outstanding balance counts as unpaid — a Rs 50 leftover on an old head still makes that
fee_date an unpaid voucher. That is the rule as specified, not a rounding bug.

### Rule 2 — what a PAY IMMEDIATELY voucher gets

- **Default `due_date` = `validity_date` = `issue_date` + 4 days; if that is a Sunday, + 5 (the
  Monday).** Sundays in between are *not* skipped — only a Sunday due date moves. The due date is
  never a Sunday. (Until TAFSD-174 every Sunday in the window was skipped; that rule is gone.)

  | Issued | +4 lands on | Due | Offset |
  |---|---|---|---|
  | Sun | Thu | Thu | +4 |
  | Mon | Fri | Fri | +4 |
  | Tue | Sat | Sat | +4 |
  | Wed | ~~Sun~~ | Mon | +5 |
  | Thu | Mon | Mon | +4 |
  | Fri | Tue | Tue | +4 |
  | Sat | Wed | Wed | +4 |

  Computed only by `payImmediateDueDate()`, in UTC (`getUTCDay() === 0` is Sunday — the columns
  are `@db.Date` at UTC midnight).

  **The issuer may override it.** All three sources accept `pay_immediately_custom_dates: true`
  (`CreateVoucherDto`, `StartBulkJobDto`, `SplitPartiallyPaidDto`). With it, the voucher keeps the
  due/validity dates the caller sent; the watermark and `pay_immediately = true` still apply.
  Without it (the default, and every caller that predates it) the dates above are forced. The
  webapp prefills the default and only sends the flag when the admin ticks "use my own dates":
  `/fee-challan` asks `GET /v1/vouchers/pay-immediate-preview`, the split modal asks
  `split-preview`, and bulk offers a job-wide checkbox (it can't preview per student).
- **`vouchers.pay_immediately = true`**, written once at issuance and never recomputed — a
  reprint shows what was issued, even if the family has since paid the older vouchers.
- **One big diagonal red "PAY IMMEDIATELY" watermark across the whole page** — one mark for the
  page, not one per copy, drawn **on top** of everything.

### Rule 3 — the system-settings toggle governs all three

Everything above happens **only while `app_config.pay_immediately_enabled` is `'true'`** —
the "PAY IMMEDIATELY Vouchers" switch on **`/admin/developer`** (SUPER_ADMIN only; also
`PATCH /v1/app-config/pay_immediately_enabled`). Seeded `'false'`. All three sources read the
same key via `isPayImmediateEnabled()`, so flipping it changes single, bulk and split together, on
the very next voucher (no cache). Never add a per-source switch, and never remove the check.

The toggle only decides what **new** vouchers get. Turning it off does not strip the watermark
or dates from vouchers already issued as PAY IMMEDIATELY (Rule 2: `pay_immediately` is frozen).

### Never PAY IMMEDIATELY

- A **PAID** voucher's receipt or a **WAIVED** challan — the watermark is suppressed on those
  renders even if `pay_immediately` is true.
- The split's **PAID receipt** — only the split's **balance** voucher is ever eligible.
- A split with `balance_disposition = DO_NOT_ISSUE` — there is no balance voucher.
- A fully-waived challan (`issueAsWaived`) — it skips `computeArrears()` entirely.
- A voucher with no `fee_date` — no arrears can be computed, in either `create()` or the split.

### Where it is enforced — one rule, three sources

The rule is written **once**, as module-level functions at the top of `vouchers.service.ts`:
`isPayImmediate()` (Rule 1), `payImmediateDueDate()` (Rule 2 dates), and the constants
`PAY_IMMEDIATE_MIN_UNPAID_VOUCHERS` / `PAY_IMMEDIATE_DUE_DAYS`. Each source calls them; **never
re-inline the rule at a call site.**

| # | Source | Where | What it does |
|---|---|---|---|
| 1 | `/fee-challan` single | `create()`, right after `computeArrears()` | `isPayImmediate(arrearsInfo) && isPayImmediateEnabled(tx)` → forces dates, sets `pay_immediately` |
| 2 | Bulk job | same code — bulk calls `create()` once per student | same; decided **per student**, so one bulk job can mix PAY IMMEDIATELY and normal vouchers. The job's `pay_immediately_custom_dates` applies to every PAY IMMEDIATELY voucher it issues |
| 3 | Split balance voucher | `splitPayImmediate()`, called **first** in the split's transaction — before Step 1 re-dates anything | same rule + toggle, arrears relative to the balance voucher's fee_date, read-only; applied to the `unpaid` insert only |

**Why the split decides before Step 1.** `use_nearest_future_fee_date` / `balance_fee_date` move a
partially-paid head's balance to a later fee_date. Checking afterwards made the answer depend on
where that bookkeeping option filed the balance; whether the family has two unpaid vouchers
must not.

**Deposit page prefill.** `GET /v1/vouchers/:id/split-preview?issue_date=YYYY-MM-DD` →
`previewSplitPayImmediate()` calls the same `splitPayImmediate()` and `payImmediateDueDate()`,
so the split modal can prefill the default due/validity date (editable once the admin opts into custom dates). It
writes nothing. Never compute the rule in the webapp — ask this endpoint.

**The watermark is decided in `prepareVoucherPdfData()`, from the voucher row** —
`pay_immediately && !paidStamp && !waived`. Callers do not pass it. It used to be a parameter,
and the split's balance-voucher render forgot to pass it: the voucher was stored
`pay_immediately = true` with the 4-day dates but downloaded **without** the watermark. Deriving
it from the row means every render path (single, bulk, split, regenerate, reprint) agrees.

### Watermark rendering — two traps already hit

Both in `FeeChallanPDF.tsx` (mirrored in `FeeChallanPDF_MeezanBank.tsx`):

1. **Z-order.** react-pdf has no `z-index`; it stacks in document order. The watermark must be
   the **last** child of `<Page>` to paint on top. As the first child it sat behind the tables.
2. **Spurious second page.** react-pdf counts an absolute box's overflow when deciding page
   breaks. A full-page-height watermark box made **every** PAY IMMEDIATELY voucher print a blank
   second page. The outer box is clamped to the flow area (`CONTENT_HEIGHT - QR_RESERVE`); the
   inner box carries the full page size for coverage — the same nesting the challan block uses.
   It is not `fixed`, so it stays on page 1 when a long history column overflows to page 2.

### The repeat warning and the REVISED stamp (TAFSD-419, TAFSD-420)

> **Paused (TAFSD-625, 2026-11-28).** Both are off unless switched on in `app_config`:
> `voucher_revised_enabled` (REVISED) and `pay_immediately_repeat_enabled` (FINAL NOTICE). A missing
> row means off. While a stamp is off, no new voucher gets its flag (create, split, regenerate can
> only turn REVISED off), and `prepareVoucherPdfData()` drops it from every render, so vouchers flagged
> before the pause reprint without it. Set the row to `'true'` to bring back everything below
> unchanged. Ordinary PAY IMMEDIATELY (`pay_immediately_enabled`) is not affected.

The stamp is one mark with up to three lines, built only by `voucherStampLines()`
(`voucher-pdf/voucher-stamp.ts`), in this order: **PAY IMMEDIATELY**, **FINAL NOTICE: SERVICES
MAY BE SUSPENDED**, **REVISED**. Like `pay_immediately`, both flags below are frozen on the row
and read in `prepareVoucherPdfData()`, and a PAID receipt or WAIVED challan prints neither.

**`vouchers.pay_immediately_repeat` (the warning).** Decided by `isRepeatPayImmediate()` when the
new voucher is itself PAY IMMEDIATELY and the student's previous live voucher was too and still
owes money. So it applies to the second and every later consecutive one.

- It must be read **before** `create()` step 6, because supersession voids the very voucher it
  looks at.
- Re-issuing the **same fee_date** is the same bill, not an escalation: it keeps the level of the
  voucher it replaces. A split's balance voucher keeps the level of the voucher being split for
  the same reason.
- It follows the `pay_immediately_enabled` toggle automatically, because it requires
  `pay_immediately`.

**`vouchers.is_revised` (REVISED).** Set three ways, and it stays through every reprint:

| Source | How |
|---|---|
| `/fee-challan` single, bulk job | `is_revised` on `CreateVoucherDto` / `StartBulkJobDto` (bulk: job-wide) |
| Split balance voucher | `is_revised` on `SplitPartiallyPaidDto`; **always true when the balance is PAY IMMEDIATELY** |
| Regenerate (latest voucher, TAFSD-550) | `is_revised` on `RegenerateVoucherDto`; the reissue goes through `create()` |
| Refresh PDF (any other voucher) | `is_revised` on `GenerateVoucherPdfDto`, on or off; ignored without `regenerate: true`. Audited |

### Check after touching any of this

1. `npm test -- pay-immediately` — the Rule 1 table and the Rule 2 dates (every issue weekday,
   never a Sunday), including the annual-billing case.
2. With the toggle **on**, issue for a student with two unpaid vouchers from each source:
   `/fee-challan`, a bulk job, and a split's balance voucher. All three: due = validity =
   issue + 4 days, moved to Monday if that is a Sunday (a Wednesday issue is due Monday, a
   Friday issue Tuesday), `pay_immediately = true`, watermark on top, **one page**. Repeat with
   "use my own dates": the typed dates stick, the watermark stays.
3. Same student with the toggle **off**: all three issue normally.
4. A student whose arrears are one annual voucher: never PAY IMMEDIATELY.

If you're adding the next cross-cutting voucher-issuance feature, follow this pattern: write the
rule once, call it from both `create()` and `splitPartiallyPaid()`, and derive any PDF effect from
the voucher row inside `prepareVoucherPdfData()` rather than threading it through callers.

## Worked example: WAIVED heads at issuance

> **Legacy since TAFSD-269.** Heads can no longer be waived before issue — the loose-head
> `POST /student-fees/waive|unwaive` endpoints are gone and `waiveVoucher()` is the only way into
> WAIVED. The issuance handling below stays so existing records still issue and render; no new
> data reaches it. The pattern is still the one to copy.

The fee waiver (`project_fee_head_voucher_waiver`, and **Rule C** in the finance `CLAUDE.md`)
changed what issuance does with a head whose `student_fees.status` is already `WAIVED`. This is
the second template to follow, and it touched the three sources above as follows.

**`create()` — so sources (1) `/fee-challan` and (2) bulk both got it:**

- It used to **reject** the whole request if any id in `orderedFeeIds` was `WAIVED`. It no longer
  does. A waived head now rides on the voucher as a **zero-balance display head**
  (`voucher_heads.waived = true`), so the challan can print it as a green `WAIVED` credit line.
  It is never added to `total_payable_before_due` / `total_payable_after_due` / `total_arrears`,
  and step 4 leaves its `student_fees.status` at `WAIVED` instead of demoting it to `ISSUED`.
- **`issueAsWaived`**: when *every* non-discount head in the payload is already `WAIVED`, the new
  voucher is itself issued as a write-off — `status = 'WAIVED'`, both payable totals forced to 0,
  `waived_at` / `waived_by` / `surcharge_waived` set, and the PDF carries the diagonal `WAIVED`
  watermark.
- **`issueAsWaived` skips `computeArrears()` and `_planFeeDateSupersession()`.** This is the
  subtle one: without the skip, issuing a fully-waived challan would void a real, unpaid
  predecessor voucher by fee-date (Rule A) — a write-off would silently erase money the family
  still owes.
- `_destroyVoucherInTx` STEP 6 excludes waived heads from the `NOT_ISSUED` reset, so deleting the
  voucher leaves them `WAIVED`.

**`splitPartiallyPaid()` — source (3):** a `PARTIALLY_PAID` voucher must never carry a waived head
(a head with any payment cannot be waived, and waiving any head waives the whole voucher, which is
rejected as un-splittable). The head loop therefore **throws** on `sf.status === 'WAIVED'` rather
than silently dropping the head from both output vouchers. That is the deliberate sync decision:
sources (1) and (2) *accept* waived heads, source (3) *rejects* them, because a waived head can
only legally reach source (3) if the voucher family is already corrupt.

**PDF side (shared by all three):** `prepareVoucherPdfData` emits waived heads with
`isWaived` / `waivedAmount`, keeps them out of month-range consolidation and out of the arrears
history, and no longer lists a waived installment as a "missed arrear".

## Holding back for old arrears (TAFSD-639)

A voucher for month M may carry last month's (M-1) unpaid fees. A student who still owes anything
dated M-2 or earlier is **held back**. `old-arrears.ts` is the only definition. It filters
`computeArrears()` by `fee_date` and never recomputes what is owed.

- **Bulk:** `hold_back_arrears` defaults to **true** (`startJob`). Only an explicit `false` issues everyone.
  A held-back student gets a `HELD_BACK_ARREARS` report row and a `voucher_holds` row. The parent gets an
  `ARREARS_HOLD_<YYYY>_<MM>` alert when the job notifies (`send_notification` and not `hold_for_release`).
  The alert links the latest payable released voucher, because old app versions require a `voucher_id`.
  The "held-back" follow-up job checks again by default.
- **Single (`POST /vouchers`):** 409 `{ code: 'OLD_ARREARS', data }` unless `allow_old_arrears` is set.
  The controller checks this, not `create()`, so bulk, regenerate and split are untouched.
- **Release:** nothing writes it. A hold is over once a non-VOID voucher dated on or after its `fee_date`
  exists (`VoucherHoldsService.activeHold`). Parent app: `GET /vouchers/parent/student/:cc/hold`.
- `test/db/bulk-voucher-hold-back-arrears.db-spec.ts`, `old-arrears.spec.ts`, `bulk-voucher-hold-back.spec.ts`.
