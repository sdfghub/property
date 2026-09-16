import React from 'react'
import { useAuth } from '../../hooks/useAuth'
import { useI18n } from '../../i18n/useI18n'
import { useMetadata, labelOf } from '../../hooks/useMetadata'
import { money } from '../money/money-utils'

// Per-fund ledger: P&L (fund ledger ACCRUAL lane — revenue = the fund's share of the month's charges,
// expenses = invoices linked to the fund) and cashflow (the cash book, cash_tx per fund). Both start at
// the migration cutover; earlier months are history. Row click → the underlying lines.
// Shapes mirror backend src/modules/fund/fund-statement.types.ts.
type StatementPeriod = {
  period: { id: string; code: string; seq: number; status: string; startDate: string; endDate: string }
  hasLedger: boolean
  pl: { revenue: number; adjustments: number; expenses: number; result: number; cumulative: number }
  cash: { hasBook: boolean; opening: number; inOwners: number; inOther: number; outVendors: number; outOther: number; net: number; closing: number; ownerReceiptsLedger: number }
  otherCurrencies: Array<{ currency: string; cashIn: number; cashOut: number; cashClosing: number }>
}
type Statement = {
  fund: { id: string; code: string; name: string; currency: string; totalTarget: number | null }
  ledgerStart: string | null
  cashBookStart: string | null
  totals: { plToDate: number; receivable: number; receivableLedgerOnly: number; cashPosition: number; unpaidPayables: number; unbucketedCash: { count: number; net: number }; otherCurrencies: Array<{ currency: string; cashPosition: number }> }
  periods: StatementPeriod[]
}
type Line = { id: string; lineKind: string; label: string; sublabel: string | null; amount: number; currency: string; signed: number; date: string | null; refType: string | null; refId: string | null; count?: number; account?: { code: string; name: string } | null }
type Transactions = { period: { code: string; hasLedger: boolean; hasBook: boolean }; view: 'pl' | 'cash'; lines: Line[]; totals: { plus: number; minus: number; net: number }; historicReceipts?: { total: number; count: number } }

type View = 'pl' | 'cash'
type Range = 12 | 24 | 0

export function FundLedgerPanel({ communityId, fund, reloadKey = 0 }: { communityId: string; fund: { id: string; code: string; name: string; currency?: string | null }; reloadKey?: number }) {
  const { api } = useAuth()
  const { t, lang } = useI18n()
  const meta = useMetadata()
  const localized = (m: any) => (m ? (lang === 'en' ? m.labelEn || m.label : m.label) : null)
  const lineLabel = (k: string) => localized(meta?.fundStatementLineKinds?.find((m) => m.key === k)) || labelOf(meta?.fundStatementLineKinds, k) || k
  // period statuses are plain i18n keys in this app (lang.ts 'PREPARED' / 'CLOSED' / 'OPEN' / 'DRAFT')
  const statusLabel = (s: string) => t(s as any, s)
  const statusTone = (s: string) => (s === 'OPEN' ? 'positive' : s === 'PREPARED' ? 'warning' : '')

  const [st, setSt] = React.useState<Statement | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [view, setView] = React.useState<View>('pl')
  const [range, setRange] = React.useState<Range>(12)
  const [openCode, setOpenCode] = React.useState<string | null>(null)
  const [tx, setTx] = React.useState<Record<string, Transactions | 'loading' | { error: string }>>({})

  React.useEffect(() => {
    if (!communityId || !fund?.id) return
    let alive = true
    setLoading(true); setError(null); setOpenCode(null); setTx({})
    api.get<Statement>(`/communities/${communityId}/funds/${fund.id}/statement`)
      .then((s: Statement) => { if (alive) setSt(s) })
      .catch((e: any) => { if (alive) { setSt(null); setError(e?.message || t('fundLedger.error', 'Could not load the fund statement')) } })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [api, communityId, fund?.id, reloadKey])

  const ccy = st?.fund.currency || fund.currency || 'RON'
  const fmt = (n: number, c = ccy) => money(n, c)
  const signedTone = (n: number) => (n > 0.005 ? 'positive' : n < -0.005 ? 'negative' : '')

  // newest first; the running columns (cumulative / closing) are computed server-side over all periods
  const visible = React.useMemo(() => {
    if (!st) return []
    const all = [...st.periods].sort((a, b) => b.period.seq - a.period.seq)
    return range ? all.slice(0, range) : all
  }, [st, range])

  const toggleRow = (code: string) => {
    const key = `${code}:${view}`
    const next = openCode === code ? null : code
    setOpenCode(next)
    if (next && !tx[key]) {
      setTx((m) => ({ ...m, [key]: 'loading' }))
      api.get<Transactions>(`/communities/${communityId}/funds/${fund.id}/statement/${code}/transactions?view=${view}`)
        .then((d: Transactions) => setTx((m) => ({ ...m, [key]: d })))
        .catch((e: any) => setTx((m) => ({ ...m, [key]: { error: e?.message || 'error' } })))
    }
  }
  React.useEffect(() => { setOpenCode(null) }, [view])

  const rangeTotals = React.useMemo(() => {
    const z = { revenue: 0, adjustments: 0, expenses: 0, result: 0, opening: 0, inOwners: 0, inOther: 0, outVendors: 0, outOther: 0, net: 0 }
    for (const p of visible) { z.revenue += p.pl.revenue; z.adjustments += p.pl.adjustments; z.expenses += p.pl.expenses; z.result += p.pl.result; z.opening += p.cash.opening; z.inOwners += p.cash.inOwners; z.inOther += p.cash.inOther; z.outVendors += p.cash.outVendors; z.outOther += p.cash.outOther; z.net += p.cash.net }
    return z
  }, [visible])

  if (loading && !st) return <div className="card soft"><div className="muted">{t('common.loading', 'Loading…')}</div></div>
  if (error) return <div className="card soft"><div className="badge negative">{error}</div></div>
  if (!st) return null

  const tot = st.totals
  const cols = view === 'pl'
    ? [t('fundLedger.col.revenue', 'Revenue'), t('fundLedger.col.adjustments', 'Adjustments'), t('fundLedger.col.expenses', 'Expenses'), t('fundLedger.col.result', 'Result'), t('fundLedger.col.cumulative', 'Cumulative')]
    : [t('fundLedger.col.opening', 'Opening'), t('fundLedger.col.inOwners', 'Owner receipts'), t('fundLedger.col.inOther', 'Other in'), t('fundLedger.col.outVendors', 'Vendor payments'), t('fundLedger.col.outOther', 'Other out'), t('fundLedger.col.net', 'Net'), t('fundLedger.col.closing', 'Closing')]

  return (
    <div className="card soft stack" style={{ gap: 10 }}>
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <div>
          <div className="muted">{t('fundLedger.title', 'Fund ledger')}</div>
          <strong>{st.fund.name} <span className="muted">· {st.fund.code}</span></strong>
        </div>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <button type="button" className={`btn small ${view === 'pl' ? 'primary' : 'secondary'}`} onClick={() => setView('pl')}>{t('fundLedger.view.pl', 'P&L')}</button>
          <button type="button" className={`btn small ${view === 'cash' ? 'primary' : 'secondary'}`} onClick={() => setView('cash')}>{t('fundLedger.view.cash', 'Cashflow')}</button>
          <span style={{ width: 8 }} />
          {([12, 24, 0] as Range[]).map((r) => (
            <button key={r} type="button" className={`btn ghost small ${range === r ? 'primary' : 'secondary'}`} onClick={() => setRange(r)}>
              {r === 12 ? t('fundLedger.range.12', '12 months') : r === 24 ? t('fundLedger.range.24', '24 months') : t('fundLedger.range.all', 'All')}
            </button>
          ))}
        </div>
      </div>

      {/* KPIs */}
      <div className="cmd-metrics" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 8 }}>
        <Kpi label={t('fundLedger.kpi.plToDate', 'P&L to date')} value={fmt(tot.plToDate)} tone={signedTone(tot.plToDate)} hint={t('fundLedger.kpi.plToDateHint', 'Revenue + adjustments − expenses since the ledger starts')} />
        <Kpi label={t('fundLedger.kpi.receivable', 'Receivable from owners')} value={fmt(tot.receivable)} tone={tot.receivable > 0.005 ? 'warning' : ''} hint={t('fundLedger.kpi.receivableHint', 'Charged − paid, including migrated arrears')} />
        <Kpi label={t('fundLedger.kpi.cashPosition', 'Cash position')} value={fmt(tot.cashPosition)} tone={signedTone(tot.cashPosition)} hint={st.cashBookStart ? t('fundLedger.kpi.cashHint', { code: st.cashBookStart }) : t('fundLedger.noCashBookYet', 'No cash book yet')} sub={tot.otherCurrencies.map((o) => `${money(o.cashPosition, o.currency)}`).join(' · ') || null} />
        <Kpi label={t('fundLedger.kpi.payables', 'Unpaid invoices on this fund')} value={fmt(tot.unpaidPayables)} tone={tot.unpaidPayables > 0.005 ? 'warning' : ''} />
      </div>
      {tot.unbucketedCash.count > 0 && <div className="badge warning">{t('fundLedger.unbucketedWarning', { n: tot.unbucketedCash.count, amount: fmt(tot.unbucketedCash.net) })}</div>}
      <div className="muted" style={{ fontSize: 12 }}>
        {view === 'pl'
          ? (st.ledgerStart ? t('fundLedger.ledgerStartsAt', { code: st.ledgerStart }) : t('fundLedger.noLedgerYet', 'No prepared month yet — the P&L starts with the first month closed in the app.'))
          : (st.cashBookStart ? t('fundLedger.cashBookStartsAt', { code: st.cashBookStart }) : t('fundLedger.noCashBookYet', 'No cash book yet'))}
      </div>

      {/* per-period table */}
      <div style={{ overflowX: 'auto' }}>
        <table className="table" style={{ fontSize: 12 }}>
          <thead><tr>
            <th>{t('fundLedger.col.period', 'Period')}</th>
            {cols.map((c) => <th key={c} style={{ textAlign: 'right' }}>{c}</th>)}
          </tr></thead>
          <tbody>
            {visible.map((p) => {
              const active = view === 'pl' ? p.hasLedger : p.cash.hasBook
              const isOpen = openCode === p.period.code
              const key = `${p.period.code}:${view}`
              const txd = tx[key]
              const cell = (n: number, strong = false, allowZero = false) => (
                <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', color: !active ? 'var(--muted, #888)' : undefined, fontWeight: strong ? 600 : undefined }}>
                  {!active && !allowZero && Math.abs(n) < 0.005 ? '—' : fmt(n)}
                </td>
              )
              return (
                <React.Fragment key={p.period.id}>
                  <tr onClick={() => active && toggleRow(p.period.code)} style={{ cursor: active ? 'pointer' : 'default', opacity: active ? 1 : 0.6, background: isOpen ? 'var(--field-bg, rgba(0,0,0,0.03))' : undefined }}>
                    <td>
                      <span style={{ fontWeight: 600 }}>{p.period.code}</span>{' '}
                      <span className={`badge ${statusTone(p.period.status)}`} style={{ fontSize: 10 }}>{statusLabel(p.period.status)}</span>
                      {!active && <span className="muted" style={{ fontSize: 11, marginLeft: 6 }}>{view === 'pl'
                        ? (st.ledgerStart && p.period.code < st.ledgerStart ? t('fundLedger.historic', 'history') : t('fundLedger.notPrepared', 'not prepared yet'))
                        : t('fundLedger.noCashBook', 'no cash book')}</span>}
                      {view === 'cash' && !p.cash.hasBook && p.cash.ownerReceiptsLedger > 0.005 && <span className="muted" style={{ fontSize: 11, marginLeft: 6 }}>· {t('fundLedger.receiptsHistoric', 'receipts')} {fmt(p.cash.ownerReceiptsLedger)}</span>}
                      {p.otherCurrencies.length > 0 && <span className="badge secondary" style={{ fontSize: 10, marginLeft: 6 }}>{p.otherCurrencies.map((o) => `${o.currency} ${money(o.cashIn - o.cashOut, o.currency)}`).join(' ')}</span>}
                    </td>
                    {view === 'pl' ? (
                      <>{cell(p.pl.revenue)}{cell(p.pl.adjustments)}{cell(p.pl.expenses)}{cell(p.pl.result, true)}{cell(p.pl.cumulative, true, true)}</>
                    ) : (
                      <>{cell(p.cash.opening)}{cell(p.cash.inOwners)}{cell(p.cash.inOther)}{cell(p.cash.outVendors)}{cell(p.cash.outOther)}{cell(p.cash.net, true)}{cell(p.cash.closing, true, true)}</>
                    )}
                  </tr>
                  {isOpen && (
                    <tr>
                      <td colSpan={cols.length + 1} style={{ padding: '6px 10px 12px', background: 'var(--field-bg, rgba(0,0,0,0.03))' }}>
                        {txd === 'loading' || !txd ? <div className="muted">{t('common.loading', 'Loading…')}</div>
                          : 'error' in txd ? <div className="badge negative">{txd.error}</div>
                          : <TxList d={txd} ccy={ccy} lineLabel={lineLabel} t={t} />}
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              )
            })}
          </tbody>
          <tfoot>
            <tr style={{ fontWeight: 600 }}>
              <td className="muted">{t('fundLedger.rangeTotal', 'Total shown')}</td>
              {view === 'pl'
                ? <>{[rangeTotals.revenue, rangeTotals.adjustments, rangeTotals.expenses, rangeTotals.result].map((n, i) => <td key={i} style={{ textAlign: 'right' }}>{fmt(n)}</td>)}<td /></>
                : <>{[rangeTotals.opening, rangeTotals.inOwners, rangeTotals.inOther, rangeTotals.outVendors, rangeTotals.outOther, rangeTotals.net].map((n, i) => <td key={i} style={{ textAlign: 'right' }}>{fmt(n)}</td>)}<td /></>}
            </tr>
          </tfoot>
        </table>
      </div>
      {visible.length === 0 && <div className="empty">{t('fundLedger.empty', 'No periods')}</div>}
    </div>
  )
}

function Kpi({ label, value, tone, hint, sub }: { label: string; value: string; tone?: string; hint?: string; sub?: string | null }) {
  return (
    <div className="cmd-metric" title={hint || ''} style={{ padding: '8px 10px', border: '1px solid var(--border, rgba(0,0,0,0.08))', borderRadius: 8 }}>
      <div className="cmd-label muted" style={{ fontSize: 11 }}>{label}</div>
      <div className={`cmd-value ${tone || ''}`} style={{ fontWeight: 700, fontSize: 16, color: tone === 'negative' ? 'var(--danger)' : tone === 'positive' ? 'var(--success)' : undefined }}>{value}</div>
      {sub && <div className="muted" style={{ fontSize: 11 }}>{sub}</div>}
    </div>
  )
}

function TxList({ d, ccy, lineLabel, t }: { d: Transactions; ccy: string; lineLabel: (k: string) => string; t: any }) {
  if (!d.lines.length) {
    return <div className="muted" style={{ fontSize: 12 }}>{t('fundLedger.tx.empty', 'No lines in this period.')}{d.historicReceipts && d.historicReceipts.count > 0 ? ` ${t('fundLedger.tx.historicReceipts', { n: d.historicReceipts.count, amount: money(d.historicReceipts.total, ccy) })}` : ''}</div>
  }
  return (
    <table className="table" style={{ fontSize: 12, margin: 0 }}>
      <thead><tr>
        {d.view === 'cash' && <th>{t('fundLedger.tx.date', 'Date')}</th>}
        <th>{t('fundLedger.tx.kind', 'Kind')}</th><th>{t('fundLedger.tx.what', 'What')}</th>
        {d.view === 'cash' && <th>{t('fundLedger.tx.account', 'Account')}</th>}
        <th style={{ textAlign: 'right' }}>{t('fundLedger.tx.amount', 'Amount')}</th>
      </tr></thead>
      <tbody>
        {d.lines.map((l) => (
          <tr key={l.id}>
            {d.view === 'cash' && <td className="muted">{l.date ?? ''}</td>}
            <td><span className="badge" style={{ fontSize: 10 }}>{lineLabel(l.lineKind)}</span></td>
            <td>{l.label}{l.sublabel && l.sublabel !== l.label ? <span className="muted"> · {l.sublabel}</span> : null}{l.count && l.count > 1 ? <span className="muted"> ×{l.count}</span> : null}</td>
            {d.view === 'cash' && <td className="muted">{l.account?.code ?? ''}</td>}
            <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', color: l.signed < 0 ? 'var(--danger)' : undefined }}>{money(l.signed, l.currency || ccy)}</td>
          </tr>
        ))}
      </tbody>
      <tfoot><tr style={{ fontWeight: 600 }}>
        <td colSpan={d.view === 'cash' ? 4 : 2} style={{ textAlign: 'right' }} className="muted">{t('fundLedger.tx.plus', '+')} {money(d.totals.plus, ccy)} · {t('fundLedger.tx.minus', '−')} {money(d.totals.minus, ccy)}</td>
        <td style={{ textAlign: 'right' }}>{money(d.totals.net, ccy)}</td>
      </tr></tfoot>
    </table>
  )
}
