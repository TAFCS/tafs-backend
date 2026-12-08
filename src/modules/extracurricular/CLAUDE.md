# Extracurricular (EC) fees: rules

TAFSD-605. Extracurricular charges (scouts, co-curriculars, clubs) are billed on
their own vouchers, **never mixed with academic fees**. This module is the whole
flow, kept apart from academic fees: fee heads → class amounts → student charges
→ vouchers → deposits → payment history → reports.

These are fixed rules. If a change breaks one, the change is wrong, not the rule.
The academic finance rules in `tafs-backend/CLAUDE.md` do **not** apply to these
tables, and these rules do not apply to the academic ones.

## Tables

| Table | Twin of | Holds |
|---|---|---|
| `ec_fee_heads` | `fee_types` | name, frequency (MONTHLY / ONE_TIME), months 1–12 |
| `ec_class_fee_schedule` | `class_fee_schedule` | amount per class, head, campus (null = all) and year |
| `ec_student_charges` | `student_fees` | what one student owes for one head in one month, due on a fee date |
| `ec_vouchers` | `vouchers` | the challan: issue date, expiry date, status, totals |
| `ec_voucher_lines` | `voucher_heads` | one charge on one voucher |
| `ec_deposits` | `deposits` | money received against exactly one voucher |
| `ec_deposit_allocations` | `deposit_allocations` | how a deposit splits across lines |

## Rules

1. **Separation.** EC code never reads or writes `vouchers`, `voucher_heads`,
   `voucher_arrear_surcharges`, `student_fees`, `deposits`,
   `deposit_allocations` or `family_credit_ledger`. Academic code never reads
   `ec_*`. Students, campuses, classes, sections and bank accounts are shared
   reference data, read only. So EC dues never reach academic arrears,
   defaulters, fee reports, or the exam-documents dues check. The one bridge is
   UBL (TAFSD-697, below): `UblService` reads academic vouchers and only then
   calls `EcUblService`; EC code still never reads academic tables.
2. **One voucher per charge.** `ec_student_charges.current_voucher_id` is the one
   voucher billing a charge now (live or lapsed); null means NOT_ISSUED. It is
   set only by compare-and-set (`updateMany` where it is null, or equals the old
   id; the count must match, otherwise 409 and roll back).
3. **No arrears, no voiding.** Issuing never changes another voucher. Older open
   vouchers appear only in the challan's side panel ("not included in this
   voucher") and in payment history, never in a total. There is no VOID status.
4. **No due date, no late fee.** A voucher has an issue date and an expiry date
   (valid through the expiry day, Pakistan time) and one payable amount.
5. **EXPIRED and REISSUED are derived, never stored.** Stored statuses are
   UNPAID, PARTIALLY_PAID, PAID, WAIVED. No cron. One helper turns a voucher
   into its shown state, and the same helper builds the list filters.
6. **Money is written in one place** (`recomputeVoucherInTx`): line, charge and
   voucher totals and statuses are re-derived from the allocations, never
   incremented or decremented by hand. It throws if a line would be over-paid.
7. **Deposits** need: voucher UNPAID or PARTIALLY_PAID and not reissued;
   `issue_date ≤ deposit_date ≤ min(today, expiry_date)` (the bank-stamp date, so
   a challan paid before expiry can be recorded later); `0 < amount ≤ balance`,
   each line ≤ its remainder. No excess, no family credit. Every money
   transaction locks the voucher row (`SELECT … FOR UPDATE`).
8. **Reversal in descending order.** Only the latest deposit on a voucher, and
   not on a reissued or waived voucher. Hard delete plus an audit row holding
   the whole deposit, then recompute.
9. **Reissue** is for expired vouchers only: a new voucher for each charge's
   remainder, charges moved old → new by compare-and-set. The old voucher is
   history (REISSUED) and leaves the lapsed totals.
10. **Delete** fixes mistakes: no deposits, not waived, no successor. Charges go
    back to the predecessor (if it was a reissue), otherwise to NOT_ISSUED.
11. **Waive** writes off a voucher's whole remainder with a reason (expired
    vouchers too); unwaive reverses it. Part-paid then waived shows WAIVED.
12. **PDFs.** The paid receipt is written once. The challan says UBL (by CC)
    and 1Bill take it only once no tuition voucher is pending.
    It copies the academic FeeChallanPDF layout and colours exactly: no colour,
    box or field the academic challan lacks. It differs only where the rules
    above say so (title line, Validity instead of Due Date and in the Due Date's red, no late-fee rows,
    other open EC vouchers instead of arrears, the EC policies). TAFSD-701: it
    also carries what the academic challan has added since: the space under the
    school name, the GROUP line, and on a UBL-bank voucher the zero-padded CC,
    small voucher number and PAYMENT OPTIONS box (not the Meezan box: Meezan
    resolves academic voucher numbers only).
13. **Server-side.** Every rule is enforced in the shared service functions, which
    every path (single, bulk, reissue, pages) goes through; never only in the UI.
14. **Whole rupees.** Every EC amount is a whole number.
15. **Academic year** is stored as `YYYY-YYYY` (`normalizeEcAcademicYear`).
16. **Fee date (TAFSD-687).** Every charge has a `fee_date`, and a head may be
    charged more than once in a month on different fee dates (unique: student,
    head, year, month, fee date). A new charge's fee date is the head's
    `collection_days` day for that month, clamped to the month's end, else the
    1st (`ecDefaultFeeDate`, used by save and bulk assign alike). Voucher issue
    (single and bulk) selects by fee date (`fee_date_from` / `fee_date_to`),
    like academic bulk vouchers. Lines are ordered head, then fee date
    (`ecLineOrder`) and labelled by `ecLineDescriptions`.

17. **UBL (TAFSD-697).** UBL looks a student up by CC. School fees come first:
    while any academic voucher is pending (payable, expired unpaid, or held for
    release) UBL gets the academic answer exactly as before. Once academics are
    clear (no voucher, paid, written off), a CC or a 15-digit 1Bill number
    falls through to the student's open EC vouchers, in the order a super admin
    set on EC UBL Payment Order (`ec_vouchers.ubl_rank`, 1 first; unranked after,
    oldest first; `ecUblOrder`). A reissue keeps its predecessor's rank. UBL pays
    the whole remainder only (1Bill adds its slab charge, which is 1Bill's and
    never booked), books it through `bookEcDepositInTx` (method
    `ubl`, reference = UBL's transaction id), and logs it in `ubl_transactions`
    with `fee_kind = 'EC'` (voucher_id / deposit_id then point at ec_*).

## Where the rules live

| File | Owns |
|---|---|
| `ec-issue.ts` | `createVoucherInTx`: the only way a voucher is created (single, bulk, reissue); `resolveEcBank` |
| `deposits/ec-deposit-book.ts` | `bookEcDepositInTx`: the only way an EC deposit is written (desk and UBL) |
| `ubl/ec-ubl.service.ts`, `ubl/ec-ubl.order.ts` | the UBL queue, next voucher, UBL booking, and the super-admin order |
| `ec-recompute.ts` | `recomputeVoucherInTx` (the only writer of money totals/statuses), `lockEcVoucher` |
| `ec-money.util.ts` | voucher number, remaining, auto/manual split, status from money (pure, unit-tested) |
| `ec-voucher-state.ts` | shown state (EXPIRED / REISSUED derived) and the matching list filter |
| `ec-dates.util.ts` | Pakistan "today", strict date parsing, charge periods per class term |
| `voucher-pdf/EcChallanPDF.tsx` | the challan; bump `EC_PDF_TEMPLATE_VERSION` when it changes |
| `test/db/helpers/ec-invariants.ts` | every money identity, checked from the rows |

Bulk issuance has no job table: the page sends chunks of students to
`POST /ec-vouchers/bulk/issue`, each re-deriving eligibility, so a retry is
harmless and the academic bulk-voucher deploy gate does not apply.

Permanently deleting a student (`staff-editing.service.ts`, hard delete) removes
their EC rows explicitly, children first. A new EC table that points at a
student's EC rows must be added there too, or that delete fails.

## Access

The Extracurricular Fees module (`extracurricular.*` tiles) is granted per
person like every web tile; no role or pack gets it by default. Every route
carries `@RequireAction` / `@RequireAnyAction` / `@RequireAnyTile`; a new route
needs its own action (see the MAINTENANCE note in `tiles.manifest.ts`). Shared
feeders use `EC_LIVE_TILES` (`ec.constants.ts`), which must list exactly the EC
tiles in the manifest. Scope: out of scope is 404.

## Parent app (TAFSD-612)

`parent/ec-parent.controller.ts` (`extracurricular/parent/...`) is the only EC
code a parent login reaches: `JwtParentGuard`, no tiles. Every route checks the
CC is in the caller's family first (a CC that isn't theirs, is soft-deleted or
doesn't exist is the same 403), and a voucher id is matched to that CC (404).
The parent view leaves out staff names, waive reasons, bank-stamp references and
bulk run ids. EC vouchers have no hold / release step: a family sees a voucher
as soon as it exists.

Issuing (single, bulk, reissue) calls `EcVoucherNotifyService.issued` after the
commit, not awaited: one push per student, `type: 'ec_voucher'`, templates
`notif_ec_fee_issued_title` / `_body` (`_disabled` turns it off). Push only, no
feed table. A new issuing path must call it too.
