/**
 * Fund ledger identities (read-only). The fund P&L view reads fund_ledger_entry's ACCRUAL lane, so
 * these must hold after every prepare / approve / reject / reopen:
 *   1. per (fund, period): Σ fund REVENUE (CLOSE_* + PENALTY_CLOSE_*) == Σ be_ledger_entry header CHARGE
 *      for that fund and period (headers — approve promotes ref_type on headers only); every prepared/closed
 *      period with be charges has the mirror
 *   5. per (fund, period): fund ADJUSTMENT (ADJ_CLOSE_*) == Σ be ACCRUAL rows CHG_OVR_* / CORRECTION
 *   2. no CLOSE_PREP fund rows on CLOSED periods; no CLOSE_FINAL rows on non-CLOSED periods
 *   3. no REVENUE rows on OPEN/DRAFT periods (reject/reopen sweep them); PAYMENT rows may sit on the OPEN period
 *   4. per (payment, period, fund): Σ fund PAYMENT rows == Σ be_ledger_entry_detail PAYMENT (both written by applyPayment)
 * Usage: npx ts-node --transpile-only src/scripts/verify-fund-ledger.ts [CommunityCodeOrId=Kralik] [--fix]
 * --fix promotes stale CLOSE_PREP REVENUE rows on CLOSED periods to CLOSE_FINAL and sweeps REVENUE rows
 * left on OPEN/DRAFT periods (both from before approve()/reopen() handled fund rows), then re-runs the checks. Exit 1 on any remaining difference.
 */
import { PrismaService } from '../modules/user/prisma.service'

const r2 = (n: number) => Math.round(n * 100) / 100

async function main() {
  const args = process.argv.slice(2)
  const fix = args.includes('--fix')
  const ref = args.find((a) => !a.startsWith('--')) ?? 'Kralik'
  const prisma = new PrismaService()
  await prisma.$connect()
  try {
    const community = await prisma.community.findFirst({ where: { OR: [{ id: ref }, { code: ref }] }, select: { id: true, code: true } })
    if (!community) throw new Error(`community ${ref} not found`)
    const cid = community.id
    if (fix) {
      const closedIds = (await prisma.period.findMany({ where: { communityId: cid, status: 'CLOSED' }, select: { id: true } })).map((p) => p.id)
      const res = await prisma.fundLedgerEntry.updateMany({ where: { communityId: cid, periodId: { in: closedIds }, kind: 'REVENUE', refType: 'CLOSE_PREP' }, data: { refType: 'CLOSE_FINAL' } })
      console.log(`--fix: promoted ${res.count} fund REVENUE row(s) CLOSE_PREP → CLOSE_FINAL on CLOSED periods`)
      // REVENUE rows left on OPEN/DRAFT periods by the pre-fix reopen(): sweep them (the next prepare rewrites them)
      const openIds = (await prisma.period.findMany({ where: { communityId: cid, status: { in: ['OPEN', 'DRAFT'] } }, select: { id: true } })).map((p) => p.id)
      const stale = await prisma.fundLedgerEntry.findMany({ where: { communityId: cid, periodId: { in: openIds }, kind: 'REVENUE' }, select: { id: true } })
      if (stale.length) {
        const ids = stale.map((r) => r.id)
        await prisma.fundLedgerEntryDetail.deleteMany({ where: { ledgerEntryId: { in: ids } } })
        await prisma.fundLedgerEntry.deleteMany({ where: { id: { in: ids } } })
      }
      console.log(`--fix: swept ${stale.length} fund REVENUE row(s) from OPEN/DRAFT periods`)
      // penalty fund revenue was never posted before postPenaltyFundRevenue existed: backfill from the be charges
      const { PeriodService } = await import('../modules/period/period.service')
      const svc = Object.create(PeriodService.prototype) as any
      const done = await prisma.period.findMany({ where: { communityId: cid, status: { in: ['PREPARED', 'CLOSED'] } }, select: { id: true, status: true } })
      for (const per of done) await svc.mirrorFundAccruals(prisma, cid, per.id, per.status === 'CLOSED' ? 'FINAL' : 'PREP')
      console.log(`--fix: penalty REVENUE + override/correction ADJUSTMENT fund rows mirrored for ${done.length} prepared/closed period(s)`)
    }
    const problems: string[] = []
    const periods = await prisma.period.findMany({ where: { communityId: cid }, select: { id: true, code: true, status: true } })
    const byPeriod = new Map(periods.map((p) => [p.id, p]))
    const funds = await prisma.fund.findMany({ where: { communityId: cid }, select: { id: true, code: true } })
    const fundCode = new Map(funds.map((f) => [f.id, f.code]))

    // 1 + 2 + 3: REVENUE rows vs header charges, stage vs period status
    const rev: any[] = await prisma.$queryRawUnsafe(
      `select fund_id, period_id, ref_type, sum(amount)::float8 as total from fund_ledger_entry
        where community_id = $1 and kind = 'REVENUE' group by 1, 2, 3`, cid)
    const chg: any[] = await prisma.$queryRawUnsafe(
      `select fund_id, period_id, sum(amount)::float8 as total from be_ledger_entry
        where community_id = $1 and kind = 'CHARGE' and lane = 'ACCRUAL' and ref_type in ('CLOSE_PREP','CLOSE_FINAL','PENALTY_CLOSE_PREP','PENALTY_CLOSE_FINAL')
        group by 1, 2`, cid)
    const chgMap = new Map(chg.map((c) => [`${c.fund_id}|${c.period_id}`, Number(c.total)]))
    for (const r of rev) {
      const p = byPeriod.get(r.period_id)
      const key = `${fundCode.get(r.fund_id) ?? r.fund_id} / ${p?.code ?? r.period_id}`
      if (!p) { problems.push(`${key}: REVENUE row on unknown period`); continue }
      if (p.status === 'CLOSED' && String(r.ref_type).endsWith('_PREP')) problems.push(`${key}: ${r.ref_type} row on CLOSED period`)
      if (p.status !== 'CLOSED' && String(r.ref_type).endsWith('_FINAL')) problems.push(`${key}: ${r.ref_type} row on ${p.status} period`)
      if (p.status === 'OPEN' || p.status === 'DRAFT') problems.push(`${key}: REVENUE row on ${p.status} period (not swept by reject/reopen)`)
      const expected = chgMap.get(`${r.fund_id}|${r.period_id}`) ?? 0
      if (Math.abs(Number(r.total) - expected) > 0.01) problems.push(`${key}: fund REVENUE ${r2(Number(r.total))} ≠ Σ be CHARGE ${r2(expected)}`)
    }
    // 1b: penalty charges on prepared/closed periods must have their fund REVENUE mirror
    for (const [k, total] of chgMap) {
      const [fid, pid] = k.split('|'); const p = byPeriod.get(pid)
      if (p && (p.status === 'PREPARED' || p.status === 'CLOSED') && Math.abs(total) > 0.005 && !rev.some((r) => r.fund_id === fid && r.period_id === pid))
        problems.push(`${fundCode.get(fid) ?? fid} / ${p.code}: be CHARGE ${r2(total)} but no fund REVENUE row`)
    }
    // 4: PAYMENT rows vs the be ledger's PAYMENT details for the same (payment, period, fund) —
    //    both are written by applyPayment; fund rows may sit on the OPEN period (createOrApply applies at once)
    const fp: any[] = await prisma.$queryRawUnsafe(
      `select ref_id as payment_id, period_id, fund_id, sum(amount)::float8 as total from fund_ledger_entry
        where community_id = $1 and kind = 'PAYMENT' and ref_type = 'PAYMENT' group by 1, 2, 3`, cid)
    const bp: any[] = await prisma.$queryRawUnsafe(
      `select e.ref_id as payment_id, e.period_id, d.fund_id, sum(d.amount)::float8 as total
         from be_ledger_entry e join be_ledger_entry_detail d on d.ledger_entry_id = e.id
        where e.community_id = $1 and e.kind = 'PAYMENT' and e.ref_type = 'PAYMENT' group by 1, 2, 3`, cid)
    const bpMap = new Map(bp.map((a) => [`${a.payment_id}|${a.period_id}|${a.fund_id}`, Number(a.total)]))
    let payChecked = 0
    for (const f of fp) {
      const p = byPeriod.get(f.period_id)
      const expected = bpMap.get(`${f.payment_id}|${f.period_id}|${f.fund_id}`)
      if (expected == null) { problems.push(`${fundCode.get(f.fund_id)} / ${p?.code}: payment ${f.payment_id} has a fund PAYMENT row but no be PAYMENT row (orphan)`); continue }
      payChecked += 1
      if (Math.abs(Number(f.total) - expected) > 0.01) problems.push(`${fundCode.get(f.fund_id)} / ${p?.code}: payment ${f.payment_id} fund PAYMENT ${r2(Number(f.total))} ≠ be PAYMENT ${r2(expected)}`)
    }
    for (const a of bp) {
      if (!fp.some((f) => f.payment_id === a.payment_id && f.period_id === a.period_id && f.fund_id === a.fund_id) && Math.abs(Number(a.total)) > 0.005)
        problems.push(`${fundCode.get(a.fund_id)} / ${byPeriod.get(a.period_id)?.code}: payment ${a.payment_id} has a be PAYMENT row but no fund PAYMENT row (missing)`)
    }
    // 5: fund ADJUSTMENT rows == Σ be ACCRUAL rows with override/correction refTypes per (fund, period)
    const fadj: any[] = await prisma.$queryRawUnsafe(
      `select fund_id, period_id, ref_type, sum(amount)::float8 as total from fund_ledger_entry
        where community_id = $1 and kind = 'ADJUSTMENT' group by 1, 2, 3`, cid)
    const badj: any[] = await prisma.$queryRawUnsafe(
      `select fund_id, period_id, sum(amount)::float8 as total from be_ledger_entry
        where community_id = $1 and lane = 'ACCRUAL' and ref_type in ('CHG_OVR_REV','CHG_OVR_SET','CORRECTION') and fund_id is not null group by 1, 2`, cid)
    const badjMap = new Map(badj.map((b) => [`${b.fund_id}|${b.period_id}`, Number(b.total)]))
    for (const f of fadj) {
      const p = byPeriod.get(f.period_id); const key = `${fundCode.get(f.fund_id) ?? f.fund_id} / ${p?.code ?? f.period_id}`
      if (p?.status === 'CLOSED' && String(f.ref_type).endsWith('_PREP')) problems.push(`${key}: ${f.ref_type} ADJUSTMENT row on CLOSED period`)
      if (p && p.status !== 'CLOSED' && String(f.ref_type).endsWith('_FINAL')) problems.push(`${key}: ${f.ref_type} ADJUSTMENT row on ${p.status} period`)
      const expected = badjMap.get(`${f.fund_id}|${f.period_id}`) ?? 0
      if (Math.abs(Number(f.total) - expected) > 0.01) problems.push(`${key}: fund ADJUSTMENT ${r2(Number(f.total))} ≠ Σ be overrides/corrections ${r2(expected)}`)
    }
    for (const b of badj) {
      const p = byPeriod.get(b.period_id)
      if (p && (p.status === 'PREPARED' || p.status === 'CLOSED') && Math.abs(Number(b.total)) > 0.005 && !fadj.some((f) => f.fund_id === b.fund_id && f.period_id === b.period_id))
        problems.push(`${fundCode.get(b.fund_id)} / ${p.code}: be overrides/corrections ${r2(Number(b.total))} have no fund ADJUSTMENT row`)
    }
    console.log(`verify-fund-ledger ${community.code}: ${rev.length} REVENUE rows, ${fp.length} PAYMENT rows (${payChecked} matched) checked`)
    if (problems.length) { for (const p of problems) console.log(' ✖ ' + p); process.exitCode = 1 } else console.log(' ✓ all identities hold')
  } finally {
    await prisma.$disconnect()
  }
}
main().catch((e) => { console.error(e); process.exit(1) })
