/**
 * Apply a community's migration cutover file (data/<COMM>/cutover.json — docs/cutover.md):
 *   1. remove duplicated register-import cash rows (`duplicateWindows`: refType + date window)
 *   2. post cash account openings per (account, fund) through CashService.setOpening (idempotent, replaces)
 * Dry run by default — prints what would change; `--apply` writes. Re-runnable.
 *   npx ts-node --transpile-only src/scripts/apply-cutover.ts Kralik [--apply]
 */
import * as fs from 'fs'
import * as path from 'path'
import { PrismaService } from '../modules/user/prisma.service'
import { CashService } from '../modules/billing/cash.service'

async function main() {
  const args = process.argv.slice(2)
  const apply = args.includes('--apply')
  const comm = args.find((a) => !a.startsWith('--')) ?? 'Kralik'
  const file = path.join(__dirname, '..', '..', 'data', comm, 'cutover.json')
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'))
  const prisma = new PrismaService()
  await prisma.$connect()
  try {
    const community = await prisma.community.findFirst({ where: { OR: [{ id: comm }, { code: comm }] }, select: { id: true, code: true } })
    if (!community) throw new Error(`community ${comm} not found`)
    const cid = community.id
    console.log(`apply-cutover ${community.code} (${apply ? 'APPLY' : 'dry run'}) — cutover date ${cfg.date}`)

    for (const w of cfg.duplicateWindows ?? []) {
      const where = { communityId: cid, refType: w.refType, ts: { gte: new Date(`${w.from}T00:00:00Z`), lt: new Date(new Date(`${w.to}T00:00:00Z`).getTime() + 86400000) } }
      const rows = await prisma.cashTx.findMany({ where, select: { id: true, amount: true, direction: true, refId: true } })
      const net = rows.reduce((s, r) => s + Number(r.amount) * (r.direction === 'IN' ? 1 : -1), 0)
      console.log(`  duplicate window ${w.refType} ${w.from}..${w.to}: ${rows.length} row(s), net ${net.toFixed(2)} — ${w.reason}`)
      if (apply && rows.length) {
        const res = await prisma.cashTx.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } })
        console.log(`    deleted ${res.count}`)
      }
    }

    const cash = new CashService(prisma)
    for (const o of cfg.cashOpenings ?? []) {
      const account = await prisma.cashAccount.findFirst({ where: { communityId: cid, code: o.account }, select: { id: true, currency: true } })
      if (!account) throw new Error(`cash account ${o.account} not found`)
      const date = o.date ?? cfg.date
      console.log(`  opening ${o.account} / ${o.fund} ${Number(o.amount).toFixed(2)} ${account.currency} on ${date} — ${o.source}`)
      if (apply) await cash.setOpening(cid, account.id, { fundCode: o.fund, amount: Number(o.amount), date, memo: `Sold inițial ${o.account} / ${o.fund} la ${date} (cutover)` })
    }

    // verification: balances per account after the run
    const sums: any[] = await prisma.$queryRawUnsafe(
      `select a.code, t.currency, coalesce(sum(case when t.direction = 'IN' then t.amount else -t.amount end), 0)::float8 as balance,
              coalesce(sum(case when t.ts < '2026-07-13' then (case when t.direction = 'IN' then t.amount else -t.amount end) else 0 end), 0)::float8 as at_1307
         from cash_tx t join cash_account a on a.id = t.account_id where t.community_id = $1 and t.status = 'POSTED' group by 1, 2 order by 1`, cid)
    for (const s of sums) console.log(`  ${apply ? 'now' : 'currently'} ${s.code} ${s.currency}: balance ${Number(s.balance).toFixed(2)}, before 13.07: ${Number(s.at_1307).toFixed(2)}`)
  } finally {
    await prisma.$disconnect()
  }
}
main().catch((e) => { console.error(e); process.exit(1) })
