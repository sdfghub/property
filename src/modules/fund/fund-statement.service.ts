import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { PrismaService } from '../user/prisma.service'
import { enrichCashTxRows } from '../billing/cash.service'
import type { FundStatement, FundStatementLine, FundStatementPeriod, FundStatementTransactions } from './fund-statement.types'

const r2 = (n: number) => Math.round(n * 100) / 100
const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : null)

// cash_tx rows are bucketed into periods by the calendar day in the period's own timezone:
// period.end_date is 00:00 UTC of the last day, so a plain `ts <= end_date` would drop last-day rows.
// Calendar month (not afisare windows): the cash book has to reconcile with bank statements.
const IN_PERIOD = `(t.ts AT TIME ZONE p.timezone)::date BETWEEN p.start_date::date AND p.end_date::date`

/**
 * Per-fund statement: P&L from fund_ledger_entry's ACCRUAL lane (REVENUE = the fund's share of the
 * month's charges, EXPENSE = invoice portions linked to the fund) and cashflow from cash_tx (the cash
 * book; every row carries a fund). Read-only. docs/architecture.md §3 "Fund views".
 */
@Injectable()
export class FundStatementService {
  constructor(private readonly prisma: PrismaService) {}

  private async resolveCommunityId(ref: string) {
    const c = await this.prisma.community.findFirst({ where: { OR: [{ id: ref }, { code: ref }] }, select: { id: true } })
    if (!c) throw new NotFoundException('Community not found')
    return c.id
  }

  private async loadFund(communityId: string, fundId: string) {
    const fund = await this.prisma.fund.findFirst({ where: { id: fundId, communityId }, select: { id: true, code: true, name: true, currency: true, totalTarget: true, targetPlan: true, allocation: true } })
    if (!fund) throw new NotFoundException('Fund not found')
    return fund
  }

  async statement(communityRef: string, fundId: string): Promise<FundStatement> {
    const communityId = await this.resolveCommunityId(communityRef)
    const fund = await this.loadFund(communityId, fundId)
    const currency = fund.currency || 'RON'

    const [periods, accrual, ledgerPay, cash, bookStart, unbucketed, beHeaders, lastClosed, payables] = await Promise.all([
      this.prisma.period.findMany({ where: { communityId }, orderBy: { seq: 'asc' }, select: { id: true, code: true, seq: true, status: true, startDate: true, endDate: true } }),
      this.prisma.$queryRawUnsafe<any[]>(
        `select period_id, kind, sum(amount)::float8 as total from fund_ledger_entry
          where community_id = $1 and fund_id = $2 and lane = 'ACCRUAL' group by 1, 2`, communityId, fundId),
      this.prisma.$queryRawUnsafe<any[]>(
        `select period_id, sum(amount)::float8 as total from fund_ledger_entry
          where community_id = $1 and fund_id = $2 and kind = 'PAYMENT' group by 1`, communityId, fundId),
      this.prisma.$queryRawUnsafe<any[]>(
        `select p.id as period_id, t.direction, t.kind, (t.ref_type = 'OPENING_BALANCE') as is_opening, t.currency,
                sum(t.amount)::float8 as total, count(*)::int as n
           from cash_tx t join period p on p.community_id = t.community_id and ${IN_PERIOD}
          where t.community_id = $1 and t.fund_id = $2 and t.status = 'POSTED'
          group by 1, 2, 3, 4, 5`, communityId, fundId),
      this.prisma.$queryRawUnsafe<any[]>(`select min(ts) as first_ts from cash_tx where community_id = $1 and status = 'POSTED'`, communityId),
      this.prisma.$queryRawUnsafe<any[]>(
        `select count(*)::int as n, coalesce(sum(case when direction = 'IN' then amount else -amount end), 0)::float8 as net
           from cash_tx t where t.community_id = $1 and t.fund_id = $2 and t.status = 'POSTED' and t.currency = $3
            and not exists (select 1 from period p where p.community_id = t.community_id and ${IN_PERIOD})`, communityId, fundId, currency),
      // be ledger HEADERS per period (approve promotes ref_type on headers; details keep CLOSE_PREP)
      this.prisma.$queryRawUnsafe<any[]>(
        `select period_id, kind, sum(amount)::float8 as total from be_ledger_entry
          where community_id = $1 and fund_id = $2 and kind in ('CHARGE', 'PAYMENT', 'ADJUSTMENT') group by 1, 2`, communityId, fundId),
      // receivable chain: the latest CLOSED statement's due_end carries the migrated opening arrears
      this.prisma.$queryRawUnsafe<any[]>(
        `select p.seq, coalesce(sum(s.due_end), 0)::float8 as due
           from be_statement s join period p on p.id = s.period_id
          where s.community_id = $1 and s.fund_id = $2 and p.status = 'CLOSED'
            and p.seq = (select max(seq) from period where community_id = $1 and status = 'CLOSED')
          group by p.seq`, communityId, fundId),
      this.prisma.$queryRawUnsafe<any[]>(
        `select fi.amount::float8 as portion, vi.gross::float8 as gross,
                coalesce((select sum(a.amount) from vendor_payment_application a where a.invoice_id = vi.id), 0)::float8 as paid,
                (select count(*) from fund_invoice x where x.invoice_id = vi.id)::int as n_links
           from fund_invoice fi join vendor_invoice vi on vi.id = fi.invoice_id
          where fi.fund_id = $2 and vi.community_id = $1`, communityId, fundId),
    ])

    const accrualBy = new Map<string, { revenue: number; adjustments: number; expenses: number }>()
    for (const a of accrual) {
      const cur = accrualBy.get(a.period_id) ?? { revenue: 0, adjustments: 0, expenses: 0 }
      if (a.kind === 'REVENUE') cur.revenue += Number(a.total)
      else if (a.kind === 'ADJUSTMENT') cur.adjustments += Number(a.total)
      else if (a.kind === 'EXPENSE') cur.expenses += Number(a.total)
      accrualBy.set(a.period_id, cur)
    }
    const ledgerPayBy = new Map(ledgerPay.map((r) => [r.period_id, Number(r.total)]))
    type CashAgg = { opening: number; inOwners: number; inOther: number; outVendors: number; outOther: number }
    const cashBy = new Map<string, CashAgg>()
    const otherBy = new Map<string, Map<string, { cashIn: number; cashOut: number }>>()
    for (const c of cash) {
      const signed = Number(c.total)
      if (c.currency !== currency) {
        const m = otherBy.get(c.period_id) ?? new Map()
        const cur = m.get(c.currency) ?? { cashIn: 0, cashOut: 0 }
        if (c.direction === 'IN') cur.cashIn += signed; else cur.cashOut += signed
        m.set(c.currency, cur); otherBy.set(c.period_id, m)
        continue
      }
      const cur = cashBy.get(c.period_id) ?? { opening: 0, inOwners: 0, inOther: 0, outVendors: 0, outOther: 0 }
      if (c.is_opening) cur.opening += c.direction === 'IN' ? signed : -signed
      else if (c.direction === 'IN') { if (c.kind === 'PAYMENT') cur.inOwners += signed; else cur.inOther += signed }
      else { if (c.kind === 'PAYMENT') cur.outVendors += signed; else cur.outOther += signed }
      cashBy.set(c.period_id, cur)
    }
    const firstTs: Date | null = bookStart[0]?.first_ts ? new Date(bookStart[0].first_ts) : null
    const bookStartDay = firstTs ? new Date(Date.UTC(firstTs.getUTCFullYear(), firstTs.getUTCMonth(), firstTs.getUTCDate())) : null

    let cumulative = 0
    let closing = 0
    const closingOther = new Map<string, number>()
    let ledgerStart: string | null = null
    let cashBookStart: string | null = null
    const rows: FundStatementPeriod[] = periods.map((p) => {
      const acc = accrualBy.get(p.id)
      const hasLedger = !!acc && (acc.revenue !== 0 || acc.adjustments !== 0)
      if (hasLedger && !ledgerStart) ledgerStart = p.code
      const revenue = r2(acc?.revenue ?? 0), adjustments = r2(acc?.adjustments ?? 0), expenses = r2(acc?.expenses ?? 0)
      const result = r2(revenue + adjustments - expenses)
      cumulative = r2(cumulative + result)
      const c = cashBy.get(p.id) ?? { opening: 0, inOwners: 0, inOther: 0, outVendors: 0, outOther: 0 }
      const net = r2(c.opening + c.inOwners + c.inOther - c.outVendors - c.outOther)
      closing = r2(closing + net)
      const hasBook = !!bookStartDay && new Date(p.endDate).getTime() >= bookStartDay.getTime()
      if (hasBook && !cashBookStart) cashBookStart = p.code
      const others = [...(otherBy.get(p.id) ?? new Map()).entries()].map(([cur, v]) => {
        const prev = closingOther.get(cur) ?? 0
        const next = r2(prev + v.cashIn - v.cashOut)
        closingOther.set(cur, next)
        return { currency: cur, cashIn: r2(v.cashIn), cashOut: r2(v.cashOut), cashClosing: next }
      })
      return {
        period: { id: p.id, code: p.code, seq: p.seq, status: p.status, startDate: iso(p.startDate)!, endDate: iso(p.endDate)! },
        hasLedger,
        pl: { revenue, adjustments, expenses, result, cumulative },
        cash: { hasBook, opening: r2(c.opening), inOwners: r2(c.inOwners), inOther: r2(c.inOther), outVendors: r2(c.outVendors), outOther: r2(c.outOther), net, closing, ownerReceiptsLedger: r2(ledgerPayBy.get(p.id) ?? 0) },
        otherCurrencies: others,
      }
    })

    // totals
    const beBy = new Map<string, Map<string, number>>()
    for (const h of beHeaders) { const m = beBy.get(h.period_id) ?? new Map(); m.set(h.kind, (m.get(h.kind) ?? 0) + Number(h.total)); beBy.set(h.period_id, m) }
    const seqById = new Map(periods.map((p) => [p.id, p.seq]))
    let ledgerOnly = 0
    let tail = 0
    const closedSeq: number | null = lastClosed[0]?.seq ?? null
    for (const [pid, m] of beBy) {
      const v = (m.get('CHARGE') ?? 0) + (m.get('ADJUSTMENT') ?? 0) - (m.get('PAYMENT') ?? 0)
      ledgerOnly += v
      if (closedSeq == null || (seqById.get(pid) ?? 0) > closedSeq) tail += v
    }
    const receivable = r2((lastClosed[0]?.due != null ? Number(lastClosed[0].due) : 0) + tail)
    const unbucketedNet = Number(unbucketed[0]?.net ?? 0)
    let unpaidPayables = 0
    for (const pb of payables) {
      const gross = Number(pb.gross ?? 0)
      const outstanding = Math.max(0, gross - Number(pb.paid ?? 0))
      const share = pb.portion != null && gross > 0 ? Number(pb.portion) / gross : 1 / Math.max(1, Number(pb.n_links))
      unpaidPayables += outstanding * share
    }

    return {
      fund: { id: fund.id, code: fund.code, name: fund.name, currency, totalTarget: fund.totalTarget != null ? Number(fund.totalTarget) : null, targetPlan: fund.targetPlan, allocation: fund.allocation },
      ledgerStart,
      cashBookStart,
      totals: {
        plToDate: cumulative,
        receivable,
        receivableLedgerOnly: r2(ledgerOnly),
        cashPosition: r2(closing + unbucketedNet),
        unpaidPayables: r2(unpaidPayables),
        unbucketedCash: { count: Number(unbucketed[0]?.n ?? 0), net: r2(unbucketedNet) },
        otherCurrencies: [...closingOther.entries()].map(([cur, v]) => ({ currency: cur, cashPosition: v })),
      },
      periods: rows,
    }
  }

  async transactions(communityRef: string, fundId: string, periodCode: string, view: 'pl' | 'cash'): Promise<FundStatementTransactions> {
    if (view !== 'pl' && view !== 'cash') throw new BadRequestException('view must be pl or cash')
    const communityId = await this.resolveCommunityId(communityRef)
    const fund = await this.loadFund(communityId, fundId)
    const currency = fund.currency || 'RON'
    const period = await this.prisma.period.findFirst({ where: { communityId, code: periodCode }, select: { id: true, code: true, endDate: true } })
    if (!period) throw new NotFoundException('Period not found')
    const [rev, first] = await Promise.all([
      this.prisma.$queryRawUnsafe<any[]>(`select coalesce(sum(amount), 0)::float8 as total from fund_ledger_entry where community_id = $1 and fund_id = $2 and period_id = $3 and kind = 'REVENUE'`, communityId, fundId, period.id),
      this.prisma.$queryRawUnsafe<any[]>(`select min(ts) as first_ts from cash_tx where community_id = $1 and status = 'POSTED'`, communityId),
    ])
    const revenue = Number(rev[0]?.total ?? 0)
    const hasLedger = revenue !== 0
    const firstTs = first[0]?.first_ts ? new Date(first[0].first_ts) : null
    const hasBook = !!firstTs && new Date(period.endDate).getTime() >= Date.UTC(firstTs.getUTCFullYear(), firstTs.getUTCMonth(), firstTs.getUTCDate())
    const lines: FundStatementLine[] = []
    const out: FundStatementTransactions = { period: { code: period.code, hasLedger, hasBook }, view, lines, totals: { plus: 0, minus: 0, net: 0 } }

    if (view === 'pl') {
      const charges: any[] = await this.prisma.$queryRawUnsafe(
        `select cc.id, cc.source_type, cc.source_id, cc.source_key, cc.amount::float8 as amount, cc.currency, cc.allocation_snapshot as snap,
                vi.number as inv_number, v.name as vendor_name
           from community_charge cc
           left join vendor_invoice vi on cc.source_type = 'VENDOR_INVOICE' and vi.id = cc.source_id
           left join vendor v on v.id = vi.vendor_id
          where cc.community_id = $1 and cc.fund_id = $2 and cc.period_id = $3 and cc.status = 'ACTIVE'
          order by cc.source_type, cc.source_key`, communityId, fundId, period.id)
      const etCodes = [...new Set(charges.map((c) => (c.snap?.expenseType ?? c.source_id) as string).filter(Boolean))]
      const ets = etCodes.length ? await this.prisma.expenseType.findMany({ where: { communityId, code: { in: etCodes } }, select: { code: true, name: true } }) : []
      const etName = new Map(ets.map((e) => [e.code, e.name]))
      let chargeSum = 0
      for (const c of charges) {
        const amount = Number(c.amount)
        chargeSum += amount
        const isPenalty = String(c.source_key ?? '').startsWith('penalty:')
        const kind: FundStatementLine['lineKind'] = isPenalty ? 'PENALTY' : c.source_type === 'FUND' ? 'CONTRIBUTION' : c.source_type === 'VENDOR_INVOICE' ? 'VENDOR_INVOICE' : 'EXPENSE'
        const etCode = c.snap?.expenseType ?? c.source_id
        const label = kind === 'CONTRIBUTION' ? fund.name : kind === 'PENALTY' ? String(c.source_key).replace(/^penalty:/, '') : kind === 'VENDOR_INVOICE' ? (c.inv_number ?? c.vendor_name ?? '—') : (etName.get(etCode) ?? etCode ?? c.source_key ?? '?')
        lines.push({ id: c.id, lineKind: kind, label, sublabel: kind === 'VENDOR_INVOICE' ? (c.vendor_name ?? null) : (c.source_key ?? null), amount: r2(amount), currency: c.currency ?? currency, signed: r2(amount), date: null, refType: c.source_type, refId: c.source_id })
      }
      const adj: any[] = await this.prisma.$queryRawUnsafe(
        `select ref_type, count(*)::int as n, sum(amount)::float8 as total from be_ledger_entry
          where community_id = $1 and fund_id = $2 and period_id = $3 and lane = 'ACCRUAL' and ref_type in ('CHG_OVR_REV', 'CHG_OVR_SET', 'CORRECTION')
          group by 1 order by 1`, communityId, fundId, period.id)
      for (const a of adj) {
        const amount = Number(a.total)
        if (Math.abs(amount) < 0.005) continue
        lines.push({ id: `adj:${period.id}:${a.ref_type}`, lineKind: 'ADJUSTMENT', label: a.ref_type, sublabel: null, amount: Math.abs(r2(amount)), currency, signed: r2(amount), date: null, refType: a.ref_type, refId: null, count: Number(a.n) })
      }
      const residual = r2(revenue - chargeSum)
      if (Math.abs(residual) > 0.005) lines.push({ id: `residual:${period.id}`, lineKind: 'RESIDUAL', label: 'RESIDUAL', sublabel: null, amount: Math.abs(residual), currency, signed: residual, date: null, refType: null, refId: null })
      const spends: any[] = await this.prisma.$queryRawUnsafe(
        `select e.id, e.ref_id, e.amount::float8 as amount, e.currency from be_ledger_entry e
          where e.community_id = $1 and e.fund_id = $2 and e.period_id = $3 and e.kind = 'FUND_SPEND'`, communityId, fundId, period.id)
      const invIds = spends.map((s) => String(s.ref_id ?? '').split(':')[1]).filter(Boolean)
      const invs = invIds.length ? await this.prisma.vendorInvoice.findMany({ where: { id: { in: invIds } }, select: { id: true, number: true, issueDate: true, vendor: { select: { name: true } } } }) : []
      const invById = new Map(invs.map((i) => [i.id, i]))
      for (const s of spends) {
        const invId = String(s.ref_id ?? '').split(':')[1]
        const inv = invById.get(invId)
        lines.push({ id: s.id, lineKind: 'FUND_SPEND', label: inv?.number ?? invId ?? '?', sublabel: inv?.vendor?.name ?? null, amount: r2(Number(s.amount)), currency: s.currency ?? currency, signed: r2(-Number(s.amount)), date: iso(inv?.issueDate), refType: 'FUND_SPEND', refId: invId ?? null })
      }
    } else {
      const rows: any[] = await this.prisma.$queryRawUnsafe(
        `select t.id from cash_tx t join period p on p.id = $3 and p.community_id = t.community_id and ${IN_PERIOD}
          where t.community_id = $1 and t.fund_id = $2 and t.status = 'POSTED' order by t.ts asc, t.id asc`, communityId, fundId, period.id)
      const ids = rows.map((r) => r.id as string)
      const txs = ids.length
        ? await this.prisma.cashTx.findMany({ where: { id: { in: ids } }, include: { account: { select: { id: true, code: true, name: true, type: true, currency: true } }, fund: { select: { id: true, code: true, name: true } } } })
        : []
      txs.sort((a, b) => a.ts.getTime() - b.ts.getTime() || a.id.localeCompare(b.id))
      const enriched = await enrichCashTxRows(this.prisma, txs as any[])
      for (const t of enriched) {
        const amount = Number(t.amount)
        const signed = t.direction === 'IN' ? amount : -amount
        const kind: FundStatementLine['lineKind'] = t.refType === 'OPENING_BALANCE' ? 'OPENING'
          : t.direction === 'IN' && t.kind === 'PAYMENT' ? 'OWNER_RECEIPT'
          : t.direction === 'OUT' && t.kind === 'PAYMENT' ? 'VENDOR_PAYMENT'
          : t.kind === 'TRANSFER' ? 'TRANSFER' : t.kind === 'ADJUSTMENT' ? 'CASH_ADJUSTMENT' : 'OTHER'
        const label = t.counterpartyName ?? t.invoiceNumber ?? t.memo ?? (t.refType ?? t.kind)
        const sublabel = [t.invoiceNumber && t.counterpartyName ? t.invoiceNumber : null, t.unit ?? null, !t.counterpartyName && !t.invoiceNumber ? null : t.memo].filter(Boolean).join(' · ') || null
        lines.push({ id: t.id, lineKind: kind, label, sublabel, amount: r2(amount), currency: t.currency, signed: r2(signed), date: iso(t.ts), refType: t.refType ?? null, refId: t.refId ?? null, account: t.account ? { code: t.account.code, name: t.account.name } : null })
      }
      if (!hasBook) {
        const lp: any[] = await this.prisma.$queryRawUnsafe(`select count(*)::int as n, coalesce(sum(amount), 0)::float8 as total from fund_ledger_entry where community_id = $1 and fund_id = $2 and period_id = $3 and kind = 'PAYMENT'`, communityId, fundId, period.id)
        out.historicReceipts = { total: r2(Number(lp[0]?.total ?? 0)), count: Number(lp[0]?.n ?? 0) }
      }
    }
    const plus = lines.filter((l) => l.currency === currency && l.signed > 0).reduce((s, l) => s + l.signed, 0)
    const minus = lines.filter((l) => l.currency === currency && l.signed < 0).reduce((s, l) => s - l.signed, 0)
    out.totals = { plus: r2(plus), minus: r2(minus), net: r2(plus - minus) }
    return out
  }
}
