// Shapes of GET /communities/:id/funds/:fundId/statement and .../statement/:periodCode/transactions.
// P&L reads fund_ledger_entry's ACCRUAL lane (REVENUE / EXPENSE), cashflow reads cash_tx per fund —
// see docs/architecture.md §3 "Fund views". Mirrored in frontend/.../FundLedgerPanel.tsx.

export type FundStatementPeriod = {
  period: { id: string; code: string; seq: number; status: string; startDate: string; endDate: string }
  /** the period has fund REVENUE rows (was prepared by the app) — P&L is meaningful */
  hasLedger: boolean
  /** revenue = principal + penalties, adjustments = overrides + corrections, result = revenue + adjustments − expenses */
  pl: { revenue: number; adjustments: number; expenses: number; result: number; cumulative: number }
  cash: {
    /** the community's cash book covers this period (first cash_tx ≤ period end) */
    hasBook: boolean
    opening: number
    inOwners: number
    inOther: number
    outVendors: number
    outOther: number
    net: number
    closing: number
    /** Σ fund_ledger PAYMENT rows (collections applied to this fund's charges) — shown for periods without a cash book */
    ownerReceiptsLedger: number
  }
  otherCurrencies: Array<{ currency: string; cashIn: number; cashOut: number; cashClosing: number }>
}

export type FundStatement = {
  fund: { id: string; code: string; name: string; currency: string; totalTarget: number | null; targetPlan: unknown; allocation: unknown }
  /** first period whose P&L rows exist, and first period covered by the cash book */
  ledgerStart: string | null
  cashBookStart: string | null
  totals: {
    plToDate: number
    receivable: number
    receivableLedgerOnly: number
    cashPosition: number
    unpaidPayables: number
    unbucketedCash: { count: number; net: number }
    otherCurrencies: Array<{ currency: string; cashPosition: number }>
  }
  periods: FundStatementPeriod[]
}

export type FundStatementLineKind =
  | 'CONTRIBUTION' | 'VENDOR_INVOICE' | 'EXPENSE' | 'PENALTY' | 'FUND_SPEND' | 'ADJUSTMENT' | 'RESIDUAL'
  | 'OPENING' | 'OWNER_RECEIPT' | 'VENDOR_PAYMENT' | 'TRANSFER' | 'CASH_ADJUSTMENT' | 'OTHER'

export type FundStatementLine = {
  id: string
  lineKind: FundStatementLineKind
  label: string
  sublabel: string | null
  amount: number
  currency: string
  /** + revenue / inflow, − expense / outflow */
  signed: number
  date: string | null
  refType: string | null
  refId: string | null
  count?: number
  account?: { code: string; name: string } | null
}

export type FundStatementTransactions = {
  period: { code: string; hasLedger: boolean; hasBook: boolean }
  view: 'pl' | 'cash'
  lines: FundStatementLine[]
  totals: { plus: number; minus: number; net: number }
  historicReceipts?: { total: number; count: number }
}
