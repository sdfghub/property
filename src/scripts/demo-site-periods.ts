// Phone demo on the waiting-list page (site/pages/lista-de-asteptare.html): one data file per period,
// so the period pill can switch every money screen. Reads the same services the app uses.
//   npm run demo:periods -- Kralik 2026-01 2026-09     → site/static/demo/<COMM>/<period>.json (+ equipment-interfon.json)
// AVZ (avizier entries, owner + unit) feeds the Avizier and Risc trees, the entity pages, the "de încasat"
// lines of Bani and the service costs; cash = fund / account balances at the end of the period's cash
// range (cash history, from the cutover on; null before); payables = unpaid vendor invoices at the
// period's end date, plus what was paid of them afterwards (paidAfter); owner.rcv = paid after the list was posted;
// coll = the app's collection rate;
// used = charges on the lists, Jan … this period, per fund.
import 'reflect-metadata'
import * as fs from 'fs'
import * as path from 'path'
import { NestFactory } from '@nestjs/core'
import { Module } from '@nestjs/common'
import { FeaturesModule } from '../modules/features/features.module'
import { FinanceModule } from '../modules/finance/finance.module'
import { ReportsModule } from '../modules/reports/reports.module'
import { FinanceService } from '../modules/finance/finance.service'
import { ReportsService } from '../modules/reports/reports.service'
import { PrismaService } from '../modules/user/prisma.service'
import { CashHistoryService } from '../modules/reports/cash-history.service'

@Module({ imports: [FeaturesModule, FinanceModule, ReportsModule] })
class ScriptModule {}

const r2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100
const label = (code: string) => (code.split('-').slice(3).join('-') || code).replace(/^AP /, 'Ap ')
// Arrear age → risk tier (reports' riskTiers: ≤30 none, ≤59 penalty, ≤119 cf, else court).
const tierOf = (days: number) => (days <= 30 ? 'none' : days <= 59 ? 'penalty' : days <= 119 ? 'cf' : 'court')

// Owner payments received after the list of P was posted (afisare P … afisare P+1, or up to now): what has been
// collected of that list. Per billing-entity code.
async function receivedFor(prisma: PrismaService, communityId: string, p: { afisareDate: Date | null; endDate: Date }, next: { afisareDate: Date | null; endDate: Date } | null) {
  const from = p.afisareDate ?? p.endDate, to = next ? next.afisareDate ?? next.endDate : null
  const rows: any[] = await (prisma as any).$queryRawUnsafe(
    `select be.code, sum(y.amount)::float8 as amount from payment y join billing_entity be on be.id = y.billing_entity_id
      where y.community_id = $1 and y.status = 'POSTED' and y.ts >= $2 and ($3::timestamp is null or y.ts < $3) group by be.code`,
    communityId, from, to,
  )
  return new Map(rows.map((r) => [r.code, r2(Number(r.amount))]))
}

export async function avzFor(fin: FinanceService, rep: ReportsService, comm: string, period: string, rcv?: Map<string, number>) {
  const [byBe, byUnit, risk]: any[] = await Promise.all([
    fin.avizier(comm, period, 'be' as any), fin.avizier(comm, period, 'unit' as any), rep.riskExposureDetail(comm, period),
  ])
  const riskOf = (rows: any[], key: (x: any) => string) => new Map(rows.map((x) => [key(x), x]))
  const ownersRisk = riskOf(risk.owners, (x) => x.beCode), unitsRisk = riskOf(risk.units, (x) => x.unitCode)
  const entry = (row: any, rk: any) => {
    const ch: Record<string, number> = Object.fromEntries(Object.entries(row.charges ?? {}).filter(([, v]: any) => Math.abs(v) >= 0.005).map(([k, v]: any) => [k, r2(v)]))
    const pen = row.penaltyByFund?.EXPENSES?.month ?? row.penaltyMonth ?? 0
    if (Math.abs(pen) >= 0.5) ch['PEN:EXPENSES'] = r2(pen)
    const sb = Object.fromEntries(Object.entries(row.soldByFund ?? {}).filter(([, v]: any) => Math.abs(v) >= 0.05).map(([k, v]: any) => [k, r2(v)]))
    const r: Record<string, [string, number, number]> = {}
    const t: Record<string, number> = {}
    for (const [fund, f] of Object.entries((rk?.byFund ?? {}) as Record<string, any>)) {
      if (Math.abs(f.liveTotal) < 0.5) continue
      r[fund] = [f.tier || 'none', Math.round(f.weightedAgeDays), Math.max(0, ...f.slices.map((s: any) => s.ageDays))]
      for (const s of f.slices) if (s.principal > 0) t[tierOf(s.ageDays)] = r2((t[tierOf(s.ageDays)] ?? 0) + s.principal)
    }
    return { u: '', sp: r2(row.soldPrecedent), pay: r2(row.payments), cur: r2(row.curentTotal), adj: r2(row.adjustments ?? 0), due: r2(row.totalDue), pen: r2(row.penaltyTotal ?? 0), ch, sb, r, t }
  }
  return {
    owner: byBe.rows.map((row: any) => ({ ...entry(row, ownersRisk.get(row.beCode)), u: row.units.map(label).join(', '), ...(rcv ? { rcv: rcv.get(row.beCode) ?? 0 } : {}) })),
    unit: byUnit.rows.map((row: any) => ({ ...entry(row, unitsRisk.get(row.units?.[0] ?? row.rowKey)), u: label(row.units?.[0] ?? row.rowKey) })),
  }
}


// The euro account is valued at the rate of its statement (as on the page).
const EUR_RATE = 5.2649

async function cashFor(hist: any, period: string) {
  const row = [...hist.rows].filter((r: any) => r.periodCode <= period).pop()
  if (!row) return null
  const at = (periods: any[]) => periods.find((x: any) => x.periodCode === row.periodCode)
  const funds: Record<string, number> = {}
  for (const f of hist.funds) {
    const x = at(f.periods)
    if (x) funds[f.code] = r2(x.closing + (x.eur?.closing ?? 0) * EUR_RATE)
  }
  const accounts: Record<string, { v: number; eur?: number }> = {}
  for (const a of hist.accounts) {
    const x = at(a.periods)
    if (!x) continue
    accounts[a.code] = a.currency === 'EUR' ? { v: r2(x.closing * EUR_RATE), eur: r2(x.closing) } : { v: r2(x.closing) }
  }
  return { asOf: row.to, from: row.periodCode, funds, accounts }
}

async function payablesFor(prisma: PrismaService, communityId: string, p: { seq: number; endDate: Date }, nextEnd: Date | null) {
  const rows: any[] = await (prisma as any).$queryRawUnsafe(
    `select coalesce(ps.seq, -1) = $2 as current,
            sum(greatest(0, vi.gross - coalesce((select sum(vpa.amount) from vendor_payment_application vpa join vendor_payment vp on vp.id = vpa.payment_id
                                      where vpa.invoice_id = vi.id and vp.ts <= $3), 0)))::float8 as due
       from vendor_invoice vi left join period ps on ps.id = vi.service_start_period_id
      where vi.community_id = $1 and vi.gross is not null
        and (ps.seq <= $2 or (ps.id is null and vi.issue_date <= $3))
      group by 1`,
    communityId, p.seq, p.endDate,
  )
  const pick = (cur: boolean) => r2(Math.max(0, Number(rows.find((r) => r.current === cur)?.due ?? 0)))
  // paidAfter = what was paid of those unpaid invoices after the end date (up to the next period's end, or now).
  const [pa]: any[] = await (prisma as any).$queryRawUnsafe(
    `with open as (
       select vi.id, greatest(0, vi.gross - coalesce((select sum(vpa.amount) from vendor_payment_application vpa join vendor_payment vp on vp.id = vpa.payment_id
                                                    where vpa.invoice_id = vi.id and vp.ts <= $3), 0)) as due
         from vendor_invoice vi left join period ps on ps.id = vi.service_start_period_id
        where vi.community_id = $1 and vi.gross is not null and (ps.seq <= $2 or (ps.id is null and vi.issue_date <= $3)))
     select coalesce(sum(least(o.due, (select coalesce(sum(vpa.amount), 0) from vendor_payment_application vpa join vendor_payment vp on vp.id = vpa.payment_id
                                       where vpa.invoice_id = o.id and vp.ts > $3 and ($4::timestamp is null or vp.ts <= $4)))), 0)::float8 as paid
       from open o where o.due > 0`,
    communityId, p.seq, p.endDate, nextEnd,
  )
  return { cur: pick(true), over: pick(false), paidAfter: r2(Number(pa.paid)) }
}

async function usedFor(prisma: PrismaService, communityId: string, p: { code: string }) {
  const rows: any[] = await (prisma as any).$queryRawUnsafe(
    `select f.code, sum(cc.amount)::float8 as amount from community_charge cc join fund f on f.id = cc.fund_id join period p on p.id = cc.period_id
      where cc.community_id = $1 and cc.status = 'ACTIVE' and p.code between $2 and $3 group by f.code`,
    communityId, `${p.code.slice(0, 4)}-01`, p.code,
  )
  return Object.fromEntries(rows.map((r) => [r.code, r2(Number(r.amount))]))
}

// Interfon equipment (service page → Echipamente): the building's common pieces and each unit's, from unit_equipment.
async function equipmentFor(prisma: PrismaService, communityId: string, service: string) {
  const rows: any[] = await (prisma as any).$queryRawUnsafe(
    `select u.code as unit, e.name, e.variant, e.model, e.quantity::int as qty, to_char(e.installed_at, 'YYYY-MM-DD') as at
       from unit_equipment e join service_item s on s.id = e.service_item_id left join unit u on u.id = e.unit_id
      where e.community_id = $1 and s.name = $2 order by e.name`,
    communityId, service,
  )
  const item = (r: any) => ({ name: r.name, variant: r.variant ?? null, model: r.model ?? null, qty: r.qty, at: r.at ?? null })
  const byUnit = new Map<string, any[]>()
  for (const r of rows.filter((r) => r.unit)) byUnit.set(r.unit, [...(byUnit.get(r.unit) ?? []), item(r)])
  const units = [...byUnit.entries()].map(([code, items]) => ({ u: label(code), items }))
    .sort((a, b) => a.u.localeCompare(b.u, 'ro', { numeric: true }))
  return { service, common: rows.filter((r) => !r.unit).map(item), units }
}

async function main() {
  const [comm = 'Kralik', from, to] = process.argv.slice(2)
  const app = await NestFactory.createApplicationContext(ScriptModule, { logger: ['error'] })
  const fin = app.get(FinanceService), rep = app.get(ReportsService), prisma = app.get(PrismaService)
  const hist: any = await app.get(CashHistoryService).cashHistory(comm)
  const c = await prisma.community.findFirst({ where: { OR: [{ id: comm }, { code: comm }] } })
  if (!c) throw new Error(`community ${comm} not found`)
  const periods = await prisma.period.findMany({ where: { communityId: c.id, code: { gte: from ?? '0000', lte: to ?? '9999' } }, orderBy: { seq: 'asc' } })
  const out = path.join(__dirname, '../../site/static/demo', c.code)
  fs.mkdirSync(out, { recursive: true })
  const eq = await equipmentFor(prisma, c.id, 'Interfon')
  fs.writeFileSync(path.join(out, 'equipment-interfon.json'), JSON.stringify(eq))
  console.log(`equipment Interfon: ${eq.common.length} common, ${eq.units.length} units`)
  for (const p of periods) {
    const next = await prisma.period.findFirst({ where: { communityId: c.id, seq: { gt: p.seq } }, orderBy: { seq: 'asc' } })
    const rcv = await receivedFor(prisma, c.id, p, next)
    const [avz, cash, payables, used, cr] = await Promise.all([
      avzFor(fin, rep, c.id, p.code, rcv), cashFor(hist, p.code), payablesFor(prisma, c.id, p, next?.endDate ?? null), usedFor(prisma, c.id, p),
      rep.collectionRate(c.id, p.code) as Promise<any>,
    ])
    // Collection rate as the app reports it (cumulative: paid / owed on the lists up to P).
    const coll = { ratePct: cr.totals?.ratePct ?? null, owed: r2(cr.totals?.owed ?? 0), paid: r2(cr.totals?.paid ?? 0) }
    const file = path.join(out, `${p.code}.json`)
    fs.writeFileSync(file, JSON.stringify({ period: p.code, status: p.status, cash, payables, coll, used, avz }))
    console.log(`${p.code} (${p.status}): ${avz.owner.length} owners · cash ${cash ? `${cash.from} → ${cash.asOf}` : '—'} · payables ${payables.cur}+${payables.over} · ${path.relative(process.cwd(), file)}`)
  }
  await app.close()
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1) })
