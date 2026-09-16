# Migration cutover — opening balances

When an association is migrated, the books start on a cutover date (Kralik: 2026-06-01, after the
reseeded May). Everything *before* that date is history (injected ledgers, owner arrears), and
everything *after* it is recorded by the app. Some state straddles the line and needs an explicit
opening value or the derived figures are wrong:

| State | Where the opening lives | How it gets there |
|---|---|---|
| Owner arrears / credits (per BE, fund, unit; principal vs penalty) | `be_opening_balance` → `OPENING_BALANCE` ledger rows | `import-opening-balances.ts` / history injection |
| Penalty aging buckets | `penalty_bucket` | history injection |
| Meter baselines | `meter.opening_index` | community import |
| **Vendor payables** — invoices issued before the cutover and paid after it | `vendor_invoice` with `source: 'OPENING'` | **lazily, when the payment shows up** (see below) |
| **Vendor invoices seeded but already paid before the cutover** | `vendor_payment` with `method: 'OPENING'` | *Plăți → Plătită înainte de migrare* |
| **Cash accounts** (bank RON/EUR, petty cash) | `cash_tx` `kind: ADJUSTMENT`, `refType: OPENING_BALANCE`, one per (account, fund) | *Registru → account → Sold inițial (migrare)* |

Not modelled (decide per association): loans / financing of a campaign, deposits and guarantees held
for others, receivables from invoices the association issues outside the charge model.

## Vendor payables: "paying an opening"

There is no handover list of unpaid supplier invoices. Instead, a payment for an invoice the app has
never seen creates the payable at that moment — a **virtual OPENING invoice** for exactly the amount
paid, settled by that payment. Amount = payment, so partial and lump settlements are right by
construction; the vendor's account and the unpaid list are correct from the cutover on.

- `VendorInvoiceService.createOpeningInvoice` / `payOpening`: `source: 'OPENING'`, real number when
  quoted on the statement (`TMA10/1015495562`) else `OPENING-<VENDOR>-<date>`, `fund_invoice` link,
  **no template, no `community_charge`, no accrual** (`upsertFundSpendLedger` returns early) — the
  expense is already in the injected history, so expense reports (built from `community_charge`) never
  see it. The settlement posts the ordinary `PAYMENT_OUT` cash-lane legs and `CashTx OUT`.
  Idempotent on `provenance.openingKey` (intake uses the bank line key).
- Entry points: intake (bank line → `VENDOR_SETTLEMENT` with `INVOICE_NOT_FOUND` acknowledged and
  `mapping.openingInvoice: true`, drawer checkbox *Plătește o factură dinainte de începerea evidenței*),
  *Plăți → + Plată furnizor → "Factură dinainte de migrare"*, `POST /communities/:id/invoices/opening-payments`.
- The mirror case — a seeded invoice the register already paid before the cutover — is closed by
  `settleAtCutover`: a `vendor_payment` `method: 'OPENING'`, `refId opening:<invoiceId>`, amount =
  outstanding, **no cash row, no ledger legs**. *Plăți* row action *Plătită înainte de migrare*,
  `POST /communities/:id/invoices/:id/settle-at-cutover`. Idempotent per invoice.

## Cash accounts: "Sold inițial"

`getBalances` is Σ `cash_tx`, so an account starts at zero on the first imported movement. Set the
balance on the cutover date per fund (bank money belongs to funds): *Registru → pick the account →
Sold inițial (migrare)* or `POST /communities/:id/cash-accounts/:accountId/opening { fundId|fundCode,
amount, date }`. One row per (account, fund), replaced on every call, `amount: 0` removes it.
`GET /cash-accounts/openings` lists them.

**Statement check.** Every intake batch with bank lines compares the statement's opening (first line's
`balanceAfter − amount`) and closing (`balanceAfter` of the last line) with Σ `cash_tx` of that account
before / through those dates, per account (`intake_batch.stats.balanceCheck`, shown above the review
table). A constant difference across opening and closing = a missing/incorrect opening balance; a
difference that changes between the two = movements inside the window the book lacks or has twice.

**Fund view.** The *Fonduri* ledger panel's cashflow view marks periods before the first `cash_tx` as
"no cash book" and its closing balance starts from the opening rows above — so until the openings are
set, the fund's "Sold de casă" is only the net of post-cutover movements (Kralik: negative).

## Kralik status (2026-09-16)

Openings **posted** (`data/Kralik/cutover.json`, applied with `npx ts-node --transpile-only
src/scripts/apply-cutover.ts Kralik --apply`; dry run without `--apply`; re-runnable):

- Source: the administrator's fund registers for the May cycle (*Registre - 2026-5*, "DE LA 11.06.2026
  PANA LA 13.07.2026") — their *Sold inițial* is the fund cash balance on 11.06.2026, the day our cash
  book starts; the penalties register (01.11.2021 → 27.07.2026) gives PENALIZARI; the bank/casă totals
  on 11.06 are derived from the 13.07 register anchor (bank 237,369.27 / casă 1,464.55) minus our
  11.06–12.07 movements, and confirmed by the 01.07 Libra statement (267,704.78).
- **EXPENSES is the remainder** — the administrator keeps no register for the maintenance fund. His
  fund registers are RON books that already contain the EUR receipts at his fixed **5.175 RON/EUR**,
  so the remainder must be taken against **all** cash, EUR included:
  bank RON 161,389.38 + casă 0.05 + EUR 9,960.28 × 5.175 = 212,933.88 − Σ named funds 224,449.46 =
  **−11,515.58 RON-equivalent**. The maintenance fund runs ~11.5k overdrawn on rehabilitation money —
  a real finding, not an artefact (an earlier reading of −63,060 ignored the EUR balance).
- Posted split (the app keeps currencies apart and never converts): EXPENSES −63,060.08 on the RON
  bank account **plus** 9,960.28 EUR on the EUR account (≈ +51,544 at 5.175) — net ≈ −11,516; the RON
  openings of REABILITARE_1/2/3 include the RON-equivalent of EUR money that physically sits on the
  EUR account. Σ funds = Σ accounts holds per currency. **To clean this up**: obtain the composition of
  the 9,960.28 EUR by fund (his EUR receipts before 11.06), move the EUR opening to those funds and
  reduce their RON openings by the RON-equivalent — two lines in `cutover.json`, re-run the script.
- The same script removed a **duplicated register import**: the April/May import (`CASH_REGISTER`)
  had also booked 01–12.07, which the June import (`CASH_REGISTER_2026_06`) books again — 31 rows,
  net −31,143.69. Owner payments were not duplicated (only cash rows).
- After both: bank on 13.07 = 237,369.27, casă = 1,464.55, and every fund's cash equals the
  administrator's register closing on 13.07; bank on 19.08 = 125,765.10 (statement 125,765.09).
- Open item: the **June-cycle window (13.07 → 10.08)** — totals tie (bank +101,243.57 both sides) but
  per-fund attribution differs (REABILITARE_2 −24,050.21, REABILITARE_3 −15,972.09, REABILITARE_1
  +5,292.24, EXPENSES ≈ +35k, casă +550) against the 10.08 anchors of the July-cycle registers
  (*july.zip*). Needs the June-cycle fund registers (13.07 → 10.08) for a line-level fix, or TRANSFER
  reclassifications dated 09.08.
- Still to close with *Plătită înainte de migrare*: `RUSAVIT-2026-05`, `SCHMIDT-2026-05`,
  `LIBRA-2026-05` and the numberless Libra 12.00. Pre-cutover payables (Aquatim `1015495562`, the three
  contractors) go through the intake's *openingInvoice* path.
- Independent check not yet run: *Situație fonduri luna mai* (per-owner Plătit / Stabilit / Rest de
  plată per fund) vs our per-owner receivables per fund at the May close.
