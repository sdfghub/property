# Architecture — the domain model

The money model of the app: how a vendor bill becomes per-owner debt, how payments and
penalties move it, and which tables are the source of truth vs recomputed views. File
references are `prisma/schema.prisma` unless noted.

## Modules

Registered in `src/app.ts`. The money core is **BillingModule** (`src/modules/billing/*`),
**PeriodModule** (`src/modules/period/*`), **FundModule**, and **FinanceModule** (read-side
dashboards / avizier). `PrismaService` lives in `src/modules/user/prisma.service.ts`.

**Schema is push-style.** There is no `prisma/migrations/` folder — the schema drives the
DB via `prisma db push` (the deploy container runs it on start). ⚠️ `package.json` still
has stale `migrate` references (`prestart: prisma migrate deploy`, `dev:db: prisma migrate
dev`) — don't use those; use `npx prisma db push` (see [local-dev.md](./local-dev.md)).

## 1. Topology (who owes)

`Community` (tenant, holds config JSON: `features`, `paymentAllocation`, `measureModes`,
`penaltyGraceDays`) → `Unit` (apartment) → `BillingEntity` (the billed party; `displayName`
falls back to unit+owner).

Units map to billing entities and to unit groups through **temporal memberships**:
`BillingEntityMember` / `UnitGroupMember` carry a `[startSeq, endSeq]` period range (open
when `endPeriodId` is null). So ownership history is preserved and a BE can hold several
units. `BillingEntityUserRole` links a `User` to a BE with `OWNER` / `RESIDENT` /
`EXPENSE_RESPONSIBLE`.

Topology is imported from `data/<COMM>/def.json`: `src/importers/community/parse.ts`
(`parseCommunity`) → `apply.ts` (`applyCommunityPlan` upserts community, periods, groups,
rules, expense types, units, memberships). Entry: `npm run import:community`.

## 2. Periods (the monthly cycle)

`Period` with status `DRAFT → OPEN → PREPARED → CLOSED` (`PeriodService`,
`src/modules/period/period.service.ts`):

- **`createNext()`** — opens the next OPEN period.
- **`prepare()`** OPEN→PREPARED — in one transaction: reapply payments, run allocations,
  penalty `advance`, `applyChargeOverrides`, **`applyCorrections`**, `computeStatements`.
  Guards: period must have ended and templates/meters/bills be closed. A metered allocation
  with a missing reading **throws here** and blocks the period (see [meters.md](./meters.md)).
- **`approve()`** PREPARED→CLOSED — re-derives overrides and corrections, commits penalty
  buckets.
- **`reject()`** PREPARED→OPEN; **`reopen()`** CLOSED→OPEN (blocked if a *later* period is
  CLOSED; undoes the `CLOSE_*` ledger legs and reverts the penalty-bucket advance).
  Correction *declarations* survive both — their ledger legs are simply re-derived on the
  next `prepare` ([corrections.md](./corrections.md)).

Reopening and re-preparing are **service operations**, not status flips. Outside the UI use
`npm run reopen:period -- <COMM> <YYYY-MM>` / `npm run prepare:period -- <COMM> <YYYY-MM>`
(`src/scripts/{reopen,prepare}-period.ts`, which boot a minimal Nest context and call the
real service). Never `UPDATE period SET status=…` by hand — the ledger and penalty buckets
would be left inconsistent.

Two per-period fields matter for Kralik (see [kralik.md](./kralik.md)):
- **`afisareDate`** — the vendor posting/display date. Penalties accrue over the
  **afisare-to-afisare window** (`prev.afisareDate+1 .. afisareDate`), not the calendar
  month; falls back to start/end dates when null.
- **`waterDifferenceMethod`** — `PROPORTIONAL` (default) or `APA_DIF`; how the cold-water
  building/sub-meter difference is split.

## 3. Funds (money buckets)

`Fund` = a per-community money pot (`EXPENSES`, the `PENALIZARI` penalty earmark, reserve /
repair funds). Allocation config lives in the **`Fund.allocation` JSON** (no dedicated
columns): a `method` (`EQUAL`, `BY_SQM`, `BY_RESIDENTS`, `BY_CONSUMPTION`, plus app-level
rule codes like `BY_CPI` that aren't Prisma enum members) plus, for penalty sources,
`penaltyPerDayPct` (daily rate; presence marks the fund as penalizable, rate may be 0) and
`penaltyFundCode` (where accrued penalty posts, default `PENALIZARI`). `FundService`.

**Fund views** (`GET /communities/:id/funds/:fundId/statement`, `FundStatementService`, the *Fonduri*
tab's ledger panel). Two complementary sources, both starting at the migration cutover:

- **P&L** = `fund_ledger_entry`, lane `ACCRUAL`: `REVENUE` (refType `CLOSE_PREP` → promoted to
  `CLOSE_FINAL` at approve; the fund's share of the month's charges incl. contributions, written by
  `PeriodService.postChargesForStage` in `prepare()`; penalties as `REVENUE` refType
  `PENALTY_CLOSE_*` on the penalty fund), `ADJUSTMENT` (refType `ADJ_CLOSE_*`: charge overrides
  `CHG_OVR_*` + corrections `CORRECTION`, per fund) and `EXPENSE` (refType `FUND_SPEND`, an invoice
  portion linked to the fund, `VendorInvoiceService.upsertFundSpendLedger`). Penalties and
  adjustments are mirrored from the BE ledger by `mirrorFundAccruals` at the end of `prepare()` and
  again at `approve()`; opening balances are deliberately not mirrored. Result = revenue +
  adjustments − expenses. Migrated months have none — their per-fund figures live only in the BE
  ledger (`be_ledger_entry.fund_id`).
- **Cashflow** = `cash_tx` per fund (every row carries a fund), bucketed into periods by the calendar
  day in the period's timezone (`end_date` is 00:00 of the last day). Owner receipts / vendor
  payments / transfers / fees / opening rows, per account currency.
- The fund ledger's **CASH lane** (`PAYMENT` rows written by `applyPayment`, `PAYMENT_OUT` by vendor
  payments) is a partial projection of the cash book — it is **not** a source for anything.
- Lifecycle: fund rows follow the BE ledger — promoted at `approve`, swept at `reject`/`reopen`
  (`sweepFundLedger`), PAYMENT rows rewritten per (payment, period). `npm run ts-node
  src/scripts/verify-fund-ledger.ts <COMM> [--fix]` checks the identities (Σ REVENUE == Σ BE CHARGE
  headers per fund/period, stage vs period status, PAYMENT rows == BE PAYMENT details).
- Receivable per fund = `be_statement.due_end` of the last CLOSED month + ledger tail (the pure ledger
  sum misses the migrated opening arrears).

## 4. Charges & allocation (splitting a bill)

`AllocationService` (`src/modules/billing/allocation.service.ts`, entry `createExpense()`)
takes a vendor/expense amount + a `splits[]` tree (or `ExpenseType.params.splitTemplate`),
resolves the target fund, and recursively allocates leaves. Each leaf's method maps to a
per-unit measure over the period (`BY_RESIDENTS→RESIDENTS`, `BY_SQM→SQM`,
`BY_CONSUMPTION→`meter reading); explicit weights are supported.

It writes one **`CommunityCharge`** (period-level, with `fundId`, `amount`,
`allocationStrategy`, `allocationSnapshot`) + N **`CommunityChargeLine`** rows (the
per-`(BE, Unit)` split). Each line's `allocationSnapshot` records `{ method, expenseType,
splitNodeId, base, unitMeasure, totalMeasure, ... }`.

`allocationSnapshot.expenseType` is the **column key the avizier groups by** — it's stamped
at allocation time and survives later rule/expense-type edits. (This is why the apa-dif
difference needs a separate `splitNodeId`-based column — see [kralik.md](./kralik.md).)

`ExpenseType` (named category → `AllocationRule`), `AllocationRule` (reusable method+params),
and `SplitGroup`/`SplitGroupMember` (named node sets as split bases) round out the config.

## 5. Statements & ledger (the money truth)

Two tiers: an **append-only ledger** (truth) and **recomputed statement snapshots** (views).

**Ledger (durable):**
- `BeLedgerEntry` (+ `BeLedgerEntryDetail` per `(unit, fund)`) — per-BE rows, `kind`
  CHARGE/PAYMENT/ADJUSTMENT, `lane` ACCRUAL/CASH, `refType` (e.g. `CLOSE_PREP`,
  `CLOSE_FINAL`, the `CHG_OVR_*` override legs).
- `CommunityLedgerEntry` / `FundLedgerEntry` (+ details) — community-wide and per-fund.
- `BeOpeningBalance` — migrated/opening arrears per `(period, BE, fund, unit, kind,
  originKey)`, `kind` PRINCIPAL vs penalty.

**Statements (recomputed each prepare/approve):**
- `BeStatement` — per `(BE, period, fund)`: `dueStart, charges, payments, adjustments,
  dueEnd`. `CommunityStatement` is the community rollup.

**The dueEnd → dueStart chain** (`computeStatements`):
```
dueStart = previousClosedPeriod.dueEnd  ?? openingAmount ?? 0
dueEnd   = dueStart + charges − payments + adjustments
```
"Previous" is read live as the most recent **CLOSED** period's `dueEnd`, so reopening/
recomputing an earlier period reflows forward.

**Durable vs recomputed** — important when debugging: `BeLedgerEntry`/detail, `Payment`/
`PaymentApplication`, `PenaltyBucket*`, `ChargeOverride`, `CommunityCharge*` are **durable
truth**. `BeStatement`, `CommunityStatement`, and `runningDue` are **deleted and re-derived
every prepare/approve** — never edit a statement directly; change the ledger and recompute.

### Auditing charges

⚠️ **Audit per-expense, per-entity charges through `community_charge` → `community_charge_line`.**
Those are fine-grained, carry the real expense/method, and equal `be_statement` to the cent.

Do **not** audit via `be_ledger_entry_detail` ALLOC legs: they are a coarse summary whose
`expenseType` is mislabelled (nearly everything shows up as `APA_RECE` or `CURENT_SCARA` —
e.g. one month's "APA_RECE" leg read 4547.20 against a real `apa_rece` of 907.16). Reading
them has produced confident false alarms ("the water difference collapsed", "zero-consumption
commercial units are being billed for water") that vanished as soon as the right table was
queried. The mislabelling itself is cosmetic; the wrong conclusions are not.

## 6. Payments

`Payment` (a received payment from a BE) → `PaymentApplication` (links it to specific
`BeLedgerEntry` charges). When there's no explicit `allocationSpec`, `PaymentService`
spreads it across open charges using a per-community strategy
(`src/modules/billing/payment-allocation.ts`, stored in `Community.paymentAllocation`):

- **`FIFO`** — oldest charge first (default).
- **`LEGAL_PER_PERIOD`** — oldest period first; penalties before principal within a period
  (Cod civil art. 1509).
- **`LEGAL_PENALTIES_FIRST`** — all penalties (oldest-first) before any principal.
- **`FUND_PRIORITY`** — a configured `fundOrder[]`, oldest-first within a fund.

`CashTx` is the **cash book** (per `(account, fund)` movements, IN/OUT), separate from the
accrual ledger; `CashAccount` types BANK/PETTY. `CashService`.

## 7. Penalty aging

`PenaltyBucket` (one durable bucket per penalizable due — a period charge or a migrated
PRINCIPAL opening; per-unit, source `fundId` → `targetFundId` earmark) + `PenaltyBucketPeriod`
(one frozen/committed row per period the bucket is advanced). `PenaltyLedgerService`
(`src/modules/period/penalty-ledger.service.ts`).

Aging is a **path-dependent accrual** — each period advances a bucket from its last
committed state, never re-derived from aggregates. Key fields: `principalOriginal` (cap —
penalty ≤ principal), `seedPenaltyAccrued` (penalty carried at cutover; accrual baseline),
`ratePerDayPct` (rate stamped at creation, else the fund's current rate), `firstPenalDay`
(`dueDate + graceDays + 1`).

Flow: `ensureBuckets()` (create/update for the period's charges) → `advance()` (accrue over
the period's day window, post penalty `CommunityCharge`s, write PROVISIONAL
`PenaltyBucketPeriod`) → `commitPeriod()` at approve (→ COMMITTED) / `revertPeriod()` at
reopen. `seedFromOpenings()` migrates legacy arrears into buckets with a COMMITTED cutover
row.

## 8. Charge overrides

`ChargeOverride` — append-only audit log of an admin overriding a computed fund charge for
a `(community, period, BE, fund)`; latest row wins, `overrideAmount = null` clears it.
Built for penalties but generic. Realized as **two ADJUSTMENT `BeLedgerEntry` legs**
(−computed, +override) so the net survives statement recompute, and **re-derived on every
prepare/approve** (`period.service.applyChargeOverrides`) so it's durable across re-prepare.
Never edit the statement — write/adjust the override. Entry point: `overrideCharge()`
(blocked on CLOSED periods).

## 9. The avizier (the per-owner grid)

`finance.service.ts avizier()` (FinanceModule) builds the period's billing grid. Returns
`{ period, categories, categoryLabels, groups, penaltyFunds, rows, totals }`:

- **categories/columns** — distinct expense categories from `CommunityCharge` (via
  `allocationSnapshot.expenseType` / `source_key`), ordered services → funds → penalties.
- **categoryLabels** — code→label built from the community's `ExpenseType.name` + `Fund.name`
  (plus the display-only `APA_DIF` label). The frontend renders these; it does **not**
  hardcode column labels (see [frontend-conventions.md](./frontend-conventions.md)).
- **groups** — categories mapped to their owning fund group (services→EXPENSES,
  contributions→own fund, penalties→PENALIZARI).
- **penalties** — from the aging ledger per `(BE, source fund)`: this-period (month) and
  cumulative (total). Manual penalty overrides (§8) are folded **into** the penalty figure
  and **out of** the adjustments column so they aren't double-counted.
- **sold/debt** — `soldPrecedent` = `BeStatement.dueStart`; `dueEnd` = closing debt.

Drilldown endpoints (finance controller): `avizier/explain` (per-cell formula),
`explain-sold`, `payments`, `adjustments`, `explain-penalty` (per-bucket), and the override
UI (`POST`/`GET avizier/charge-override`).

## 10. Corrections

Reshuffled cote, credit transfers, penalty write-offs and manual adjustments are stored as
**declarations** (`Correction` rows) whose ledger legs are *derived* — `refType='CORRECTION'`,
re-derived on every prepare/approve, summed into statements like any other leg. Full model,
type table and API: **[corrections.md](./corrections.md)**.

## 11. Meters & measures

`Meter` (device) → `MeterReading` (raw, per device per period) → `PeriodMeasure` (the
per-`(scope, typeCode)` figure allocation consumes, = Σ of that scope's readings of that
type). Allocation **throws** rather than falling back to an equal split when a metered
reading is missing. Full model, the aggregation rule and INDEX/CONSUMPTION modes:
**[meters.md](./meters.md)**.
