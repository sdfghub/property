import { Injectable, NotFoundException } from '@nestjs/common'
import { PrismaService } from '../user/prisma.service'
import { AVIZIER_DIMENSION_META, AVIZIER_FUND_GROUP_META } from '../../common/enums-meta'
import { resolveBeName as resolveBeNameShared } from '../../common/billing-entity-name.util'
import { isUnitSplitTrusted } from './split-trusted'
import { PenaltyReconciliationService, penaltyAccrualWindow, penaltyAsOf, slicePenaltyInWindow, type ReconciledAging } from '../period/penalty-reconciliation.service'

// #8 Avizier configurator — per-community display config, persisted under Community.features.avizierConfig.
type AvizierConfig = {
  info: { cpi: boolean; residents: boolean; consumption: boolean }
  defaultView: 'fond' | 'fondStare' | 'stare'
  fundGroupOverrides: Record<string, string> // fund code → avizier super-group key
  fundGroupLabels: Record<string, string>     // super-group key → label override
  groupOrder: string[]                        // explicit super-group display order (keys); unlisted groups sort after, by default rank
  fundOrder: string[]                         // explicit fund display order (codes), within their group; unlisted funds sort after, by default rank
}
const normalizeAvizierConfig = (raw: any): AvizierConfig => {
  const info = raw?.info || {}
  const obj = (v: any) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})
  const arr = (v: any) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [])
  return {
    info: { cpi: info.cpi !== false, residents: info.residents !== false, consumption: info.consumption !== false },
    defaultView: raw?.defaultView === 'stare' ? 'stare' : raw?.defaultView === 'fondStare' ? 'fondStare' : 'fond',
    fundGroupOverrides: obj(raw?.fundGroupOverrides),
    fundGroupLabels: obj(raw?.fundGroupLabels),
    groupOrder: arr(raw?.groupOrder),
    fundOrder: arr(raw?.fundOrder),
  }
}

/**
 * Read-only community finance signals for the admin "Today" home / command center:
 * debtors (receivables), unpaid vendor invoices, fund balance-vs-target, and collection rate.
 * All queries are community-scoped and derive from already-computed ledger/statement rows.
 */
@Injectable()
export class FinanceService {
  constructor(private readonly prisma: PrismaService, private readonly reconciliation: PenaltyReconciliationService) {}

  /** Latest period that has computed be_statement rows (prefers CLOSED, else the newest prepared). */
  private async latestStatementPeriod(communityId: string): Promise<{ id: string; code: string; seq: number } | null> {
    const rows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select p.id, p.code, p.seq
         from period p
        where p.community_id = $1
          and exists (select 1 from be_statement bs where bs.period_id = p.id)
        order by (p.status = 'CLOSED') desc, p.seq desc
        limit 1`,
      communityId,
    )
    return rows?.[0] ?? null
  }

  private async resolvePeriod(communityId: string, periodCode?: string) {
    if (periodCode) {
      const rows: any[] = await (this.prisma as any).$queryRawUnsafe(
        `select id, code, seq from period where community_id=$1 and code=$2 limit 1`,
        communityId, periodCode,
      )
      return rows?.[0] ?? null
    }
    return this.latestStatementPeriod(communityId)
  }

  /**
   * Per billing-entity CPI (cotă-parte indiviză), summed across its member units — same shape as
   * `ReportsService.cpiByBe` (unit's own latest-at-or-before-P SQM measure, membership resolved via
   * the temporal window at seq P), duplicated here rather than cross-module-injected since it's a
   * small, self-contained query and this service otherwise has no ReportsService dependency.
   */
  private async cpiByBe(communityId: string, seq: number): Promise<Map<string, number>> {
    const rows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `with latest as (
         select distinct on (pm.scope_id) pm.scope_id as unit_id, pm.value
           from period_measure pm
           join period p on p.id = pm.period_id
          where pm.community_id = $1 and pm.type_code = 'SQM'
            and pm.scope_type = 'UNIT'
          order by pm.scope_id,
                   (p.seq <= $2) desc,
                   case when p.seq <= $2 then -p.seq else p.seq end asc
       ),
       mem as (
         select distinct on (bem.unit_id) bem.unit_id, bem.billing_entity_id
           from billing_entity_member bem
           join billing_entity be on be.id = bem.billing_entity_id
          where be.community_id = $1
          order by bem.unit_id,
                   (bem.start_seq <= $2 and (bem.end_seq is null or bem.end_seq >= $2)) desc,
                   bem.start_seq asc
       )
       select mem.billing_entity_id as be_id, sum(latest.value)::float8 as cpi
         from latest
         join mem on mem.unit_id = latest.unit_id
        group by mem.billing_entity_id`,
      communityId, seq,
    )
    return new Map(rows.map((r) => [r.be_id, Number(r.cpi ?? 0)]))
  }

  /** Same as `cpiByBe` but per unit, not summed across a BE's members — powers `receivables()`'s
   * `groupBy: 'unit'` heatmap/list (tile size) and its CPI-proportional fallback split. */
  private async cpiByUnit(communityId: string, seq: number): Promise<Map<string, number>> {
    const rows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select distinct on (pm.scope_id) pm.scope_id as unit_id, pm.value::float8 as cpi
         from period_measure pm
         join period p on p.id = pm.period_id
        where pm.community_id = $1 and pm.type_code = 'SQM' and pm.scope_type = 'UNIT'
        order by pm.scope_id,
                 (p.seq <= $2) desc,
                 case when p.seq <= $2 then -p.seq else p.seq end asc`,
      communityId, seq,
    )
    return new Map(rows.map((r) => [r.unit_id, Number(r.cpi ?? 0)]))
  }

  /**
   * Debtors: per billing entity ARREARS (restanțe) carried into the reference period — i.e.
   * be_statement.due_start minus this period's payments, the same "Restanțe" figure the avizier's
   * grand-total band shows (finance.service's avizier query: soldPrecedent − payments). This is
   * deliberately NOT due_end (which would also include this period's own fresh charges) — a panel
   * called "debtors/arrears" should match the avizier's Restanțe column, not the full balance.
   * The statement snapshot is only rebuilt at period close, so a receipt recorded in the still-open
   * period would not show up; to reflect it immediately we subtract payments recorded in periods
   * that have NO statement yet (uncommitted — e.g. the open period).
   *
   * totalDebt is the NET sum across every billing entity (credits from BEs in advance offset
   * others' arrears), matching the avizier grand-total band exactly; debtorCount counts just the
   * entities actually in arrears (for the "Units with debt" KPI). `debtors` itself lists EVERY
   * billing entity, including those at 0 or in credit (paid in advance) — the heatmap/list views
   * want the full roster so a unit's good standing is visible, not just an absence from the list.
   * Each row's pctOfTotal is its share of the GROSS sum of actual arrears only (not the netted
   * totalDebt above, and 0 for a non-debtor row) — "what fraction of the money owed to the
   * association is owed by this owner," which is what a restanțieri list actually wants; it isn't
   * diluted by unrelated BEs sitting in credit.
   *
   * A BE with no CURRENTLY active unit membership at this period (a former owner whose
   * BeStatement/ledger rows still carry a stale figure from before an ownership transfer, e.g. an
   * owner who no longer holds any CPI) never appears in the roster — a former owner "no longer has
   * property," so listing them as a debtor/paid-up row would misattribute a balance that in truth
   * belongs to whoever holds the unit now. `totalDebt` is left as the raw, unfiltered net sum
   * across every billing entity (unaffected), so it can disagree with the sum of listed rows by
   * exactly such an orphaned balance — the real fix for that belongs in a `Correction` moving the
   * balance to the current owner, not in silently hiding money from the community-wide total here.
   *
   * `groupBy: 'unit'` re-expresses the same `debtors` roster at unit grain instead of billing-
   * entity grain, for a single-owner-multiple-units BE (see `splitTrustedForBe` elsewhere in this
   * file). A single-unit BE's figure carries over exactly. A multi-unit BE's is split per unit
   * from its own `be_unit_statement` rows when they're trustworthy (sum back to the BE's own
   * total, `isUnitSplitTrusted`); otherwise — same spirit as the CPI fallback on a missing measure
   * elsewhere in this method — it's ESTIMATED proportionally by each unit's own CPI share, since a
   * visual roster showing a confident 0 for a unit whose owner demonstrably owes money would be
   * more misleading than a labelled estimate. Do not treat `groupBy: 'unit'` figures as a ledger
   * source of truth for per-unit collections — `debtors-by-fund`/`riskExposureDetail` are.
   */
  async receivables(communityId: string, periodCode?: string, groupBy: 'be' | 'unit' = 'be', fundCodes?: string[]) {
    // Every fund with its effective avizier super-group (config override, else domain-derived — same
    // rule as avizierConfigContext), so the panel can offer a fund / fund-group filter.
    const [fundRows, avizierCfg] = await Promise.all([
      this.prisma.fund.findMany({ where: { communityId }, select: { id: true, code: true, name: true, allocation: true }, orderBy: { code: 'asc' } }),
      this.getAvizierConfig(communityId),
    ])
    const superGroupMeta = new Map(AVIZIER_FUND_GROUP_META.map((g) => [g.key, g]))
    const superGroupOf = (f: { code: string; allocation: any }) =>
      avizierCfg.fundGroupOverrides[f.code]
        ?? (f.code === 'EXPENSES' || f.code === 'PENALIZARI' ? 'intretinere'
          : String((f.allocation as any)?.type ?? '').trim().toLowerCase() === 'strategic' ? 'reabilitare'
            : 'operational')
    const funds = fundRows.map((f) => {
      const key = superGroupOf(f)
      return { code: f.code, name: f.name, superGroup: { key, label: avizierCfg.fundGroupLabels[key] ?? superGroupMeta.get(key)?.label ?? key, sortOrder: superGroupMeta.get(key)?.sortOrder ?? 99 } }
    })
    // Optional fund filter: restricts every figure below (debt, payments, unit split, byFund) to
    // these funds. Unknown codes are ignored; none left = no filter (all funds).
    const selectedFundIds = fundCodes?.length ? fundRows.filter((f) => fundCodes.includes(f.code)).map((f) => f.id) : []
    const fundFilter = selectedFundIds.length ? selectedFundIds : null
    const selectedFunds = fundFilter ? fundRows.filter((f) => selectedFundIds.includes(f.id)).map((f) => f.code) : null
    const period = await this.resolvePeriod(communityId, periodCode)
    if (!period) return { periodCode: null, totalDebt: 0, debtorCount: 0, debtors: [], byFund: [], funds, selectedFunds }
    const rows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `with stmt as (
         select bs.billing_entity_id as be_id, sum(bs.due_start) as due_start, sum(bs.payments) as payments
           from be_statement bs
          where bs.community_id = $1 and bs.period_id = $2
            and ($3::text[] is null or bs.fund_id = any($3::text[]))
          group by bs.billing_entity_id
       ),
       uncommitted_pay as (
         select le.billing_entity_id as be_id, sum(le.amount) as paid
           from be_ledger_entry le
          where le.community_id = $1 and le.kind = 'PAYMENT' and le.lane = 'CASH'
            and not exists (select 1 from be_statement bs2 where bs2.period_id = le.period_id)
            and ($3::text[] is null or le.fund_id = any($3::text[]))
          group by le.billing_entity_id
       )
       select be.id as "beId", be.code as "beCode", be.name as "beName", be.display_name as "displayName",
              (coalesce(stmt.due_start,0) - coalesce(stmt.payments,0) - coalesce(uncommitted_pay.paid,0))::float8 as debt,
              (coalesce(stmt.payments,0) + coalesce(uncommitted_pay.paid,0))::float8 as payments
         from billing_entity be
         left join stmt on stmt.be_id = be.id
         left join uncommitted_pay on uncommitted_pay.be_id = be.id
        where be.community_id = $1
        order by debt desc`,
      communityId, period.id, fundFilter,
    )
    const totalDebt = rows.reduce((s, r) => s + Number(r.debt), 0)
    // Only a BE with a CURRENTLY active unit membership counts as a real debtor/roster row — see
    // the method's own doc on why a former owner's stale balance must not surface here.
    const activeBeRows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select distinct bem.billing_entity_id as "beId"
         from billing_entity_member bem
         join billing_entity be on be.id = bem.billing_entity_id
        where be.community_id = $1
          and bem.start_seq <= $2 and (bem.end_seq is null or bem.end_seq >= $2)`,
      communityId, period.seq,
    )
    const activeBeIds = new Set(activeBeRows.map((r) => r.beId))
    const arrears = rows.filter((r) => Number(r.debt) > 0.005 && activeBeIds.has(r.beId))
    const debtorsGrossTotal = arrears.reduce((s, r) => s + Number(r.debt), 0)
    // CPI (cotă-parte indiviză) per BE — powers the heatmap view's square size on the frontend;
    // null when a debtor's units have no SQM measure recorded, so the UI can fall back gracefully.
    const cpiMap = await this.cpiByBe(communityId, period.seq)

    // Active unit membership, computed once regardless of groupBy: the unit-grain split (below)
    // needs full member rows; the BE-grain roster only needs each BE's own unit code list, so a
    // multi-unit owner's row can say which units they cover (e.g. "AP 11, AP 11A").
    const memberRows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select bem.unit_id as "unitId", u.code as "unitCode", bem.billing_entity_id as "beId",
              be.code as "beCode", be.name as "beName"
         from billing_entity_member bem
         join unit u on u.id = bem.unit_id
         join billing_entity be on be.id = bem.billing_entity_id
        where be.community_id = $1
          and bem.start_seq <= $2 and (bem.end_seq is null or bem.end_seq >= $2)`,
      communityId, period.seq,
    )
    const unitCodesByBe = new Map<string, string[]>()
    for (const m of memberRows) unitCodesByBe.set(m.beId, [...(unitCodesByBe.get(m.beId) ?? []), m.unitCode])
    // Name/displayName as of THIS period (same resolution as the avizier), so the roster's label
    // (admin displayName, e.g. "AP 12" for a 3-unit entity) matches the avizier row for the period.
    const nameHistory = await this.prisma.billingEntityNameHistory.findMany({
      where: { billingEntity: { communityId } },
      select: { billingEntityId: true, name: true, displayName: true, startSeq: true, endSeq: true },
    })
    const nameHistoryByBe = new Map<string, { name: string; displayName: string | null; startSeq: number; endSeq: number | null }[]>()
    for (const h of nameHistory) nameHistoryByBe.set(h.billingEntityId, [...(nameHistoryByBe.get(h.billingEntityId) ?? []), h])

    // groupBy: 'unit' — split each BE's already-computed `debt` (above) across its member units.
    // See the method's own doc for the trusted-split-else-CPI-estimate rule.
    let unitDebtors: { unitCode: string; beCode: string | null; beName: string | null; debt: number; payments: number; cpi: number | null }[] = []
    if (groupBy === 'unit') {
      const debtByBe = new Map(rows.map((r) => [r.beId, Number(r.debt)]))
      const paymentsByBe = new Map(rows.map((r) => [r.beId, Number(r.payments)]))
      const unitStmtRows: any[] = await (this.prisma as any).$queryRawUnsafe(
        `select unit_id as "unitId", sum(due_start - payments)::float8 as raw, sum(payments)::float8 as pay
           from be_unit_statement
          where community_id = $1 and period_id = $2
            and ($3::text[] is null or fund_id = any($3::text[]))
          group by unit_id`,
        communityId, period.id, fundFilter,
      )
      const rawByUnit = new Map(unitStmtRows.map((r) => [r.unitId, Number(r.raw)]))
      const payByUnit = new Map(unitStmtRows.map((r) => [r.unitId, Number(r.pay)]))
      const cpiByUnit = await this.cpiByUnit(communityId, period.seq)
      const unitsByBe = new Map<string, any[]>()
      for (const m of memberRows) unitsByBe.set(m.beId, [...(unitsByBe.get(m.beId) ?? []), m])

      for (const [beId, units] of unitsByBe) {
        const beDebt = debtByBe.get(beId) ?? 0
        const bePay = paymentsByBe.get(beId) ?? 0
        const cpiOf = (unitId: string) => (cpiByUnit.has(unitId) ? round2(cpiByUnit.get(unitId)!) : null)
        if (units.length === 1) {
          const m = units[0]
          unitDebtors.push({ unitCode: m.unitCode, beCode: m.beCode, beName: m.beName, debt: round2(beDebt), payments: round2(bePay), cpi: cpiOf(m.unitId) })
          continue
        }
        const sumRaw = units.reduce((s, m) => s + (rawByUnit.get(m.unitId) ?? 0), 0)
        if (isUnitSplitTrusted(sumRaw, beDebt)) {
          for (const m of units) unitDebtors.push({ unitCode: m.unitCode, beCode: m.beCode, beName: m.beName, debt: round2(rawByUnit.get(m.unitId) ?? 0), payments: round2(payByUnit.get(m.unitId) ?? 0), cpi: cpiOf(m.unitId) })
        } else {
          const cpiSum = units.reduce((s, m) => s + (cpiByUnit.get(m.unitId) ?? 0), 0)
          for (const m of units) {
            const share = cpiSum > 0 ? (cpiByUnit.get(m.unitId) ?? 0) / cpiSum : 1 / units.length
            unitDebtors.push({ unitCode: m.unitCode, beCode: m.beCode, beName: m.beName, debt: round2(beDebt * share), payments: round2(bePay * share), cpi: cpiOf(m.unitId) })
          }
        }
      }
    }
    const unitGrossTotal = unitDebtors.filter((r) => r.debt > 0.005).reduce((s, r) => s + r.debt, 0)

    // Per-fund breakdown for the Dashboard's "Restanțe" card expander — summed directly from
    // be_statement's own (billing entity, fund) rows, not re-derived from the entity-level CTE
    // above, so this is the fund split of `due_start − payments` only; it doesn't carry the
    // small "uncommitted payment" adjustment (a per-entity, not fund-attributable, timing fix),
    // so it may not sum to totalDebt to the cent in edge cases.
    const byFundRows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select f.code as "fundCode", f.name as "fundName",
              coalesce(sum(bs.due_start - bs.payments),0)::float8 as amount
         from be_statement bs join fund f on f.id = bs.fund_id
        where bs.community_id = $1 and bs.period_id = $2
          and ($3::text[] is null or bs.fund_id = any($3::text[]))
        group by f.code, f.name
       having coalesce(sum(bs.due_start - bs.payments),0) <> 0
        order by f.code`,
      communityId, period.id, fundFilter,
    )

    return {
      periodCode: period.code,
      totalDebt: round2(totalDebt),
      debtorCount: arrears.length,
      debtors: groupBy === 'unit'
        ? unitDebtors.map((r) => ({
            unitCode: r.unitCode, beCode: r.beCode, beName: r.beName,
            debt: r.debt,
            payments: r.payments,
            pctOfTotal: r.debt > 0.005 && unitGrossTotal > 0 ? round2((r.debt / unitGrossTotal) * 100) : 0,
            cpi: r.cpi,
          }))
        : rows.filter((r) => activeBeIds.has(r.beId)).map((r) => ({
            beCode: r.beCode,
            ...(({ name, displayName }) => ({ beName: name, displayName }))(
              resolveBeNameShared({ id: r.beId, name: r.beName, displayName: r.displayName ?? null }, period.seq, nameHistoryByBe),
            ),
            debt: round2(r.debt),
            payments: round2(Number(r.payments)),
            pctOfTotal: Number(r.debt) > 0.005 && debtorsGrossTotal > 0 ? round2((Number(r.debt) / debtorsGrossTotal) * 100) : 0,
            cpi: cpiMap.has(r.beId) ? round2(cpiMap.get(r.beId)!) : null,
            unitCodes: unitCodesByBe.get(r.beId) ?? [],
          })),
      byFund: byFundRows.map((r) => ({ ...r, amount: round2(Number(r.amount)) })),
      funds,
      selectedFunds,
    }
  }

  /**
   * Full debtor roster for ONE fund (default EXPENSES = Cheltuieli Întreținere — the only fund with
   * a real, nonzero penalty rate today; see the comment on `penaltyReview` about PENALIZARI pairing
   * with EXPENSES only). Unlike `penaltyReview`, this lists every unit with an outstanding balance on
   * the fund, whether or not a penalty has started accruing yet — the roster to pick a unit from
   * before drilling into `explainPenalty`, not just the ones already being charged this period.
   *
   * One row per UNIT, not per billing entity — a multi-unit BE (e.g. Ap 11 + Ap 11A sharing one
   * owner) must not have its debt (or the penalty engine's per-bucket aging) blended across units.
   *
   * A unit qualifies for the roster if EITHER is true:
   *  - its BE carries live principal debt (be_statement due_start − payments), or
   *  - it holds an OPEN PenaltyBucket with real remaining principal — this surfaces a unit whose
   *    principal is already paid off (live debt ≈ 0) but which still owes accrued penalty from a
   *    debt now cleared, or a legacy centralizator/historical backfill the live ledger never
   *    reflects (e.g. an owner who settled the principal well after the penalty accrued). Without
   *    this a real, verified restanță (per the association's own CentralizatorPenalizari report)
   *    would silently vanish from this screen.
   *
   * Labels always resolve to the BE's real, currently-active unit code(s) — from
   * BillingEntityMember, never `billing_entity_id`'s raw code — so nothing ever falls back to
   * showing a "BE_..." code. Per-unit live-debt SPLIT still follows the avizier's "trust a
   * multi-unit BE's split only when its BeUnitStatement rows sum back to the BE total" rule
   * (splitTrustedForBe); an untrusted BE's units are still listed individually (each showing its
   * own bucket-only debt, if any) rather than collapsed into one blended row — the one exception
   * is a BE where NEITHER the live split NOR any bucket resolves a single unit's share, which
   * still falls back to one combined row (labelled with all its units) sooner than fabricate a
   * split.
   */
  async debtorsByFund(communityId: string, periodCode: string | undefined, fundCode = 'EXPENSES') {
    const period = await this.resolvePeriod(communityId, periodCode)
    if (!period) return { periodCode: null, fundCode, fundName: null, debtors: [] }
    const fund = await this.prisma.fund.findFirst({ where: { communityId, code: fundCode }, select: { id: true, name: true } })
    if (!fund) return { periodCode: period.code, fundCode, fundName: null, debtors: [] }
    // Same "as of" boundary the drilldown (explainPenalty/PenaltyLedgerPanel) uses: a bucket whose
    // own due date hasn't been reached yet is this period's freshly-issued charge, not overdue debt.
    const pRow = await this.prisma.period.findUnique({ where: { id: period.id }, select: { afisareDate: true, penaltyAsOfDate: true, endDate: true } })
    const asOf = pRow ? penaltyAsOf(pRow) : new Date()

    const beRows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select be.id as "beId", be.code as "beCode", be.name as "beName", be.display_name as "displayName",
              coalesce(sum(bs.due_start - bs.payments),0)::float8 as debt, coalesce(sum(bs.due_end),0)::float8 as "dueEndTotal"
         from billing_entity be
         left join be_statement bs
           on bs.billing_entity_id = be.id and bs.community_id = be.community_id
          and bs.period_id = $2 and bs.fund_id = $3
        where be.community_id = $1
        group by be.id, be.code, be.name, be.display_name`,
      communityId, period.id, fund.id,
    )
    const beById = new Map(beRows.map((r) => [r.beId, r]))

    const unitRows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select bus.billing_entity_id as "beId", bus.unit_id as "unitId", u.code as "unitCode",
              sum(bus.due_start - bus.payments)::float8 as debt, sum(bus.due_end)::float8 as "dueEndSum"
         from be_unit_statement bus join unit u on u.id = bus.unit_id
        where bus.community_id = $1 and bus.period_id = $2 and bus.fund_id = $3
        group by bus.billing_entity_id, bus.unit_id, u.code`,
      communityId, period.id, fund.id,
    )
    const unitsByBe = new Map<string, any[]>()
    for (const r of unitRows) unitsByBe.set(r.beId, [...(unitsByBe.get(r.beId) ?? []), r])

    // Real remaining principal per (BE, unit) from OPEN buckets on this fund — the latest
    // PenaltyBucketPeriod row if the bucket has ever been advanced, else its full original
    // principal (never advanced yet, e.g. a fresh centralizator import).
    const bucketRows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select pb.billing_entity_id as "beId", pb.unit_id as "unitId",
              sum(coalesce(latest.principal_remaining, pb.principal_original))::float8 as remaining
         from penalty_bucket pb
         left join lateral (
           select pbp.principal_remaining from penalty_bucket_period pbp
            where pbp.bucket_id = pb.id order by pbp.period_seq desc limit 1
         ) latest on true
        where pb.community_id = $1 and pb.fund_id = $2 and pb.status = 'OPEN'
          and (pb.due_date is null or pb.due_date <= $3)
        group by pb.billing_entity_id, pb.unit_id
       having sum(coalesce(latest.principal_remaining, pb.principal_original)) > 0.005`,
      communityId, fund.id, asOf,
    )
    const bucketByBe = new Map<string, Map<string, number>>() // beId -> (unitId|'' -> remaining)
    let bucketBeTotal = new Map<string, number>()
    for (const r of bucketRows) {
      const m = bucketByBe.get(r.beId) ?? new Map<string, number>()
      m.set(r.unitId ?? '', Number(r.remaining))
      bucketByBe.set(r.beId, m)
      bucketBeTotal.set(r.beId, (bucketBeTotal.get(r.beId) ?? 0) + Number(r.remaining))
    }

    // Real, currently-active unit(s) per BE — the single source of truth for labels, independent
    // of whether BeUnitStatement/PenaltyBucket happen to carry per-unit data this period.
    const beIdsAll = Array.from(new Set([...beRows.map((r) => r.beId), ...bucketByBe.keys()]))
    const members = beIdsAll.length ? await this.prisma.billingEntityMember.findMany({
      where: { billingEntityId: { in: beIdsAll }, startSeq: { lte: period.seq }, OR: [{ endSeq: null }, { endSeq: { gte: period.seq } }] },
      select: { billingEntityId: true, unit: { select: { id: true, code: true } } },
    }) : []
    const activeUnitsByBe = new Map<string, Array<{ unitId: string; unitCode: string }>>()
    for (const m of members) {
      if (!m.unit) continue
      const arr = activeUnitsByBe.get(m.billingEntityId) ?? []
      arr.push({ unitId: m.unit.id, unitCode: m.unit.code })
      activeUnitsByBe.set(m.billingEntityId, arr)
    }
    // A BE with no CURRENTLY active unit (its membership ended — e.g. an ownership transfer) but
    // real debt/penalty still on the books: fall back to the unit it most recently held, so the
    // label still names a real apartment instead of nothing. Purely cosmetic — never changes which
    // debt/bucket is shown, only what the row is labelled with.
    const stillUnlabelled = beIdsAll.filter((id) => !(activeUnitsByBe.get(id)?.length))
    if (stillUnlabelled.length) {
      const past = await this.prisma.billingEntityMember.findMany({
        where: { billingEntityId: { in: stillUnlabelled } },
        orderBy: { startSeq: 'desc' },
        select: { billingEntityId: true, unit: { select: { id: true, code: true } } },
      })
      for (const m of past) {
        if (!m.unit || activeUnitsByBe.get(m.billingEntityId)?.length) continue
        activeUnitsByBe.set(m.billingEntityId, [{ unitId: m.unit.id, unitCode: m.unit.code }])
      }
    }

    const beIds = beIdsAll.filter((id) => {
      const be = beById.get(id)
      const liveDebt = be ? Number(be.debt) : 0
      const bucketTotal = bucketBeTotal.get(id) ?? 0
      return liveDebt > 0.005 || bucketTotal > 0.005
    })

    const debtors: any[] = []
    for (const beId of beIds) {
      const be = beById.get(beId) ?? { beCode: null, beName: null, displayName: null, debt: 0, dueEndTotal: 0 }
      const activeUnits = activeUnitsByBe.get(beId) ?? []
      const liveUnits = unitsByBe.get(beId) ?? []
      const bucketByUnit = bucketByBe.get(beId) ?? new Map<string, number>()

      if (activeUnits.length <= 1) {
        const unitCodes = activeUnits.length ? [activeUnits[0].unitCode] : []
        const liveDebt = round2(Number(be.debt ?? 0))
        const bucketOnly = bucketByUnit.get(activeUnits[0]?.unitId ?? '') ?? bucketByUnit.get('') ?? (bucketBeTotal.get(beId) ?? 0)
        debtors.push({ beCode: be.beCode, beName: be.beName, unitCodes, unitCode: unitCodes[0] ?? null, debt: liveDebt > 0.005 ? liveDebt : round2(bucketOnly) })
        continue
      }

      // Multi-unit BE: trust the live per-unit split only when it foots to the BE's own total —
      // same rule as the avizier's splitTrustedForBe, scoped to this one fund.
      const unitDueEndSum = liveUnits.reduce((s, u) => s + Number(u.dueEndSum ?? 0), 0)
      const liveTrusted = liveUnits.length > 0 && isUnitSplitTrusted(unitDueEndSum, Number(be.dueEndTotal ?? 0))
      const liveByUnitId = new Map(liveUnits.map((u) => [u.unitId, Number(u.debt)]))

      const resolved = activeUnits.map((u) => {
        const live = liveTrusted ? liveByUnitId.get(u.unitId) : undefined
        const bucket = bucketByUnit.get(u.unitId) ?? 0
        const debt = live != null ? live : bucket > 0.005 ? bucket : null
        return { u, debt }
      })

      if (resolved.every((r) => r.debt == null)) {
        const liveDebt = round2(Number(be.debt ?? 0))
        const bucketTotal = round2(bucketBeTotal.get(beId) ?? 0)
        debtors.push({ beCode: be.beCode, beName: be.beName, unitCodes: activeUnits.map((u) => u.unitCode), unitCode: null, debt: liveDebt > 0.005 ? liveDebt : bucketTotal })
      } else {
        for (const r of resolved) {
          debtors.push({ beCode: be.beCode, beName: be.beName, unitCodes: [r.u.unitCode], unitCode: r.u.unitCode, debt: round2(r.debt ?? 0) })
        }
      }
    }
    const withDebt = debtors.filter((d) => d.debt > 0.005)
    withDebt.sort((a, b) => b.debt - a.debt)

    return { periodCode: period.code, fundCode, fundName: fund.name, debtors: withDebt }
  }

  /** Vendor invoices with outstanding balance (gross − applied payments) > 0. */
  async unpaidVendorInvoices(communityId: string) {
    const rows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select vi.id, vi.number, v.name as vendor, vi.currency,
              vi.issue_date as "issueDate", vi.due_date as "dueDate",
              coalesce(vi.gross,0)::float8 as gross,
              coalesce(sum(vpa.amount),0)::float8 as paid,
              (coalesce(vi.gross,0) - coalesce(sum(vpa.amount),0))::float8 as outstanding
         from vendor_invoice vi
         left join vendor v on v.id = vi.vendor_id
         left join vendor_payment_application vpa on vpa.invoice_id = vi.id
        where vi.community_id = $1
        group by vi.id, vi.number, v.name, vi.currency, vi.issue_date, vi.due_date, vi.gross
        having (coalesce(vi.gross,0) - coalesce(sum(vpa.amount),0)) > 0.005
        order by vi.due_date asc nulls last, outstanding desc`,
      communityId,
    )
    const totalOutstanding = rows.reduce((s, r) => s + Number(r.outstanding), 0)
    return {
      count: rows.length,
      totalOutstanding: round2(totalOutstanding),
      invoices: rows.map((r) => ({ ...r, gross: round2(r.gross), paid: round2(r.paid), outstanding: round2(r.outstanding) })),
    }
  }

  /** Per-fund accrued revenue (all periods) vs the fund's total target + monthly target. */
  async fundsStatus(communityId: string) {
    const funds = await this.prisma.fund.findMany({
      where: { communityId },
      select: { id: true, code: true, name: true, currency: true, totalTarget: true, targetPlan: true, targets: true, allocation: true },
    })
    const accruedRows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select fund_id as "fundId", coalesce(sum(amount),0)::float8 as accrued
         from fund_ledger_entry
        where community_id = $1 and kind = 'REVENUE'
        group by fund_id`,
      communityId,
    )
    const accruedByFund = new Map(accruedRows.map((r) => [r.fundId, Number(r.accrued)]))
    return {
      funds: funds.map((f) => {
        const tp: any = f.targetPlan
        const monthly = tp?.perPeriodAmount != null ? Number(tp.perPeriodAmount) : null
        const total = f.totalTarget != null ? Number(f.totalTarget) : null
        const accrued = round2(accruedByFund.get(f.id) ?? 0)
        return {
          code: f.code,
          name: f.name,
          currency: f.currency,
          totalTarget: total,
          monthlyTarget: monthly,
          accrued,
          progressPct: total && total > 0 ? round2((accrued / total) * 100) : null,
          split: (f.allocation as any)?.split ?? (f.allocation as any)?.method ?? null,
        }
      }),
    }
  }

  /**
   * Avizier (listă de întreținere) for a period: per billing entity, the prior balance
   * (sold precedent), this-period charges broken down by category (services / funds / penalties),
   * payments, and total due. Categories are ordered services → funds → penalties.
   */
  /** #8: read the per-community avizier display config (normalized with defaults). */
  async getAvizierConfig(communityId: string): Promise<AvizierConfig> {
    const c = await this.prisma.community.findFirst({
      where: { OR: [{ id: communityId }, { code: communityId }] }, select: { features: true },
    })
    return normalizeAvizierConfig(((c?.features as any) || {}).avizierConfig)
  }

  /** #8: persist the avizier config under Community.features.avizierConfig (merges, other flags survive). */
  async setAvizierConfig(communityId: string, body: any): Promise<AvizierConfig> {
    const c = await this.prisma.community.findFirst({
      where: { OR: [{ id: communityId }, { code: communityId }] }, select: { id: true, features: true },
    })
    if (!c) throw new NotFoundException('Community not found')
    const features = ((c.features as any) || {})
    const next = normalizeAvizierConfig({ ...(features.avizierConfig || {}), ...body })
    await this.prisma.community.update({ where: { id: c.id }, data: { features: { ...features, avizierConfig: next } } })
    return next
  }

  /**
   * #16 Configurator support data: every fund with its DOMAIN-DERIVED default avizier super-group
   * (ignoring any config override — same derivation avizier() falls back to), so the configurator can
   * combine it live with the in-progress (unsaved) fundGroupOverrides to show the effective grouping
   * as the admin edits, without duplicating the domain→group logic on the frontend.
   */
  async avizierConfigContext(communityId: string) {
    const funds = await this.prisma.fund.findMany({ where: { communityId }, select: { code: true, name: true, allocation: true } })
    const fundDomain = new Map<string, string>(
      funds.map((f) => [f.code, String(((f.allocation as any)?.type ?? '')).trim().toLowerCase()]),
    )
    const defaultGroupOf = (code: string) =>
      code === 'EXPENSES' ? 'intretinere'
        : code === 'PENALIZARI' ? 'intretinere'
          : fundDomain.get(code) === 'strategic' ? 'reabilitare'
            : 'operational'
    return {
      funds: funds.map((f) => ({ code: f.code, name: f.name, defaultGroup: defaultGroupOf(f.code) })),
      superGroups: AVIZIER_FUND_GROUP_META,
    }
  }

  /**
   * Real ExpenseType catalog for a community — code, live name, its AllocationRule, and which
   * Fund it settles into via params.fundCode. Backs the "Configurare Servicii" admin UI so it can
   * assign real codes to descriptive domains instead of free text. `synthetic` lists avizier
   * columns with no ExpenseType row behind them (currently only APA_DIF, the water-difference
   * split — see the categoryLabels hardcode in avizier() below) so the UI can show them as
   * non-pickable, auto-computed entries.
   *
   * `splitSteps` surfaces the CURRENTLY ACTIVE leaves of ExpenseType.params.splitTemplate (the
   * real per-unit allocation engine — see allocation.service.ts's processSplits/resolveShares) —
   * each leaf's own `name` is already a human Romanian description (e.g. "Apa rece contorizată",
   * "Diferență citire apă rece") written at import time, so this is read-only, purely descriptive
   * plumbing: no new computation, just exposing what the engine already does. "Active" is decided
   * by the community's representative period's waterDifferenceMethod, the same switch
   * allocation.service.ts itself reads (a leaf with no `mode` is always active).
   */
  async expenseCatalog(communityId: string) {
    const [rows, funds, period] = await Promise.all([
      this.prisma.expenseType.findMany({
        where: { communityId },
        select: { code: true, name: true, ruleId: true, params: true, rule: { select: { method: true, name: true } } },
      }),
      this.prisma.fund.findMany({ where: { communityId }, select: { code: true, name: true, allocation: true } }),
      this.resolvePeriod(communityId),
    ])
    const waterDifferenceMethod = period
      ? (await this.prisma.period.findUnique({ where: { id: period.id }, select: { waterDifferenceMethod: true } }))?.waterDifferenceMethod || 'PROPORTIONAL'
      : 'PROPORTIONAL'
    const fundByCode = new Map(funds.map((f) => [f.code, f]))

    // First pass: parse each type's active split leaves and collect every meter id / measure-type
    // code they reference, so their real human names (Meter.name, MeasureType.name — already
    // stored as friendly Romanian text, e.g. "Contor comunitate - Apa Rece (total branșament)")
    // can be fetched in one batch and used to render an actual formula, not just a leaf's own name.
    const parsed = rows.map((e) => {
      const leaves: any[] = Array.isArray((e.params as any)?.splitTemplate) ? (e.params as any).splitTemplate : []
      const activeLeaves = leaves.filter((n) => !n?.mode || n.mode === waterDifferenceMethod)
      return { row: e, activeLeaves }
    })
    const meterIds = new Set<string>()
    const measureTypeCodes = new Set<string>()
    for (const { activeLeaves } of parsed) {
      for (const n of activeLeaves) {
        if (n?.derivedShare?.totalMeterId) meterIds.add(String(n.derivedShare.totalMeterId))
        if (n?.derivedShare?.partMeterId) meterIds.add(String(n.derivedShare.partMeterId))
        if (n?.allocation?.weightSource) measureTypeCodes.add(String(n.allocation.weightSource))
      }
    }
    const [meters, measureTypes] = await Promise.all([
      meterIds.size ? this.prisma.meter.findMany({ where: { meterId: { in: [...meterIds] } }, select: { meterId: true, name: true, scopeType: true, scopeCode: true, typeCode: true } }) : [],
      measureTypeCodes.size ? this.prisma.measureType.findMany({ where: { code: { in: [...measureTypeCodes] } }, select: { code: true, name: true, unit: true } }) : [],
    ])
    const meterName = (id?: string) => (id && meters.find((m) => m.meterId === id)?.name) || id || ''
    const measureTypeName = (code?: string) => (code && measureTypes.find((m) => m.code === code)?.name) || code || ''
    const measureTypeUnit = (code?: string) => (code && measureTypes.find((m) => m.code === code)?.unit) || null

    // Live reading for each referenced COMMUNITY-scope meter, at the representative period (see
    // resolvePeriod above) — so the difference explanation can show real numbers (branch reading,
    // Σ unit readings, residual), not just the formula. Meter → PeriodMeasure isn't a direct FK;
    // a meter's own (scopeType, typeCode) is what PeriodMeasure is actually keyed by.
    const communityMeters = meters.filter((m) => m.scopeType === 'COMMUNITY')
    const meterReadings = period && communityMeters.length
      ? await this.prisma.periodMeasure.findMany({
          where: { communityId, periodId: period.id, scopeType: 'COMMUNITY', typeCode: { in: communityMeters.map((m) => m.typeCode) } },
          select: { typeCode: true, value: true },
        })
      : []
    const meterValue = (id?: string) => {
      const m = id ? communityMeters.find((cm) => cm.meterId === id) : undefined
      const v = m ? meterReadings.find((r) => r.typeCode === m.typeCode)?.value : undefined
      return v == null ? null : Number(v)
    }

    const expenseTypes = parsed
      .map(({ row: e, activeLeaves }) => {
        const fundCode = (e.params as any)?.fundCode ?? null
        const fund = fundCode ? fundByCode.get(fundCode) : undefined
        const splitSteps = activeLeaves.filter((n) => n?.name).map((n) => {
          const weightLabel = measureTypeName(n?.allocation?.weightSource)
          // A "residual"-meter leaf is the difference portion of this split (see template.service.ts's
          // recomputeAggregationsAndDerived: residual = branch meter − Σ unit meters).
          const isDifference = /RESIDUAL/i.test(String(n?.derivedShare?.partMeterId ?? ''))
          const formula = n?.derivedShare
            ? `Parte din sumă: ${meterName(n.derivedShare.partMeterId)} din ${meterName(n.derivedShare.totalMeterId)}. Se împarte pe unități proporțional cu consumul propriu de ${weightLabel}.`
            : weightLabel ? `Se împarte pe unități proporțional cu consumul propriu de ${weightLabel}.` : ''
          return { id: String(n.id ?? n.name), name: String(n.name), isDifference, formula }
        })
        return {
          code: e.code,
          name: e.name,
          ruleId: e.ruleId,
          rule: { method: e.rule.method, name: e.rule.name },
          fundCode: fund?.code ?? fundCode ?? null,
          fundName: fund?.name ?? null,
          fundDomain: fund ? String(((fund.allocation as any)?.type ?? '')).trim().toLowerCase() || null : null,
          splitSteps,
        }
      })
      .sort((a, b) => a.name.localeCompare(b.name))
    const anchor =
      expenseTypes.find((e) => e.code === 'APA_RECE')?.code ??
      expenseTypes.find((e) => e.code === 'CANALIZARE')?.code ??
      null
    const contributingCodes = expenseTypes.filter((e) => e.splitSteps.some((s) => s.isDifference)).map((e) => e.code)

    // Build the synthetic difference column's own formula from the anchor type's two matching
    // leaves (the "contorizat" and "diferență" siblings share the same derivedShare.totalMeterId).
    let syntheticFormula = ''
    let syntheticReading: { totalValue: number | null; meteredValue: number | null; residualValue: number | null; unit: string | null } | null = null
    const anchorLeaves = anchor ? parsed.find(({ row }) => row.code === anchor)?.activeLeaves ?? [] : []
    const diffLeaf = anchorLeaves.find((n) => /RESIDUAL/i.test(String(n?.derivedShare?.partMeterId ?? '')))
    const meteredLeaf = anchorLeaves.find((n) => n?.derivedShare && n.derivedShare.totalMeterId === diffLeaf?.derivedShare?.totalMeterId && n !== diffLeaf)
    if (diffLeaf?.derivedShare) {
      syntheticFormula = `Diferență = ${meterName(diffLeaf.derivedShare.totalMeterId)} − ${meterName(meteredLeaf?.derivedShare?.partMeterId)} (înregistrată ca ${meterName(diffLeaf.derivedShare.partMeterId)}), redistribuită pe unități proporțional cu consumul propriu.`
      syntheticReading = {
        totalValue: meterValue(diffLeaf.derivedShare.totalMeterId),
        meteredValue: meterValue(meteredLeaf?.derivedShare?.partMeterId),
        residualValue: meterValue(diffLeaf.derivedShare.partMeterId),
        unit: measureTypeUnit(diffLeaf?.allocation?.weightSource) ?? 'm3',
      }
    }
    const synthetic = anchor
      ? [{ code: 'APA_DIF', label: 'Apă - diferență', anchorCode: anchor, contributingCodes, formula: syntheticFormula, reading: syntheticReading }]
      : []
    return { expenseTypes, synthetic, period: period ? { code: period.code } : null }
  }

  /**
   * Real ExpenseType.code display order, as chosen by the admin in "Configurare Servicii"
   * (Community.features.associationInfo.serviceConfig.domains[].serviceCodes — see
   * community.service.ts). Flattens domain order + intra-domain order into a single rank map,
   * inserting each synthetic column (e.g. APA_DIF) right after the real code it's computed from.
   * Used by avizier()'s category sort so the report's column order matches the config page.
   */
  private async serviceOrderIndex(communityId: string): Promise<Map<string, number>> {
    const [c, catalog] = await Promise.all([
      this.prisma.community.findFirst({ where: { OR: [{ id: communityId }, { code: communityId }] }, select: { features: true } }),
      this.expenseCatalog(communityId),
    ])
    const domains = (c?.features as any)?.associationInfo?.serviceConfig?.domains
    const order: string[] = []
    if (Array.isArray(domains)) {
      for (const dom of domains) {
        const codes = Array.isArray(dom?.serviceCodes) ? dom.serviceCodes : []
        for (const code of codes) {
          if (typeof code !== 'string') continue
          order.push(code)
          for (const s of catalog.synthetic) if (s.anchorCode === code) order.push(s.code)
        }
      }
    }
    return new Map(order.map((code, i) => [code, i]))
  }

  /**
   * Some real ExpenseType codes are ONE physical service billed as several invoice lines (e.g.
   * Aquatim's "Apa Rece" invoice: APA_RECE + CANALIZARE + PENALITATI_APA, each with its own
   * allocation rule) — those fold into ONE avizier column, summed, under the anchor code's own
   * name, via `params.service` on the ExpenseType (set from expenseSplits[].service — see
   * parse.ts). A code with no `service` override anchors its own column; APA_METEO is a
   * genuinely different service (rain water, not potable water) and stays separate even though
   * both sit under the same "Apă" domain. This is deliberately a finer grain than "Configurare
   * Servicii" domains, which stay a coarser, not-yet-wired-in zoom-out level for later (today
   * used only for column order, via serviceOrderIndex above).
   */
  private async serviceMergeMap(communityId: string): Promise<Map<string, { key: string; label: string }>> {
    const types = await this.prisma.expenseType.findMany({ where: { communityId }, select: { code: true, name: true, params: true } })
    const nameByCode = new Map(types.map((t) => [t.code, t.name]))
    const map = new Map<string, { key: string; label: string }>()
    for (const t of types) {
      const anchor = (t.params as any)?.service
      if (typeof anchor !== 'string' || anchor === t.code) continue
      map.set(t.code, { key: anchor, label: nameByCode.get(anchor) ?? anchor })
    }
    return map
  }

  async avizier(communityId: string, periodCode?: string, groupBy?: 'entity' | 'unit' | 'group') {
    const mode: 'entity' | 'unit' | 'group' = groupBy === 'unit' || groupBy === 'group' ? groupBy : 'entity'
    const period = await this.resolvePeriod(communityId, periodCode)
    if (!period) return { period: null, categories: [], rows: [], totals: null }
    const cfg = await this.getAvizierConfig(communityId)
    const serviceOrder = await this.serviceOrderIndex(communityId)
    const p = await this.prisma.period.findUnique({
      where: { id: period.id },
      select: { code: true, status: true, dueDate: true, afisareDate: true, seq: true },
    })

    // per-BE running balance from statements
    const stmtRows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select billing_entity_id as "beId",
              sum(due_start)::float8 as sold, sum(payments)::float8 as pay,
              sum(adjustments)::float8 as adj, sum(due_end)::float8 as total
         from be_statement where community_id = $1 and period_id = $2
        group by billing_entity_id`,
      communityId, period.id,
    )
    const stmt = new Map(stmtRows.map((r) => [r.beId, r]))

    // Penalties per (BE, source fund): `month` = the penalty actually posted this period (the
    // `penalty:<sourceFund>` community charges — the same figure PenaltyLedgerService.postFromReconciliation
    // bills), `total` = what is still owed on that source's penalty fund at the end of the period
    // (be_statement.due_end of the target fund: carried-over penalties + this month's − payments, with
    // manual overrides and write-offs / scutiri included). Grouped by the SOURCE fund so each fund's
    // penalties sit next to that fund's own column. A target fund maps to one source (the one with the
    // highest configured rate) so a balance is never shown twice.
    const penFundRows = await this.prisma.fund.findMany({ where: { communityId }, select: { code: true, allocation: true } })
    const penSourceByTarget = new Map<string, { code: string; rate: number }>()
    for (const f of penFundRows) {
      const a = (f.allocation as any) || {}
      if (a.penaltyPerDayPct == null) continue
      const target = a.penaltyFundCode || 'PENALIZARI'
      if (target === f.code) continue // self-targeted: no separate penalty balance to show
      const rate = Math.max(Number(a.penaltyPerDayPct) || 0, ...((a.penaltyRateHistory ?? []) as any[]).map((h) => Number(h?.ratePerDayPct) || 0))
      const cur = penSourceByTarget.get(target)
      if (!cur || rate > cur.rate || (rate === cur.rate && f.code < cur.code)) penSourceByTarget.set(target, { code: f.code, rate })
    }
    const penTargets = [...penSourceByTarget.keys()]
    const penMonthRows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select l.billing_entity_id as "beId", split_part(cc.source_key, ':', 2) as fund, coalesce(sum(l.amount),0)::float8 as amt
         from community_charge_line l join community_charge cc on cc.id = l.charge_id
        where cc.community_id = $1 and cc.period_id = $2 and cc.source_key like 'penalty:%'
        group by l.billing_entity_id, split_part(cc.source_key, ':', 2)`,
      communityId, period.id,
    )
    const penTotalRows: any[] = penTargets.length ? (await (this.prisma as any).$queryRawUnsafe(
      `select bs.billing_entity_id as "beId", tf.code as target, coalesce(sum(bs.due_end),0)::float8 as amt
         from be_statement bs join fund tf on tf.id = bs.fund_id
        where bs.community_id = $1 and bs.period_id = $2 and tf.code = any($3::text[])
        group by bs.billing_entity_id, tf.code`,
      communityId, period.id, penTargets,
    )).map((r: any) => ({ beId: r.beId, fund: penSourceByTarget.get(r.target)!.code, amt: r.amt })) : []
    // penaltyByFund: beId -> fundCode -> { month, total }; penaltyFundSet: funds that ever accrued.
    const penaltyByFund = new Map<string, Map<string, { month: number; total: number }>>()
    const penaltyFundSet = new Set<string>()
    const bumpPen = (beId: string, fund: string, key: 'month' | 'total', amt: number) => {
      const m = penaltyByFund.get(beId) ?? new Map<string, { month: number; total: number }>()
      const cur = m.get(fund) ?? { month: 0, total: 0 }
      cur[key] = round2(cur[key] + amt)
      m.set(fund, cur); penaltyByFund.set(beId, m)
      if (amt !== 0) penaltyFundSet.add(fund)
    }
    penMonthRows.forEach((r) => bumpPen(r.beId, r.fund, 'month', Number(r.amt)))
    penTotalRows.forEach((r) => bumpPen(r.beId, r.fund, 'total', Number(r.amt)))
    // per-BE all-funds roll-ups (used for the TOTAL row and back-compat fields)
    const penMonth = new Map<string, number>()
    const penTotal = new Map<string, number>()
    for (const [beId, byFund] of penaltyByFund) {
      let mo = 0, to = 0
      for (const v of byFund.values()) { mo += v.month; to += v.total }
      penMonth.set(beId, round2(mo)); penTotal.set(beId, round2(to))
    }

    // Manual penalty overrides live as two ADJUSTMENT legs (CHG_OVR_*) on the penalty fund. For display
    // we fold their net (override − computed) INTO the penalty figure (so the avizier shows the approved
    // penalty, not the gross) and OUT of the adjustments column (so it isn't double-counted). The ledger
    // keeps both legs for the audit trail; totalDue (from be_statement) is already net either way.
    const ovrRows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select l.billing_entity_id as "beId", coalesce(sum(l.amount),0)::float8 as delta
         from be_ledger_entry l join fund f on f.id = l.fund_id
        where l.community_id = $1 and l.period_id = $2 and l.ref_type in ('CHG_OVR_REV','CHG_OVR_SET') and f.code = 'PENALIZARI'
        group by l.billing_entity_id`,
      communityId, period.id,
    )
    const overrideDelta = new Map<string, number>(ovrRows.map((r) => [r.beId, Number(r.delta)]))
    // Kralik has exactly one real penalty-accruing fund — PENALIZARI pairs with EXPENSES
    // (Întreținere) only; every other fund's "penalty bucket" rows are an unrelated zero-rate
    // arrears-tracking artifact (see penalty_bucket.fund_id spanning REABILITARE_3/REPARATII/RULMENT
    // with rate=0 — not real historical penalty buckets, those only ever existed for EXPENSES). A
    // manual override must not get split across those, so make sure its home fund has a column.
    if ([...overrideDelta.values()].some((d) => d !== 0)) penaltyFundSet.add('EXPENSES')

    // per-BE per-fund arrears net of this period's fund-scoped payments (be_statement, grouped by
    // fund) — powers the "per Fond-Stare" view, which pairs each fund's Restanțe with its Curente
    // (raw charges, same as "Per fond") breakdown. Restanțe_shown = dueStart − payments, NOT clamped
    // at zero — an owner who paid more than their opening balance shows a negative (credit) figure
    // rather than a false zero, and Restanțe_shown + Curente(raw) always equals the fund's dueEnd.
    const soldFundRows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select bs.billing_entity_id as "beId", coalesce(f.code, 'ALTELE') as "fundCode",
              sum(bs.due_start)::float8 as sold, sum(bs.payments)::float8 as payments
         from be_statement bs left join fund f on f.id = bs.fund_id
        where bs.community_id = $1 and bs.period_id = $2
        group by bs.billing_entity_id, f.code`,
      communityId, period.id,
    )
    const soldByFundByBe = new Map<string, Record<string, number>>()
    // #18 raw per-fund Încasări (payments), for the new per-fund/TOTAL Încasări column — separate from
    // soldByFund above, which already nets payments into Restanțe.
    const paymentsByFundByBe = new Map<string, Record<string, number>>()
    for (const r of soldFundRows) {
      const m = soldByFundByBe.get(r.beId) ?? {}
      m[r.fundCode] = round2((m[r.fundCode] ?? 0) + Number(r.sold) - Number(r.payments))
      soldByFundByBe.set(r.beId, m)
      const pm = paymentsByFundByBe.get(r.beId) ?? {}
      pm[r.fundCode] = round2((pm[r.fundCode] ?? 0) + Number(r.payments))
      paymentsByFundByBe.set(r.beId, pm)
    }

    // Real per-unit payments/restanțe/penalties, wherever BeUnitStatement/PenaltyBucket actually
    // have them (charges: always; payments/adjustments: only when a payment/correction explicitly
    // named a unit — see PeriodService.computeUnitStatements). Absent for the un-tagged share of a
    // multi-unit billing entity's activity, same "don't fabricate" rule as everywhere else in this
    // method — `avizier()`'s unit/group rows fall back to 0 (+ the 🔗 badge) for those.
    const unitStmtRows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select unit_id as "unitId", billing_entity_id as "beId",
              sum(due_start)::float8 as sold, sum(payments)::float8 as pay,
              sum(adjustments)::float8 as adj, sum(due_end)::float8 as total
         from be_unit_statement where community_id = $1 and period_id = $2
        group by unit_id, billing_entity_id`,
      communityId, period.id,
    )
    const stmtByUnit = new Map(unitStmtRows.map((r) => [r.unitId, r]))
    // Trust a multi-unit BE's per-unit split only when its units' BeUnitStatement rows sum back
    // to exactly the BE's own BeStatement total (dueEnd, across all funds) — i.e. every payment/
    // adjustment that moved the BE-level number was also unit-tagged. A partial/incomplete split
    // would understate what's actually paid and make arrears look worse than they are, which is
    // worse than the honest 0+badge fallback — so an incomplete BE gets zero+badge on ALL of its
    // units, not a mix of real and fabricated-looking figures.
    // Accumulate raw (unrounded) and round only once at the end — rounding after every row's
    // addition compounds small per-fund/per-unit drift (observed: a genuine ~140 RON aggregate
    // rounded in 6+ separate additions can land exactly on the 0.01 tolerance boundary and fail
    // a strict `<` by floating-point noise alone, even though the real figures match to the cent).
    const unitDueEndSumByBe = new Map<string, number>()
    for (const r of unitStmtRows) unitDueEndSumByBe.set(r.beId, (unitDueEndSumByBe.get(r.beId) ?? 0) + Number(r.total))
    const splitTrustedForBe = new Set<string>()
    for (const [beId, sum] of unitDueEndSumByBe) {
      const beTotal = Number(stmt.get(beId)?.total ?? 0)
      if (isUnitSplitTrusted(sum, beTotal)) splitTrustedForBe.add(beId)
    }
    const unitSoldFundRows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select bus.unit_id as "unitId", coalesce(f.code, 'ALTELE') as "fundCode",
              sum(bus.due_start)::float8 as sold, sum(bus.payments)::float8 as payments
         from be_unit_statement bus left join fund f on f.id = bus.fund_id
        where bus.community_id = $1 and bus.period_id = $2
        group by bus.unit_id, f.code`,
      communityId, period.id,
    )
    const soldByFundByUnit = new Map<string, Record<string, number>>()
    const paymentsByFundByUnit = new Map<string, Record<string, number>>()
    for (const r of unitSoldFundRows) {
      const m = soldByFundByUnit.get(r.unitId) ?? {}
      m[r.fundCode] = round2((m[r.fundCode] ?? 0) + Number(r.sold) - Number(r.payments))
      soldByFundByUnit.set(r.unitId, m)
      const pm = paymentsByFundByUnit.get(r.unitId) ?? {}
      pm[r.fundCode] = round2((pm[r.fundCode] ?? 0) + Number(r.payments))
      paymentsByFundByUnit.set(r.unitId, pm)
    }
    // Same sources as the BE-level penMonthRows/penTotalRows above, per unit: posted penalty charge
    // lines (+ this unit's share of a manual override, whose legs are unit-split) and the penalty
    // fund's be_unit_statement.due_end.
    const unitPenMonthRows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select x."unitId", x.fund, sum(x.amt)::float8 as amt from (
         select l.unit_id as "unitId", split_part(cc.source_key, ':', 2) as fund, l.amount as amt
           from community_charge_line l join community_charge cc on cc.id = l.charge_id
          where cc.community_id = $1 and cc.period_id = $2 and cc.source_key like 'penalty:%' and l.unit_id is not null
         union all
         select d.unit_id, $3::text, d.amount
           from be_ledger_entry_detail d join fund f on f.id = d.fund_id
          where d.community_id = $1 and d.period_id = $2 and d.ref_type in ('CHG_OVR_REV','CHG_OVR_SET')
            and f.code = $4 and d.unit_id is not null
       ) x group by x."unitId", x.fund`,
      communityId, period.id, penSourceByTarget.get('PENALIZARI')?.code ?? 'EXPENSES', 'PENALIZARI',
    )
    const unitPenTotalRows: any[] = penTargets.length ? (await (this.prisma as any).$queryRawUnsafe(
      `select us.unit_id as "unitId", tf.code as target, coalesce(sum(us.due_end),0)::float8 as amt
         from be_unit_statement us join fund tf on tf.id = us.fund_id
        where us.community_id = $1 and us.period_id = $2 and tf.code = any($3::text[])
        group by us.unit_id, tf.code`,
      communityId, period.id, penTargets,
    )).map((r: any) => ({ unitId: r.unitId, fund: penSourceByTarget.get(r.target)!.code, amt: r.amt })) : []
    const penaltyByFundByUnit = new Map<string, Map<string, { month: number; total: number }>>()
    const bumpPenUnit = (unitId: string, fund: string, key: 'month' | 'total', amt: number) => {
      const m = penaltyByFundByUnit.get(unitId) ?? new Map<string, { month: number; total: number }>()
      const cur = m.get(fund) ?? { month: 0, total: 0 }
      cur[key] = round2(cur[key] + amt)
      m.set(fund, cur); penaltyByFundByUnit.set(unitId, m)
    }
    unitPenMonthRows.forEach((r) => bumpPenUnit(r.unitId, r.fund, 'month', Number(r.amt)))
    unitPenTotalRows.forEach((r) => bumpPenUnit(r.unitId, r.fund, 'total', Number(r.amt)))
    const penMonthByUnit = new Map<string, number>()
    const penTotalByUnit = new Map<string, number>()
    for (const [unitId, byFund] of penaltyByFundByUnit) {
      let mo = 0, to = 0
      for (const v of byFund.values()) { mo += v.month; to += v.total }
      penMonthByUnit.set(unitId, round2(mo)); penTotalByUnit.set(unitId, round2(to))
    }
    const finByUnit = (unitId: string) => {
      const s = stmtByUnit.get(unitId)
      const pbf = penaltyByFundByUnit.get(unitId)
      const penByFundOut: Record<string, { month: number; total: number }> = {}
      if (pbf) for (const [f, v] of pbf) penByFundOut[f] = { month: v.month, total: v.total }
      const soldPrecedent = round2(Number(s?.sold ?? 0))
      const payments = round2(Number(s?.pay ?? 0))
      const adjustments = round2(Number(s?.adj ?? 0))
      // totalDue: see the matching note in finByBe below — derived live from this unit's own
      // charge lines (byUnit) rather than BeUnitStatement.dueEnd's snapshot, so it stays correct
      // even on an OPEN, not-yet-prepared period.
      const curTotal = round2(Object.values(byUnit.get(unitId) ?? {}).reduce((x, v) => x + v, 0))
      return {
        soldPrecedent,
        soldByFund: soldByFundByUnit.get(unitId) ?? {},
        paymentsByFund: paymentsByFundByUnit.get(unitId) ?? {},
        penaltyMonth: round2(penMonthByUnit.get(unitId) ?? 0),
        penaltyTotal: round2(penTotalByUnit.get(unitId) ?? 0),
        penaltyByFund: penByFundOut,
        payments,
        adjustments,
        totalDue: round2(soldPrecedent - payments + adjustments + curTotal),
      }
    }
    // A unit "has real data" this period only if BeUnitStatement actually has a row for it — an
    // empty/never-populated unit (e.g. a period before this feature existed) must still fall back
    // to zero+badge, not a silent all-zero that looks identical to "genuinely nothing owed".
    const unitsWithRealStatement = new Set(unitStmtRows.map((r) => r.unitId))

    // per-BE (and, in the same pass, per-unit — grouping by both costs nothing extra and lets
    // "Unitate"/"Grup unități" mode re-sum these same lines by unit instead of by entity) per-
    // category current charges.
    const lineRows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select ccl.billing_entity_id as "beId", ccl.unit_id as "unitId",
              case when cc.source_key like 'penalty:%' then 'PEN:' || split_part(cc.source_key, ':', 2)
                   when ccl.meta->>'splitNodeId' like '%DIFERENTA' then 'APA_DIF'
                   when cc.source_type = 'FUND' then f.code
                   else coalesce(cc.allocation_snapshot->>'expenseType', 'ALTELE') end as label,
              sum(ccl.amount)::float8 as amt
         from community_charge_line ccl
         join community_charge cc on cc.id = ccl.charge_id
         left join fund f on f.id = cc.fund_id
        where ccl.community_id = $1 and ccl.period_id = $2
        group by ccl.billing_entity_id, ccl.unit_id, label`,
      communityId, period.id,
    )

    const bes = await this.prisma.billingEntity.findMany({
      where: { communityId },
      select: { id: true, code: true, name: true, order: true, displayName: true, primaryOwnerName: true },
    })
    const members = await this.prisma.billingEntityMember.findMany({
      where: { billingEntity: { communityId }, startSeq: { lte: p?.seq ?? 0 }, OR: [{ endSeq: null }, { endSeq: { gte: p?.seq ?? 0 } }] },
      select: { billingEntityId: true, unit: { select: { id: true, code: true } } },
    })
    const unitsByBe = new Map<string, string[]>()
    const beIdByUnitId = new Map<string, string>()
    members.forEach((m) => {
      if (!m.unit) return
      const arr = unitsByBe.get(m.billingEntityId) ?? []
      arr.push(m.unit.code)
      unitsByBe.set(m.billingEntityId, arr)
      beIdByUnitId.set(m.unit.id, m.billingEntityId)
    })

    // Per-unit identity + owner/contact resolution ("Unitate"/"Grup unități" modes) — built
    // unconditionally since it's cheap, and keeps this method's shape simple. Contact is just the
    // owning BillingEntity's own primaryOwnerName (or its first name) — no separate storage, no
    // query, since owner was never persisted separately from BillingEntity.name.
    const beById = new Map(bes.map((b) => [b.id, b]))
    const firstNameOf = (name: string) => name.split(',')[0].trim()
    // Name/displayName are traceable through periods (BillingEntityNameHistory) — a rename only
    // rewrites reports from its effective period forward, so this period's own view resolves
    // against whichever history row (if any) was open at this period's seq, falling back to the
    // entity's current name/displayName when it was never renamed.
    const nameHistoryRows = await this.prisma.billingEntityNameHistory.findMany({
      where: { billingEntity: { communityId } },
      select: { billingEntityId: true, name: true, displayName: true, startSeq: true, endSeq: true },
    })
    const nameHistoryByBe = new Map<string, typeof nameHistoryRows>()
    for (const h of nameHistoryRows) {
      const arr = nameHistoryByBe.get(h.billingEntityId) ?? []
      arr.push(h)
      nameHistoryByBe.set(h.billingEntityId, arr)
    }
    const aviSeq = p?.seq ?? 0
    const resolveBeName = (be: { id: string; name: string; displayName: string | null }): { name: string; displayName: string | null } =>
      resolveBeNameShared(be, aviSeq, nameHistoryByBe)
    // Always fetched now (not just for unit/group mode) — entity mode's own rows need it too,
    // to resolve each multi-unit BE's member units for `unitBreakdown` (the Proprietar-mode
    // expand/collapse drilldown).
    const allUnits = await this.prisma.unit.findMany({
      where: { communityId },
      select: { id: true, code: true, name: true, type: true, floorNumber: true, staircase: true, order: true },
    })
    const unitById = new Map(allUnits.map((u) => [u.id, u]))
    const unitIdByCode = new Map(allUnits.map((u) => [u.code, u.id]))
    const contactForUnit = (unitId: string): string | null => {
      const beId = beIdByUnitId.get(unitId)
      const be = beId ? beById.get(beId) : undefined
      return be ? (be.primaryOwnerName || firstNameOf(resolveBeName(be).name)) : null
    }

    // Physical-group (PHYS_ UnitGroup) resolution, period-correct, private groups only — the
    // building's own common/technical spaces never carry CPI or charges, excluded the same way
    // the Units/Persoane pages already exclude "Gr Spatii Comune".
    const groupIdByUnitId = new Map<string, string>()
    const groupMetaById = new Map<string, { id: string; name: string }>()
    if (mode === 'group') {
      const groupMembers = await this.prisma.unitGroupMember.findMany({
        where: {
          group: { communityId, code: { startsWith: 'PHYS_' } },
          startSeq: { lte: p?.seq ?? 0 },
          OR: [{ endSeq: null }, { endSeq: { gte: p?.seq ?? 0 } }],
        },
        select: { unitId: true, group: { select: { id: true, name: true } } },
      })
      const BILLABLE_TYPES = new Set(['apartament', 'sad', 'comercial'])
      const unitsByGroupId = new Map<string, string[]>()
      for (const gm of groupMembers) {
        groupIdByUnitId.set(gm.unitId, gm.group.id)
        groupMetaById.set(gm.group.id, gm.group)
        const arr = unitsByGroupId.get(gm.group.id) ?? []
        arr.push(gm.unitId)
        unitsByGroupId.set(gm.group.id, arr)
      }
      for (const [groupId, unitIds] of unitsByGroupId) {
        const isComune = unitIds.every((uid) => {
          const t = (unitById.get(uid)?.type || '').toLowerCase()
          return !BILLABLE_TYPES.has(t) && t !== 'boxa'
        })
        if (isComune) {
          for (const uid of unitIds) groupIdByUnitId.delete(uid)
          groupMetaById.delete(groupId)
        }
      }
    }

    const funds = await this.prisma.fund.findMany({ where: { communityId }, select: { code: true, name: true, allocation: true } })
    const fundCodes = new Set(funds.map((f) => f.code))
    // Fund domain (from allocation.type) drives the coarse avizier grouping (#2). See AVIZIER_FUND_GROUP_META.
    const fundDomain = new Map<string, string>(
      funds.map((f) => [f.code, String(((f.allocation as any)?.type ?? '')).trim().toLowerCase()]),
    )

    // #7 INFO fields per BE: cotă-parte (CPI, from the SQM measure) and residents take the latest
    // value at-or-before this period (structural attributes); water consumption is THIS period's
    // reading only. Units map to their BE through the temporal membership window (earliest as a
    // forward-fallback, mirroring reports.cpiByBe so injected history isn't zeroed).
    const infoRows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `with mem as (
         select distinct on (bem.unit_id) bem.unit_id, bem.billing_entity_id as be_id
           from billing_entity_member bem join billing_entity be on be.id = bem.billing_entity_id
          where be.community_id = $1
          order by bem.unit_id,
                   (bem.start_seq <= $2 and (bem.end_seq is null or bem.end_seq >= $2)) desc,
                   bem.start_seq asc
       ),
       sqm as (
         select distinct on (pm.scope_id) pm.scope_id as unit_id, pm.value
           from period_measure pm join period p on p.id = pm.period_id
          where pm.community_id = $1 and pm.type_code = 'SQM' and pm.scope_type = 'UNIT'
          order by pm.scope_id, (p.seq <= $2) desc, case when p.seq <= $2 then -p.seq else p.seq end asc
       ),
       res as (
         select distinct on (pm.scope_id) pm.scope_id as unit_id, pm.value
           from period_measure pm join period p on p.id = pm.period_id
          where pm.community_id = $1 and pm.type_code = 'RESIDENTS' and pm.scope_type = 'UNIT'
          order by pm.scope_id, (p.seq <= $2) desc, case when p.seq <= $2 then -p.seq else p.seq end asc
       ),
       cons as (
         select pm.scope_id as unit_id, sum(pm.value)::float8 as value
           from period_measure pm
          where pm.community_id = $1 and pm.type_code = 'WATER_COLD' and pm.scope_type = 'UNIT' and pm.period_id = $3
          group by pm.scope_id
       )
       select mem.be_id as "beId", mem.unit_id as "unitId",
              sqm.value::float8 as cpi,
              res.value::float8 as residents,
              cons.value::float8 as consumption
         from mem
         left join sqm on sqm.unit_id = mem.unit_id
         left join res on res.unit_id = mem.unit_id
         left join cons on cons.unit_id = mem.unit_id`,
      communityId, p?.seq ?? 0, period.id,
    )
    const infoByUnit = new Map<string, { cpi: number | null; residents: number | null; consumption: number | null }>(
      infoRows.map((r) => [r.unitId, {
        cpi: r.cpi == null ? null : round2(Number(r.cpi)),
        residents: r.residents == null ? null : Number(r.residents),
        consumption: r.consumption == null ? null : round2(Number(r.consumption)),
      }]),
    )
    // Accumulate raw (unrounded) sums per BE and round only once at the end — rounding at every
    // step (as this used to) compounds: e.g. a 3-unit BE with CPI 2.297+2.297+2.296=6.890 rounded
    // incrementally goes 2.30 -> 4.60 -> 6.90, a 0.01 excess that then propagates into the
    // avizier's CPI-sum Total row (which itself just adds up these already-rounded per-row values).
    const infoByBe = new Map<string, { cpi: number | null; residents: number | null; consumption: number | null }>()
    const rawByBe = new Map<string, { cpi: number; hasCpi: boolean; residents: number; hasResidents: boolean; consumption: number; hasConsumption: boolean }>()
    for (const r of infoRows) {
      const cur = rawByBe.get(r.beId) ?? { cpi: 0, hasCpi: false, residents: 0, hasResidents: false, consumption: 0, hasConsumption: false }
      if (r.cpi != null) { cur.cpi += Number(r.cpi); cur.hasCpi = true }
      if (r.residents != null) { cur.residents += Number(r.residents); cur.hasResidents = true }
      if (r.consumption != null) { cur.consumption += Number(r.consumption); cur.hasConsumption = true }
      rawByBe.set(r.beId, cur)
    }
    for (const [beId, cur] of rawByBe) {
      infoByBe.set(beId, {
        cpi: cur.hasCpi ? round2(cur.cpi) : null,
        residents: cur.hasResidents ? cur.residents : null,
        consumption: cur.hasConsumption ? round2(cur.consumption) : null,
      })
    }
    // Column display labels come from the data (expense-type / fund names) — the frontend renders these
    // rather than hardcoding a code→label map. APA_DIF is the synthetic water-difference column.
    const expTypes = await this.prisma.expenseType.findMany({ where: { communityId }, select: { code: true, name: true } })
    const serviceMerge = await this.serviceMergeMap(communityId)
    const categoryLabels: Record<string, string> = { APA_DIF: 'Apă - diferență' }
    for (const e of expTypes) if (e.name) categoryLabels[e.code] = e.name
    for (const f of funds) if (f.name) categoryLabels[f.code] = f.name
    const rank = (label: string) => (label === 'PENALIZARI' || label.startsWith('PEN:') ? 2 : fundCodes.has(label) ? 1 : 0)

    // charges per BE keyed by category. Penalty (`PEN:<fund>`) amounts stay in the charge map AND are
    // registered as a category — catToGroup (below) already maps every `PEN:<fund>` label to the
    // PENALIZARI group, so this is what makes PENALIZARI's own Curente/Restanțe (the same generic
    // per-fund columns every other fund gets) actually show the amount, instead of it only reaching
    // the BE's grand total invisibly.
    const byBe = new Map<string, Record<string, number>>()
    const byUnit = new Map<string, Record<string, number>>()
    const catSet = new Set<string>()
    for (const r of lineRows) {
      const label = serviceMerge.get(r.label)?.key ?? r.label
      catSet.add(label)
      const m = byBe.get(r.beId) ?? {}
      m[label] = round2((m[label] ?? 0) + Number(r.amt))
      byBe.set(r.beId, m)
      const mu = byUnit.get(r.unitId) ?? {}
      mu[label] = round2((mu[label] ?? 0) + Number(r.amt))
      byUnit.set(r.unitId, mu)
    }
    const categories = [...catSet].sort((a, b) =>
      rank(a) - rank(b) || ((serviceOrder.get(a) ?? 1e6) - (serviceOrder.get(b) ?? 1e6)) || a.localeCompare(b))

    // map each category to its owning fund group (services → EXPENSES, contributions → own fund, penalties → PENALIZARI)
    const catFundRows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select distinct
              case when cc.source_key like 'penalty:%' then 'PEN:' || split_part(cc.source_key, ':', 2)
                   when cc.source_type = 'FUND' then f.code
                   else coalesce(cc.allocation_snapshot->>'expenseType', 'ALTELE') end as label,
              case when cc.source_key like 'penalty:%' then 'PENALIZARI' else coalesce(f.code, 'ALTELE') end as "fundGroup",
              case when cc.source_key like 'penalty:%' then 'Penalizări' else coalesce(f.name, f.code, 'Altele') end as "fundName"
         from community_charge cc left join fund f on f.id = cc.fund_id
        where cc.community_id = $1 and cc.period_id = $2`,
      communityId, period.id,
    )
    const catToGroup = new Map<string, { key: string; label: string }>()
    catFundRows.forEach((r) => catToGroup.set(r.label, { key: r.fundGroup, label: r.fundName }))
    // APA_DIF is derived at the line level (the water-difference split), so it isn't in the charge-level
    // catFundRows above — place it in the same group as apa rece (Expenses).
    const waterGrp = catToGroup.get('APA_RECE') ?? catToGroup.get('CANALIZARE')
    if (waterGrp && !catToGroup.has('APA_DIF')) catToGroup.set('APA_DIF', waterGrp)
    const groupRank = (k: string) => (k === 'EXPENSES' ? 0 : k === 'PENALIZARI' ? 9 : 1)
    // #2/#17 coarse avizier bucket for a fund group: services → Întreținere, strategic (reabilitare)
    // funds → Fond Reabilitare, everything else → Fond Operațional. Penalties nest under Întreținere
    // too — they're an accessory of a fund's own arrears, not a domain of their own. Derived from the
    // fund's domain (allocation.type), not per-code hardcoded (except EXPENSES/PENALIZARI, which are
    // fixed community-wide concepts, not amenable to a generic domain lookup).
    const superGroupMeta = new Map(AVIZIER_FUND_GROUP_META.map((g) => [g.key, g]))
    // #8: an admin-set override (config.fundGroupOverrides[fundCode]) wins over the domain-derived bucket.
    const superGroupKeyOf = (groupKey: string) =>
      cfg.fundGroupOverrides[groupKey]
        ?? (groupKey === 'EXPENSES' ? 'intretinere'
          : groupKey === 'PENALIZARI' ? 'intretinere'
            : fundDomain.get(groupKey) === 'strategic' ? 'reabilitare'
              : 'operational')
    const sgLabelOf = (sgKey: string, fallback: string) => cfg.fundGroupLabels[sgKey] ?? superGroupMeta.get(sgKey)?.label ?? fallback
    // Alternative banding by management dimension (see AVIZIER_DIMENSION_META) — the UI offers it as a
    // second view; same per-fund derivation, ignoring the admin's fund-group overrides.
    const dimMeta = new Map(AVIZIER_DIMENSION_META.map((g) => [g.key, g]))
    const dimensionOf = (groupKey: string) => {
      const key = groupKey === 'EXPENSES' || groupKey === 'PENALIZARI' ? 'OPERATIONAL' : fundDomain.get(groupKey) === 'strategic' ? 'STRATEGIC' : 'TACTIC'
      return { key, label: dimMeta.get(key)?.label ?? key }
    }
    const groupMap = new Map<string, { key: string; label: string; superGroup: { key: string; label: string }; dimension: { key: string; label: string }; categories: string[] }>()
    for (const c of categories) {
      const g = catToGroup.get(c) || { key: 'ALTELE', label: 'Altele' }
      const sgKey = superGroupKeyOf(g.key)
      const entry = groupMap.get(g.key)
        ?? { key: g.key, label: g.label, superGroup: { key: sgKey, label: sgLabelOf(sgKey, g.label) }, dimension: dimensionOf(g.key), categories: [] }
      entry.categories.push(c)
      groupMap.set(g.key, entry)
    }
    // Some funds carry arrears but had no current-period charge this cycle (e.g. a Reabilitare fund
    // billed only sporadically) — they'd otherwise have no group/column at all, making their Restanțe
    // invisible to any per-fund view (notably "Per fond-stare", which pairs Restanțe with Curente per
    // fund). Add a zero-category placeholder group for any such fund so its Restanțe still gets shown.
    for (const code of new Set(soldFundRows.map((r) => String(r.fundCode)))) {
      if (groupMap.has(code)) continue
      const fundRow = funds.find((f) => f.code === code)
      const label = code === 'PENALIZARI' ? 'Penalizări' : (fundRow?.name ?? (code === 'ALTELE' ? 'Altele' : code))
      const sgKey = superGroupKeyOf(code)
      groupMap.set(code, { key: code, label, superGroup: { key: sgKey, label: sgLabelOf(sgKey, label) }, dimension: dimensionOf(code), categories: [] })
    }
    // #16 explicit admin order (config.groupOrder / config.fundOrder) wins; anything not listed keeps
    // the old default rank but sorts after every explicitly-ordered entry.
    const sgOrderIdx = (k: string) => { const i = cfg.groupOrder.indexOf(k); return i >= 0 ? i : 1000 + (superGroupMeta.get(k)?.sortOrder ?? 5) }
    const fundOrderIdx = (k: string) => { const i = cfg.fundOrder.indexOf(k); return i >= 0 ? i : 1000 + groupRank(k) }
    const groups = [...groupMap.values()].sort((a, b) =>
      sgOrderIdx(a.superGroup.key) - sgOrderIdx(b.superGroup.key)
      || fundOrderIdx(a.key) - fundOrderIdx(b.key)
      || a.label.localeCompare(b.label))

    // Payments/Restanțe/Penalties/TotalDue are billing-entity concepts (`BeStatement` has zero
    // unit granularity) — computed once per BE here so unit/group rows can reuse the exact same
    // figures entity rows show, instead of re-deriving them.
    const finByBe = (beId: string) => {
      const s = stmt.get(beId)
      const delta = overrideDelta.get(beId) ?? 0 // net (override − computed); folded into penalty display
      const grossMonth = penMonth.get(beId) ?? 0
      const pbf = penaltyByFund.get(beId)
      const penByFundOut: Record<string, { month: number; total: number }> = {}
      if (pbf) for (const [f, v] of pbf) penByFundOut[f] = { month: v.month, total: v.total }
      // The override's delta always belongs on EXPENSES (see the penaltyFundSet note above) — never
      // split across whichever funds happen to have a (zero-rate, unrelated) penalty_bucket row.
      // Only `month` needs it: `total` is the penalty fund's due_end, which already nets the override legs.
      if (delta !== 0) {
        const cur = penByFundOut.EXPENSES ?? { month: 0, total: 0 }
        penByFundOut.EXPENSES = { month: round2(cur.month + delta), total: cur.total }
      }
      const soldPrecedent = round2(Number(s?.sold ?? 0))
      const payments = round2(Number(s?.pay ?? 0))
      const rawAdjustments = round2(Number(s?.adj ?? 0))
      // totalDue is derived live (soldPrecedent − payments + adjustments + this period's own
      // charges) instead of trusting BeStatement.dueEnd's snapshot directly. BeStatement.charges
      // is only refreshed by PeriodService.prepare()/approve() — an OPEN period whose charges
      // were staged into community_charge_line by another path (a late invoice import, a data-fix
      // script) can sit with a stale, too-low dueEnd until the next prepare. `byBe` (built above
      // from community_charge_line, same source `curentTotal` already uses) must agree with
      // BeStatement.charges to the cent once truly in sync (see CLAUDE.md's own charges-audit
      // invariant) — recomputing from it here means Avizier always shows the full, reviewable
      // total, whether or not the period has been prepared yet.
      const curTotal = round2(Object.values(byBe.get(beId) ?? {}).reduce((x, v) => x + v, 0))
      return {
        soldPrecedent,
        soldByFund: soldByFundByBe.get(beId) ?? {},
        paymentsByFund: paymentsByFundByBe.get(beId) ?? {},
        penaltyMonth: round2(grossMonth + delta),
        penaltyTotal: round2(penTotal.get(beId) ?? 0),
        penaltyByFund: penByFundOut,
        payments,
        adjustments: round2(rawAdjustments - delta),
        totalDue: round2(soldPrecedent - payments + rawAdjustments + curTotal),
        _delta: delta,
      }
    }

    // "Unitate" / "Grup unități" rows — and now the Proprietar-mode `unitBreakdown` drilldown
    // below — show REAL payments/restanțe/penalties whenever we can trust them: always for a
    // single-unit billing entity (no ambiguity), and for a multi-unit one only once every
    // unit's BeUnitStatement is verified to sum back to the BE's own total (see
    // splitTrustedForBe above). Otherwise zeroed rather than repeating/guessing the BE's
    // aggregate on every one of its units — the 🔗 badge points an admin at Proprietar mode
    // (or, now, at expanding that same row) for the real combined figure.
    const zeroFinancials = {
      soldPrecedent: 0,
      soldByFund: {} as Record<string, number>,
      paymentsByFund: {} as Record<string, number>,
      penaltyMonth: 0, penaltyTotal: 0,
      penaltyByFund: {} as Record<string, { month: number; total: number }>,
      payments: 0, adjustments: 0, totalDue: 0,
    }

    // A unit's outstanding balance that moved to a new owner at an ownership change
    // (Correction type OWNERSHIP_TRANSFER — not period-scoped, a declared transfer stays true
    // from the period it was made onward) — surfaced on the receiving BE's row so an admin can
    // see "this much of what I owe isn't from my own activity" instead of it silently merging
    // into the normal figures.
    const transferRows = await this.prisma.correction.findMany({
      where: { communityId, type: 'OWNERSHIP_TRANSFER', status: 'ACTIVE' },
      select: { billingEntityId: true, payload: true },
    })
    const inheritedFromByBe = new Map<string, { beName: string; byFund: Record<string, number>; total: number }>()
    for (const t of transferRows) {
      const payload = (t.payload ?? {}) as any
      const toId: string | undefined = payload.toBillingEntityId
      const perFund = (payload.perFund ?? {}) as Record<string, number>
      if (!toId || !t.billingEntityId) continue
      const fromBe = beById.get(t.billingEntityId)
      if (!fromBe) continue
      const total = round2(Object.values(perFund).reduce((s, v) => s + Number(v), 0))
      inheritedFromByBe.set(toId, { beName: resolveBeName(fromBe).name, byFund: perFund, total })
    }

    // Short apartment label from a full unit code ("400191-C1-U8-AP 3" → "AP 3") — same
    // transform as frontend/src/components/community-admin/beLabel.ts's shortUnit, duplicated
    // here (not imported — this is backend code) purely so unitBreakdown can be sorted in the
    // order an admin actually reads unit labels in, not the raw code's own U-number ordering
    // (which routinely disagrees, e.g. "…U14-AP 11A" sorts before "…U32-AP 11" by code).
    const shortUnitLabel = (code: string) => code.split('-').slice(3).join('-') || code
    const entityRows = bes
      .map((be) => {
        const charges = byBe.get(be.id) ?? {}
        const curTotal = round2(Object.values(charges).reduce((x, v) => x + v, 0))
        const { _delta, ...fin } = finByBe(be.id)
        const rn = resolveBeName(be)
        const unitCodes = unitsByBe.get(be.id) ?? []
        // Per-unit drilldown for the Proprietar-mode expand toggle — only built for multi-unit
        // BEs (a single-unit BE's own row already IS the unit's row, nothing to expand into).
        let unitBreakdown: any[] | undefined
        if (unitCodes.length > 1) {
          const beTrusted = splitTrustedForBe.has(be.id)
          unitBreakdown = unitCodes
            .slice()
            .sort((a, b) => shortUnitLabel(a).localeCompare(shortUnitLabel(b), 'ro', { numeric: true }))
            .map((code) => {
            const unitId = unitIdByCode.get(code)
            const uCharges = unitId ? (byUnit.get(unitId) ?? {}) : {}
            const uCurTotal = round2(Object.values(uCharges).reduce((x, v) => x + v, 0))
            const uTrusted = !!(beTrusted && unitId && unitsWithRealStatement.has(unitId))
            const { _delta: _ud, ...ufin } = uTrusted ? { ...finByUnit(unitId!), _delta: 0 } : { ...zeroFinancials, _delta: 0 }
            if (!uTrusted) ufin.totalDue = uCurTotal
            return {
              rowKey: `${be.code}::${code}`,
              // The real BE code (not the unit's own code) — the per-cell drilldowns
              // (openCell/openSold/openPayments/openPenalty) are inherently BE-scoped, no
              // unit-level equivalent exists, so a click from an expanded row explains the
              // whole entity, same as clicking the parent row itself would.
              beCode: be.code,
              // No displayName here — beLabel() falls back to shortUnit(units[0]) for the
              // primary label ("400191-C1-U32-AP 11" → "AP 11"), same as Unitate mode.
              beName: unitId ? (contactForUnit(unitId) ?? '') : '',
              displayName: null,
              units: [code],
              cpi: unitId ? (infoByUnit.get(unitId)?.cpi ?? null) : null,
              residents: unitId ? (infoByUnit.get(unitId)?.residents ?? null) : null,
              consumption: unitId ? (infoByUnit.get(unitId)?.consumption ?? null) : null,
              charges: uCharges,
              curentTotal: uCurTotal,
              contactMismatch: false,
              trusted: uTrusted,
              ...ufin,
            }
          })
        }
        return {
          rowKey: be.code,
          beCode: be.code,
          beName: rn.name,
          displayName: rn.displayName ?? null,
          order: be.order,
          units: unitCodes,
          cpi: infoByBe.get(be.id)?.cpi ?? null,
          residents: infoByBe.get(be.id)?.residents ?? null,
          consumption: infoByBe.get(be.id)?.consumption ?? null,
          charges,
          curentTotal: round2(curTotal + _delta),
          contactMismatch: false,
          unitBreakdown,
          inheritedFrom: inheritedFromByBe.get(be.id),
          ...fin,
        }
      })
      // Net restanța (soldPrecedent − payments), not the raw opening balance — a BE whose entire
      // opening balance was settled this period (e.g. transferred away via OWNERSHIP_TRANSFER)
      // has a real opening balance but owes nothing now; it shouldn't linger as a visible
      // all-zero row just because `soldPrecedent` itself is historically non-zero.
      .filter((r) => round2(r.soldPrecedent - r.payments) !== 0 || r.curentTotal !== 0 || r.totalDue !== 0 || r.penaltyTotal !== 0)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    const unitRows = mode !== 'unit' ? [] : allUnits
      .map((u) => {
        const charges = byUnit.get(u.id) ?? {}
        const curTotal = round2(Object.values(charges).reduce((x, v) => x + v, 0))
        const beId = beIdByUnitId.get(u.id)
        const be = beId ? beById.get(beId) : undefined
        const contact = contactForUnit(u.id) ?? (be ? (resolveBeName(be).displayName || resolveBeName(be).name) : '')
        // A billing entity spanning more than one unit (e.g. one owner holding both an
        // apartment and a separate storage unit) has no per-unit split for payments/restanțe
        // unless verified trustworthy (see splitTrustedForBe above) — flag the sibling unit(s)
        // regardless, so the UI can always point an admin at Proprietar mode too.
        const siblingUnits = beId ? (unitsByBe.get(beId) ?? []) : []
        const shared = siblingUnits.length > 1 ? siblingUnits.filter((c) => c !== u.code) : undefined
        const single = beId && !shared
        const trusted = beId && shared && splitTrustedForBe.has(beId) && unitsWithRealStatement.has(u.id)
        // Only badge the row when its financials are actually still the zero fallback — once a
        // multi-unit BE's split is verified real (`trusted`), the numbers speak for themselves.
        const sharedWithUnits = shared && !trusted ? shared : undefined
        const { _delta, ...fin } = single ? finByBe(beId!) : trusted ? { ...finByUnit(u.id), _delta: 0 } : { ...zeroFinancials, _delta: 0 }
        // The zero fallback must not claim "nothing owed" when there ARE real charges this
        // period — Total is at least this period's own Curente even when the carried restanțe
        // are unknown at unit granularity (understating reality is honest; a flat 0 isn't).
        if (!single && !trusted) fin.totalDue = curTotal
        return {
          rowKey: u.id,
          beCode: be?.code ?? u.code, beName: contact, displayName: null, order: 0,
          units: [u.code],
          cpi: infoByUnit.get(u.id)?.cpi ?? null,
          residents: infoByUnit.get(u.id)?.residents ?? null,
          consumption: infoByUnit.get(u.id)?.consumption ?? null,
          charges, curentTotal: curTotal, contactMismatch: false, sharedWithUnits,
          ...fin,
          // Same row sequence as the association's own official "Lista de plată" table —
          // Unit.order (synced from data/Kralik/def.json's structure[].order via
          // sync-kralik-display-order.ts), not the old floor+name heuristic, which didn't match.
          _sortOrder: u.order || 999, _sortName: u.name || shortUnitLabel(u.code),
        }
      })
      .filter((r) => r.curentTotal !== 0 || r.cpi != null)
      .sort((a, b) => a._sortOrder - b._sortOrder || a._sortName.localeCompare(b._sortName, 'ro', { numeric: true }))
      .map(({ _sortOrder, _sortName, ...r }) => r)

    const groupRowsAgg = new Map<string, { name: string; unitIds: string[] }>()
    for (const [unitId, groupId] of groupIdByUnitId) {
      const meta = groupMetaById.get(groupId)!
      const g = groupRowsAgg.get(groupId) ?? { name: meta.name, unitIds: [] }
      g.unitIds.push(unitId)
      groupRowsAgg.set(groupId, g)
    }
    const groupRows = mode !== 'group' ? [] : [...groupRowsAgg.entries()]
      .map(([groupId, g]) => {
        const charges: Record<string, number> = {}
        for (const uid of g.unitIds) for (const [k, v] of Object.entries(byUnit.get(uid) ?? {})) charges[k] = round2((charges[k] ?? 0) + v)
        let cpi: number | null = null
        for (const uid of g.unitIds) { const c = infoByUnit.get(uid)?.cpi; if (c != null) cpi = round2((cpi ?? 0) + c) }
        const apartmentUnitId = g.unitIds.find((uid) => {
          const t = (unitById.get(uid)?.type || '').toLowerCase()
          return t === 'apartament' || t === 'sad' || t === 'comercial'
        })
        const distinctContacts = [...new Set(g.unitIds.map((uid) => contactForUnit(uid)).filter((n): n is string => !!n))]
        let beName = distinctContacts[0] ?? ''
        let contactMismatch = false
        if (distinctContacts.length > 1) {
          const lead = apartmentUnitId ? contactForUnit(apartmentUnitId) : null
          beName = (lead ? [lead, ...distinctContacts.filter((n) => n !== lead)] : distinctContacts).join(', ')
          contactMismatch = true
        }
        const apartmentBeId = apartmentUnitId ? beIdByUnitId.get(apartmentUnitId) : undefined
        const apartmentBeCode = apartmentBeId ? beById.get(apartmentBeId)?.code : undefined
        // Same sibling-unit flag as unit mode, but scoped to units OUTSIDE this physical group
        // that still share the group's resolved billing entity (a BE split across two separate
        // physical groups, not just across units within the same one).
        const groupUnitCodes = new Set(g.unitIds.map((uid) => unitById.get(uid)?.code ?? uid))
        const outsideSiblings = apartmentBeId ? (unitsByBe.get(apartmentBeId) ?? []).filter((c) => !groupUnitCodes.has(c)) : []
        const sharedWithUnits = outsideSiblings.length ? outsideSiblings : undefined
        const { _delta, ...fin } = apartmentBeId && !sharedWithUnits ? finByBe(apartmentBeId) : { ...zeroFinancials, _delta: 0 }
        const groupCurTotal = round2(Object.values(charges).reduce((x, v) => x + v, 0))
        // Same "don't claim zero owed when there are real charges" fix as unit mode above.
        if (!(apartmentBeId && !sharedWithUnits)) fin.totalDue = groupCurTotal
        return {
          rowKey: groupId,
          beCode: apartmentBeCode ?? groupId, beName, displayName: g.name, order: 0,
          units: g.unitIds.map((uid) => unitById.get(uid)?.code ?? uid),
          cpi, residents: null, consumption: null,
          charges, curentTotal: groupCurTotal, contactMismatch, sharedWithUnits,
          ...fin,
        }
      })
      .filter((r) => r.curentTotal !== 0 || r.cpi != null)
      .sort((a, b) => (a.displayName ?? '').localeCompare(b.displayName ?? '', 'ro', { numeric: true }))

    const rows = mode === 'unit' ? unitRows : mode === 'group' ? groupRows : entityRows

    const totals = {
      cpi: round2(rows.reduce((s, r) => s + (r.cpi ?? 0), 0)),
      residents: rows.reduce((s, r) => s + (r.residents ?? 0), 0),
      consumption: round2(rows.reduce((s, r) => s + (r.consumption ?? 0), 0)),
      soldPrecedent: round2(rows.reduce((s, r) => s + r.soldPrecedent, 0)),
      soldByFund: groups.reduce((acc, g) => {
        acc[g.key] = round2(rows.reduce((s, r) => s + (r.soldByFund?.[g.key] ?? 0), 0))
        return acc
      }, {} as Record<string, number>),
      paymentsByFund: groups.reduce((acc, g) => {
        acc[g.key] = round2(rows.reduce((s, r) => s + ((r as any).paymentsByFund?.[g.key] ?? 0), 0))
        return acc
      }, {} as Record<string, number>),
      curentTotal: round2(rows.reduce((s, r) => s + r.curentTotal, 0)),
      penaltyMonth: round2(rows.reduce((s, r) => s + r.penaltyMonth, 0)),
      penaltyTotal: round2(rows.reduce((s, r) => s + r.penaltyTotal, 0)),
      payments: round2(rows.reduce((s, r) => s + r.payments, 0)),
      adjustments: round2(rows.reduce((s, r) => s + r.adjustments, 0)),
      totalDue: round2(rows.reduce((s, r) => s + r.totalDue, 0)),
      byCategory: categories.reduce((acc, c) => {
        acc[c] = round2(rows.reduce((s, r) => s + (r.charges[c] ?? 0), 0))
        return acc
      }, {} as Record<string, number>),
      penaltyByFund: [...penaltyFundSet].reduce((acc, f) => {
        acc[f] = {
          month: round2(rows.reduce((s, r) => s + ((r as any).penaltyByFund?.[f]?.month ?? 0), 0)),
          total: round2(rows.reduce((s, r) => s + ((r as any).penaltyByFund?.[f]?.total ?? 0), 0)),
        }
        return acc
      }, {} as Record<string, { month: number; total: number }>),
    }

    // penaltyFunds: which funds ever accrued penalties (frontend adds month+total columns after each
    // such fund's own column), ordered to match the group order.
    const groupOrder = new Map(groups.map((g, i) => [g.key, i]))
    const penaltyFunds = [...penaltyFundSet].sort((a, b) => (groupOrder.get(a) ?? 99) - (groupOrder.get(b) ?? 99))

    return { period: { code: p?.code, status: p?.status, dueDate: p?.dueDate, afisareDate: p?.afisareDate }, groupBy: mode, categories, categoryLabels, groups, fundGroups: AVIZIER_FUND_GROUP_META, dimensions: AVIZIER_DIMENSION_META, config: cfg, penaltyFunds, rows, totals }
  }

  /**
   * #22 Avizier "Asociație" view — one row per vendor-service line (not per payer): traces each
   * posted expense charge from the vendor's own invoiced quantity through to how the association
   * categorizes and splits it. Reuses `expenseCatalog()`'s split-leaf reading (derivedShare meter
   * pairs for the water branch-vs-measured-vs-residual triad) but per CHARGE instead of per
   * ExpenseType, and filters each charge's leaves to exactly the ones the allocation engine
   * actually used (`allocationSnapshot.splitNodeIds`) rather than re-deriving "active" from the
   * period's current waterDifferenceMethod — so a mid-period method change doesn't retroactively
   * relabel an already-posted charge.
   */
  async avizierExpenses(communityId: string, periodCode?: string) {
    const period = await this.resolvePeriod(communityId, periodCode)
    if (!period) return { period: null, rows: [], totals: { totalCost: 0 } }
    const p = await this.prisma.period.findUnique({ where: { id: period.id }, select: { code: true, seq: true } })
    const seq = p?.seq ?? 0

    const chargeRows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select cc.id, cc.source_type, cc.amount::float8 as amount, cc.source_key,
              cc.allocation_snapshot->>'expenseType' as expense_type_code,
              cc.allocation_snapshot->'splitNodeIds' as split_node_ids,
              cc.meta->>'description' as description,
              f.code as fund_code,
              vi.id as invoice_id, vi.number as invoice_number, v.name as vendor_name
         from community_charge cc
         left join fund f on f.id = cc.fund_id
         left join vendor_invoice vi on vi.id = cc.source_id
         left join vendor v on v.id = vi.vendor_id
        where cc.community_id = $1 and cc.period_id = $2 and cc.status = 'ACTIVE'`,
      communityId, period.id,
    )
    if (!chargeRows.length) return { period: { code: p?.code ?? null }, rows: [], totals: { totalCost: 0 } }

    // Domeniu = the SAME per-community domains the admin set up in "Configurare Servicii" (not a
    // separate hardcoded taxonomy) — Community.features.associationInfo.serviceConfig.domains,
    // the exact source serviceOrderIndex() above already reads for that config page's own order.
    // Fund-contribution charges have no ExpenseType/domain assignment at all (they're not
    // "services" in that config), so they get a fixed "Fonduri" domain instead.
    const community = await this.prisma.community.findFirst({ where: { OR: [{ id: communityId }, { code: communityId }] }, select: { features: true } })
    const serviceDomains: any[] = (community?.features as any)?.associationInfo?.serviceConfig?.domains ?? []
    const domainByExpenseCode = new Map<string, string>()
    for (const dom of serviceDomains) {
      const codes = Array.isArray(dom?.serviceCodes) ? dom.serviceCodes : []
      for (const code of codes) if (typeof code === 'string') domainByExpenseCode.set(code, String(dom?.name || dom?.key || ''))
    }
    const METHOD_LABEL: Record<string, string> = {
      EQUAL: 'Egal (per unitate)', BY_SQM: 'Cotă-parte indiviză (CPI)', BY_RESIDENTS: 'Număr persoane',
      BY_CONSUMPTION: 'Consum', MIXED: 'Mixt',
    }
    const expenseCodes = [...new Set(chargeRows.map((r) => r.expense_type_code).filter(Boolean))] as string[]
    const expenseTypes = expenseCodes.length
      ? await this.prisma.expenseType.findMany({
          where: { communityId, code: { in: expenseCodes } },
          select: { code: true, name: true, params: true, rule: { select: { method: true } } },
        })
      : []
    const expenseTypeByCode = new Map(expenseTypes.map((e) => [e.code, e]))
    // Same anchor merge avizier() uses for its per-payer "Serviciu" columns (e.g. Aquatim's water
    // invoice splits into APA_RECE + CANALIZARE + PENALITATI_APA, each its own ExpenseType/charge —
    // see serviceMergeMap's own doc comment) — applied here too so "Serviciu Asociație" never shows
    // a sub-service's raw name on its own row. Rows stay one-per-charge (this is still the vendor
    // audit trail: unit cost/quantity/document per line), but the displayed service name now always
    // matches what the per-apartment/per-unit-group views call it, and "Grupează după: Serviciu"
    // subtotals the sub-service rows together under that shared name.
    const serviceMerge = await this.serviceMergeMap(communityId)
    const mergedServiceName = (code: string | null | undefined, fallbackName?: string | null): string =>
      (code ? serviceMerge.get(code)?.label : undefined) ?? fallbackName ?? code ?? '—'

    // Per-charge: the leaves the engine actually used (for vendor-invoice charges only — fund
    // contribution charges have no ExpenseType/splitTemplate at all, see the FUND branch below),
    // whether any of them derive a branch-vs-measured-vs-residual triad (water), and which
    // UnitGroup it pays through.
    type LeafSet = { basisCode: string | null; metered: any | null; residual: any | null }
    const groupCodes = new Set<string>()
    const communityMeterIds = new Set<string>()
    const leafSetByChargeId = new Map<string, LeafSet>()
    for (const row of chargeRows) {
      const et = row.expense_type_code ? expenseTypeByCode.get(row.expense_type_code) : undefined
      const allLeaves: any[] = et && Array.isArray((et.params as any)?.splitTemplate) ? (et.params as any).splitTemplate : []
      const activeIds: string[] = Array.isArray(row.split_node_ids) ? row.split_node_ids.map(String) : []
      const active = activeIds.length ? allLeaves.filter((l) => activeIds.includes(String(l?.id))) : allLeaves
      const withShare = active.filter((l) => l?.derivedShare)
      const residual = withShare.find((l) => /RESIDUAL/i.test(String(l?.derivedShare?.partMeterId ?? ''))) ?? null
      const metered = withShare.find((l) => l !== residual) ?? null
      const basisCode = active.find((l) => l?.allocation?.basis?.type === 'GROUP')?.allocation?.basis?.code ?? null
      if (basisCode) groupCodes.add(String(basisCode))
      for (const l of [metered, residual]) {
        if (l?.derivedShare?.totalMeterId) communityMeterIds.add(String(l.derivedShare.totalMeterId))
        if (l?.derivedShare?.partMeterId) communityMeterIds.add(String(l.derivedShare.partMeterId))
      }
      leafSetByChargeId.set(row.id, { basisCode: basisCode ? String(basisCode) : null, metered, residual })
    }

    // A charge with both a "metered" and "residual" leaf (the water branch-vs-measured-vs-
    // residual triad) gets split into TWO output rows below ("Apă rece" + "Apă - diferență") —
    // each leaf's own real cost share, not a pro-rata guess, lives on every one of its
    // community_charge_line rows as meta.allocation.base (the leaf's total before per-unit
    // distribution); read it directly.
    const splitChargeIds = [...leafSetByChargeId.entries()].filter(([, l]) => l.metered && l.residual).map(([id]) => id)
    const leafCostRows: any[] = splitChargeIds.length
      ? await (this.prisma as any).$queryRawUnsafe(
          `select distinct charge_id, meta->>'splitNodeId' as split_node_id, (meta->'allocation'->>'base')::float8 as base
             from community_charge_line
            where charge_id = any($1::text[])`,
          splitChargeIds,
        )
      : []
    const leafCost = (chargeId: string, splitNodeId?: string | null): number | null => {
      const r = leafCostRows.find((x) => x.charge_id === chargeId && x.split_node_id === splitNodeId)
      return r ? Number(r.base) : null
    }

    // Fund-contribution charges (source_type='FUND', e.g. the REABILITARE/RULMENT monthly offset)
    // have no ExpenseType at all — they're driven straight from Fund.allocation (method/split/
    // weights), community-wide, per `explainCell`'s own convention (`cc.source_type = 'FUND'` →
    // `f.code` as the category). "Beneficiari" defaults to ALL_BILLABLE (every fund-contribution
    // charge in practice applies community-wide).
    const fundCodes = [...new Set(chargeRows.filter((r) => r.source_type === 'FUND' && r.fund_code).map((r) => r.fund_code))] as string[]
    const funds = fundCodes.length
      ? await this.prisma.fund.findMany({ where: { communityId, code: { in: fundCodes } }, select: { code: true, name: true, allocation: true } })
      : []
    const fundByCode = new Map(funds.map((f) => [f.code, f]))
    if (fundCodes.length) groupCodes.add('ALL_BILLABLE')

    // Batch-fetch: UnitGroup names + their current member units (for Beneficiari + non-water
    // "Cantitate măsurată" counts), community meter readings (for the water triad).
    const [groups, groupMembers, meters] = await Promise.all([
      groupCodes.size ? this.prisma.unitGroup.findMany({ where: { communityId, code: { in: [...groupCodes] } }, select: { id: true, code: true, name: true } }) : [],
      groupCodes.size ? this.prisma.unitGroupMember.findMany({
          where: { group: { communityId, code: { in: [...groupCodes] } }, startSeq: { lte: seq }, OR: [{ endSeq: null }, { endSeq: { gte: seq } }] },
          select: { unitId: true, group: { select: { code: true } } },
        }) : [],
      communityMeterIds.size ? this.prisma.meter.findMany({ where: { meterId: { in: [...communityMeterIds] } }, select: { meterId: true, scopeType: true, typeCode: true } }) : [],
    ])
    const groupNameByCode = new Map(groups.map((g) => [g.code, g.name]))
    const unitIdsByGroupCode = new Map<string, string[]>()
    for (const m of groupMembers) {
      const arr = unitIdsByGroupCode.get(m.group.code) ?? []
      arr.push(m.unitId)
      unitIdsByGroupCode.set(m.group.code, arr)
    }
    const communityMeters = meters.filter((m) => m.scopeType === 'COMMUNITY')
    const communityReadings = communityMeters.length
      ? await this.prisma.periodMeasure.findMany({
          where: { communityId, periodId: period.id, scopeType: 'COMMUNITY', typeCode: { in: communityMeters.map((m) => m.typeCode) } },
          select: { typeCode: true, value: true },
        })
      : []
    const meterValue = (meterId?: string | null): number | null => {
      const m = meterId ? communityMeters.find((cm) => cm.meterId === meterId) : undefined
      const v = m ? communityReadings.find((r) => r.typeCode === m.typeCode)?.value : undefined
      return v == null ? null : Number(v)
    }

    // Non-water "Cantitate măsurată" for vendor-invoice charges: sum of SQM/RESIDENTS across the
    // payer group's current units, dispatched off the ExpenseType's own AllocationRule.method
    // (not a per-leaf field — e.g. a CPI-split leaf carries `ruleCode: 'BY_CPI'`, not a
    // `weightSource`, so the rule's method is the reliable signal).
    const unitMeasureRows = await this.prisma.periodMeasure.findMany({
      where: { communityId, periodId: period.id, scopeType: 'UNIT', typeCode: { in: ['SQM', 'RESIDENTS'] } },
      select: { scopeId: true, typeCode: true, value: true },
    })
    const sumMeasureForGroup = (typeCode: string, groupCode: string): number => {
      const unitIds = new Set(unitIdsByGroupCode.get(groupCode) ?? [])
      return unitMeasureRows
        .filter((r) => r.typeCode === typeCode && unitIds.has(r.scopeId))
        .reduce((s, r) => s + Number(r.value), 0)
    }

    const unitCostOf = (totalCost: number, qty: number | null, unit: string | null) => ({
      unitCost: qty ? round2(totalCost / qty) : null,
      unitCostUnit: unit,
    })

    const rows = chargeRows.flatMap((row) => {
      const isFund = row.source_type === 'FUND'
      const et = !isFund && row.expense_type_code ? expenseTypeByCode.get(row.expense_type_code) : undefined
      const fund = isFund && row.fund_code ? fundByCode.get(row.fund_code) : undefined
      const leafSet = !isFund ? leafSetByChargeId.get(row.id) : undefined
      const domain = isFund ? 'Fonduri' : (row.expense_type_code ? (domainByExpenseCode.get(row.expense_type_code) ?? '—') : '—')
      const vendorName = isFund ? 'Asociația' : (row.vendor_name ?? '—')
      const document = row.invoice_number ?? '—'
      const fundCode: string | null = row.fund_code ?? null

      // Water's branch-vs-measured-vs-residual triad splits into TWO rows — "Apă rece" (the
      // metered leaf) and "Apă - diferență" (the residual leaf) — each with its own real cost
      // share (community_charge_line.meta.allocation.base, read above), not a pro-rata guess, so
      // the two rows' totalCost always adds back up to the charge's own posted amount. Both stay
      // attributed to the same vendor/document (Aquatim) — the residual is still part of that
      // same invoice, just a different line of it — using each leaf's own descriptive `name`
      // (from def.json's expenseSplits) for "Serviciu Furnizor" instead of the charge-level
      // combined description, since the two leaves are genuinely different line items.
      if (et && leafSet?.metered && leafSet?.residual) {
        const beneficiaries = leafSet.basisCode ? (groupNameByCode.get(leafSet.basisCode) ?? leafSet.basisCode) : '—'
        const splitMethod = et.rule?.method ? (METHOD_LABEL[et.rule.method] ?? et.rule.method) : '—'
        const invoicedQty = meterValue(leafSet.metered.derivedShare.totalMeterId)
        const measuredQty = meterValue(leafSet.metered.derivedShare.partMeterId)
        const residualQty = meterValue(leafSet.residual.derivedShare.partMeterId)
        const meteredCost = round2(leafCost(row.id, leafSet.metered.id) ?? Number(row.amount))
        const residualCost = round2(leafCost(row.id, leafSet.residual.id) ?? 0)

        const meteredRow = {
          domain, associationService: mergedServiceName(row.expense_type_code, et.name),
          measuredQty, measuredQtyUnit: measuredQty != null ? 'm3' : null, measuredQtyBasis: 'Măsurat',
          beneficiaries, splitMethod,
          vendorName, vendorService: leafSet.metered.name ?? '—', document,
          invoicedQty, invoicedQtyUnit: invoicedQty != null ? 'm3' : null,
          qtyDifference: null as number | null,
          // Priced against its OWN quantity (not the total invoiced m³) — both the metered and
          // residual rows come out to the same real per-m³ rate this way, since the underlying
          // invoice charges one uniform rate across the whole branch reading.
          ...unitCostOf(meteredCost, measuredQty, 'm3'),
          totalCost: meteredCost, fundCode,
        }
        const residualRow = {
          domain, associationService: 'Apă - diferență',
          measuredQty: residualQty, measuredQtyUnit: residualQty != null ? 'm3' : null, measuredQtyBasis: 'Calculat',
          beneficiaries, splitMethod,
          vendorName, vendorService: leafSet.residual.name ?? '—', document,
          invoicedQty: null as number | null, invoicedQtyUnit: null as string | null,
          qtyDifference: null as number | null,
          ...unitCostOf(residualCost, residualQty, 'm3'),
          totalCost: residualCost, fundCode,
        }
        return [meteredRow, residualRow]
      }

      let measuredQty: number | null = null, measuredQtyUnit: string | null = null, measuredQtyBasis: string | null = null
      let invoicedQty: number | null = null, invoicedQtyUnit: string | null = null
      let qtyDifference: number | null = null
      let beneficiaries = '—', splitMethod = '—'
      const vendorService = row.vendor_name ? (row.description ?? '—') : '—'

      if (isFund && fund) {
        const alloc: any = fund.allocation ?? {}
        beneficiaries = groupNameByCode.get('ALL_BILLABLE') ?? 'Toate unitățile facturabile'
        if (alloc.method === 'EQUAL') {
          splitMethod = METHOD_LABEL.EQUAL
          measuredQty = (unitIdsByGroupCode.get('ALL_BILLABLE') ?? []).length
          measuredQtyUnit = 'Unitate'; measuredQtyBasis = 'Calculat'
        } else if (alloc.split === 'CPI' || alloc.method === 'EXPLICIT') {
          splitMethod = METHOD_LABEL.BY_SQM
          const weights = alloc.weights && typeof alloc.weights === 'object' ? Object.values(alloc.weights) as number[] : []
          measuredQty = weights.length ? round2(weights.reduce((s, v) => s + Number(v), 0)) : null
          measuredQtyUnit = measuredQty != null ? 'CPI' : null; measuredQtyBasis = measuredQty != null ? 'Calculat' : null
        }
      } else if (et && leafSet) {
        beneficiaries = leafSet.basisCode ? (groupNameByCode.get(leafSet.basisCode) ?? leafSet.basisCode) : '—'
        splitMethod = et.rule?.method ? (METHOD_LABEL[et.rule.method] ?? et.rule.method) : '—'
        if (leafSet.metered || leafSet.residual) {
          const totalMeterId = leafSet.metered?.derivedShare?.totalMeterId ?? leafSet.residual?.derivedShare?.totalMeterId
          invoicedQty = meterValue(totalMeterId)
          invoicedQtyUnit = invoicedQty != null ? 'm3' : null
          if (leafSet.metered) { measuredQty = meterValue(leafSet.metered.derivedShare.partMeterId); measuredQtyUnit = measuredQty != null ? 'm3' : null; measuredQtyBasis = 'Măsurat' }
          if (leafSet.residual) qtyDifference = meterValue(leafSet.residual.derivedShare.partMeterId)
        } else if (et.rule?.method === 'BY_SQM' && leafSet.basisCode) {
          measuredQty = round2(sumMeasureForGroup('SQM', leafSet.basisCode)); measuredQtyUnit = 'CPI'; measuredQtyBasis = 'Calculat'
        } else if (et.rule?.method === 'BY_RESIDENTS' && leafSet.basisCode) {
          measuredQty = round2(sumMeasureForGroup('RESIDENTS', leafSet.basisCode)); measuredQtyUnit = 'Persoana'; measuredQtyBasis = 'Estimat'
        } else if (et.rule?.method === 'EQUAL' && leafSet.basisCode) {
          measuredQty = (unitIdsByGroupCode.get(leafSet.basisCode) ?? []).length; measuredQtyUnit = 'Unitate'; measuredQtyBasis = 'Calculat'
        }
      }

      const totalCost = round2(Number(row.amount))
      // Prefer the vendor's own invoiced quantity (water) when there is one; every other method
      // still has a real quantity basis (CPI %, persons, unit count) to price against — no reason
      // to leave it blank just because there's no physical meter behind it.
      const unitCostQty = invoicedQty ?? measuredQty
      const unitCostUnit = invoicedQty != null ? invoicedQtyUnit : measuredQtyUnit

      return [{
        domain,
        associationService: isFund ? (fund?.name ?? row.fund_code ?? '—') : mergedServiceName(row.expense_type_code, et?.name),
        measuredQty, measuredQtyUnit, measuredQtyBasis,
        beneficiaries,
        splitMethod,
        vendorName, vendorService, document,
        invoicedQty, invoicedQtyUnit,
        qtyDifference,
        ...unitCostOf(totalCost, unitCostQty, unitCostUnit),
        totalCost,
        fundCode,
      }]
    })
    rows.sort((a, b) => a.domain.localeCompare(b.domain, 'ro') || a.associationService.localeCompare(b.associationService, 'ro') || a.vendorService.localeCompare(b.vendorService, 'ro'))

    return { period: { code: p?.code ?? null }, rows, totals: { totalCost: round2(rows.reduce((s, r) => s + r.totalCost, 0)) } }
  }

  /**
   * Explain how one avizier cell (billing entity × category) was computed for a period.
   * Reads the allocation detail (`meta.allocation`) that each allocator persisted on the charge
   * line at allocation time — no recomputation. Returns per underlying charge (invoice / fund
   * contribution / penalty) the total, method, and a per-unit formula (basis, share, amount).
   */
  async explainCell(communityId: string, periodCode: string, beCode: string, category: string) {
    const period = await this.resolvePeriod(communityId, periodCode)
    if (!period) return { parts: [], total: 0 }
    const be = await this.prisma.billingEntity.findFirst({ where: { communityId, code: beCode }, select: { id: true, name: true } })
    if (!be) return { parts: [], total: 0 }

    // this BE's charge lines for the period, with their charge category + persisted allocation meta
    const rows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select u.code as unit, ccl.amount::float8 as amt, ccl.meta as meta,
              cc.id as "chargeId", cc.amount::float8 as "chargeTotal", cc.source_key as skey,
              case when cc.source_key like 'penalty:%' then 'PENALIZARI'
                   when cc.source_type = 'FUND' then f.code
                   else coalesce(cc.allocation_snapshot->>'expenseType', 'ALTELE') end as label
         from community_charge_line ccl
         join community_charge cc on cc.id = ccl.charge_id
         left join fund f on f.id = cc.fund_id
         join unit u on u.id = ccl.unit_id
        where ccl.community_id = $1 and ccl.period_id = $2 and ccl.billing_entity_id = $3`,
      communityId, period.id, be.id,
    )
    const mine = rows.filter((r) => r.label === category && Math.abs(r.amt) > 0.0001)

    const fmt = (n: any) => (n == null ? '?' : Number(n).toLocaleString('ro-RO', { minimumFractionDigits: 2, maximumFractionDigits: 2 }))
    // round measures/percentages to 2 digits and drop trailing zeros (avoids float noise like 99.99999997)
    const num = (n: any) => (n == null ? '?' : String(Math.round(Number(n) * 100) / 100))
    const methodLabel = (m: string) =>
      m === 'BY_CONSUMPTION' ? 'după consum' :
      m === 'BY_RESIDENTS' ? 'după număr de persoane' :
      m === 'EQUAL' || m === 'equal-fallback' ? 'egal pe unitate' :
      (m === 'BY_SQM' || m === 'EXPLICIT') ? 'după cota-parte indiviză' :
      m === 'PENALTY' ? 'penalizare de întârziere' :
      m === 'FIXED' ? 'sumă fixă pe unitate' : (m || '—')

    // group this BE's lines by underlying charge
    const byCharge = new Map<string, any[]>()
    for (const r of mine) {
      const arr = byCharge.get(r.chargeId) ?? []
      arr.push(r)
      byCharge.set(r.chargeId, arr)
    }

    const parts = [...byCharge.values()].map((lines) => {
      const c0 = lines[0]
      const a0 = c0.meta?.allocation || {}
      const method = a0.method || 'UNKNOWN'
      const explLines = lines.map((l) => {
        const a = l.meta?.allocation || {}
        const base = a.base ?? c0.chargeTotal
        let formula: string
        if (a.detail) {
          formula = `${a.detail} = ${fmt(l.amt)}`
        } else if (method === 'PENALTY') {
          formula = `${num(a.ratePerDayPct)}%/zi pe sold restant ${fmt(a.principal)} → acumulat ${fmt(a.base)}; cotă unitate ${num(a.unitMeasure)}/${num(a.totalMeasure)} = ${fmt(l.amt)}`
        } else if (method === 'BY_CONSUMPTION') {
          formula = `${num(a.unitMeasure)} / ${num(a.totalMeasure)} × ${fmt(base)} = ${fmt(l.amt)}`
        } else if (method === 'BY_RESIDENTS') {
          formula = `${num(a.unitMeasure)} pers. / ${num(a.totalMeasure)} × ${fmt(base)} = ${fmt(l.amt)}`
        } else if (method === 'EQUAL' || method === 'equal-fallback') {
          formula = `${fmt(base)} / ${num(a.totalMeasure)} = ${fmt(l.amt)}`
        } else if (method === 'BY_SQM' || method === 'EXPLICIT') {
          formula = `cotă ${num(a.unitMeasure)} / ${num(a.totalMeasure)} × ${fmt(base)} = ${fmt(l.amt)}`
        } else {
          formula = `${fmt(l.amt)}`
        }
        return { unit: l.unit, amount: round2(l.amt), method, formula }
      })
      return {
        source: category === 'PENALIZARI' ? 'penalty' : c0.skey?.startsWith('offset:') ? 'fund' : 'service',
        label: category === 'PENALIZARI' ? `Penalizări (${c0.meta?.sourceFund || ''})` : category,
        chargeTotal: round2(c0.meta?.allocation?.base ?? c0.chargeTotal),
        method,
        methodLabel: methodLabel(method),
        lines: explLines,
      }
    })
    const total = round2(parts.reduce((s, p) => s + p.lines.reduce((x: number, l: any) => x + l.amount, 0), 0))
    return { category, beCode, beName: be.name, periodCode: period.code, parts, total }
  }

  /**
   * Detailed penalty drilldown for one billing entity (or one of its units) for a period, from the
   * same FIFO aging slices the posted avizier penalty is computed from (`PenaltyReconciliationService`,
   * see `PenaltyLedgerService.postFromReconciliation`): per overdue month, the principal still owed,
   * its daily rate, the penalized days in this afișare window, this period's penalty and the
   * cumulative penalty since its first penal day. Returns this month's total and the cumulative total.
   */
  async explainPenalty(communityId: string, periodCode: string, beCode: string, sourceFund?: string, includeAll = false, unitCode?: string) {
    const period = await this.resolvePeriod(communityId, periodCode)
    if (!period) return { buckets: [], monthTotal: 0, grandTotal: 0 }
    const p = await this.prisma.period.findUnique({ where: { id: period.id }, select: { code: true, seq: true } })
    const be = await this.prisma.billingEntity.findFirst({ where: { communityId, code: beCode }, select: { id: true, name: true } })
    if (!be || !p) return { buckets: [], monthTotal: 0, grandTotal: 0 }
    // Scope to one physical unit within the BE when given (a multi-unit BE's buckets must not be
    // blended) — resolved to its id since PenaltyBucket keys on unitId, not the unit's code.
    const unit = unitCode ? await this.prisma.unit.findFirst({ where: { communityId, code: unitCode }, select: { id: true } }) : null
    // A still-unmigrated legacy bucket (unitId=null, pre-dating the per-unit rework) is only safe
    // to fold into a single-unit query — for a genuinely multi-unit BE a null-unit bucket would be
    // ambiguous. Single-unit BEs are the overwhelming majority and are never migrated (per-BE ==
    // per-unit there), so without this a unit-scoped query would silently exclude their history.
    const per = await this.prisma.period.findUnique({ where: { id: period.id }, select: { seq: true, status: true, startDate: true, endDate: true, afisareDate: true, penaltyAsOfDate: true } })
    if (!per) return { buckets: [], monthTotal: 0, grandTotal: 0 }
    const { start: windowStart, end: asOf } = await penaltyAccrualWindow(this.prisma as any, communityId, per)
    const members = await this.prisma.billingEntityMember.findMany({
      where: { billingEntityId: be.id, startSeq: { lte: per.seq }, OR: [{ endSeq: null }, { endSeq: { gte: per.seq } }] },
      select: { unitId: true },
    })
    const unitIds = unit ? [unit.id] : members.map((m) => m.unitId)
    // Penalty-bearing source funds (penaltyPerDayPct configured, rate may be 0 today), optionally one.
    const fundRows = await this.prisma.fund.findMany({ where: { communityId }, select: { id: true, code: true, allocation: true } })
    const sourceFunds = fundRows.filter((f) => (f.allocation as any)?.penaltyPerDayPct != null && (!sourceFund || f.code === sourceFund))
    const codeById = new Map(fundRows.map((f) => [f.id, f.code]))

    // The same FIFO slices the avizier's posted penalty, the risk report and Restanțe are built from
    // (PenaltyReconciliationService) — so this drilldown always explains the billed figure. A
    // multi-unit BE whose per-unit split isn't trusted is explained at BE grain, as it is posted.
    const agings: ReconciledAging[] = []
    for (const f of sourceFunds) {
      const rs: ReconciledAging[] = []
      for (const uid of unitIds) {
        const r = await this.reconciliation.reconcileUnitFund(this.prisma as any, communityId, uid, f.id, period.id)
        if (r) rs.push(r)
      }
      if (!unit && members.length > 1 && rs.some((r) => !r.anchorTrusted)) {
        const r = await this.reconciliation.reconcileBeFund(this.prisma as any, communityId, be.id, f.id, period.id)
        if (r) agings.push(r)
      } else agings.push(...rs)
    }

    const DAY = 24 * 60 * 60 * 1000
    const countDays = (from: Date, to: Date) => (from > to ? 0 : Math.floor((to.getTime() - from.getTime()) / DAY) + 1)
    let monthTotal = 0
    let grandTotal = 0
    const buckets = agings.flatMap((a) => a.slices.map((s) => {
      const isOpening = /:opening$/.test(s.originKey)
      const due = s.dueDate ? new Date(s.dueDate) : null
      const first = new Date(s.firstPenalDay)
      const days = countDays(first > windowStart ? first : windowStart, asOf) // penalized days in THIS window
      const totalDays = due ? countDays(new Date(due.getTime() + DAY), asOf) : Math.max(0, s.ageDays) // age since scadență
      const rawThisPeriod = slicePenaltyInWindow(s, windowStart)
      const penaltyThisPeriod = round2(rawThisPeriod)
      const penaltyToDate = round2(s.penaltyProjected)
      monthTotal += rawThisPeriod // unrounded, as posted — per-slice rounding would drift from the avizier
      grandTotal += penaltyToDate
      const fund = codeById.get(a.fundId) ?? a.fundCode
      return {
        label: isOpening
          ? `Restanță reportată (${fund})`
          : `Cotă ${fund}${due ? ` · scadentă ${due.toLocaleDateString('ro-RO')}` : ''}`,
        originPeriodCode: s.originPeriodCode,
        sourceFund: fund,
        targetFund: 'PENALIZARI',
        dueDate: s.dueDate,
        firstPenalDay: s.firstPenalDay,
        ratePerDayPct: s.ratePerDayPct,
        uncapped: false,
        principalOriginal: round2(s.principal),
        principalRemaining: round2(s.principal),
        penaltyThisPeriod,
        penaltyToDate,
        totalDays,
        penalDaysTotal: Math.max(0, s.ageDays), // penalized days since firstPenalDay — the risk report's "Zile"
        penalDaysCurrent: days, // penalized days inside this afișare window
        capReached: penaltyToDate + 0.005 >= s.principal,
        status: 'OPEN',
        history: [{
          periodCode: p.code, principalRemaining: round2(s.principal), days, daysToDate: totalDays,
          penaltyPosted: penaltyThisPeriod, penaltyAccrued: penaltyToDate, status: per.status, current: true,
        }],
      }
    }))
      // Default: only debts that accrue penalty; includeAll also lists every restanță slice (0% era,
      // still in grace…) so the "Verificare Penalități" ledger's own sum matches the current total.
      .filter((b) => b.penaltyToDate > 0.0001 || b.penaltyThisPeriod > 0.0001 || (includeAll && b.principalRemaining > 0.0001))
      .sort((a, b) => (includeAll ? b.totalDays - a.totalDays : 0))

    // Manual correction (if any) applied to this BE's penalty for the period — shown as a banner so the
    // drilldown reconciles with the (net) avizier figure.
    const penFund = await this.prisma.fund.findFirst({ where: { communityId, code: 'PENALIZARI' }, select: { id: true } })
    const ovrRow = penFund ? await this.prisma.chargeOverride.findFirst({
      where: { communityId, periodId: period.id, billingEntityId: be.id, fundId: penFund.id }, orderBy: { createdAt: 'desc' },
    }) : null
    const override = ovrRow && ovrRow.overrideAmount != null
      ? { computed: round2(Number(ovrRow.computedAmount)), approved: round2(Number(ovrRow.overrideAmount)), comment: ovrRow.comment, actor: ovrRow.actor, at: ovrRow.createdAt }
      : null

    return {
      beCode, beName: be.name, unitCode: unitCode ?? null, periodCode: p.code, sourceFund: sourceFund ?? null,
      monthTotal: round2(monthTotal), grandTotal: round2(grandTotal),
      override,
      buckets,
    }
  }

  /**
   * Explain the "sold precedent" (opening balance) of one billing entity for a period:
   * the carried-forward due (be_statement.due_start) broken down per fund.
   */
  async explainSold(communityId: string, periodCode: string, beCode: string) {
    const period = await this.resolvePeriod(communityId, periodCode)
    if (!period) return { rows: [], total: 0 }
    const be = await this.prisma.billingEntity.findFirst({ where: { communityId, code: beCode }, select: { id: true, name: true } })
    if (!be) return { rows: [], total: 0 }

    const rows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select coalesce(f.code, 'ALTELE') as "fundCode",
              coalesce(f.name, f.code, 'Altele') as "fundName",
              sum(bs.due_start)::float8 as sold, sum(bs.payments)::float8 as payments, sum(bs.charges)::float8 as charges
         from be_statement bs left join fund f on f.id = bs.fund_id
        where bs.community_id = $1 and bs.period_id = $2 and bs.billing_entity_id = $3
        group by f.code, f.name
       having abs(sum(bs.due_start)) > 0.0001 or abs(sum(bs.payments)) > 0.0001 or abs(sum(bs.charges)) > 0.0001
        order by coalesce(f.name, f.code)`,
      communityId, period.id, be.id,
    )
    // amount = net Restanțe (dueStart − payments), same figure the "per Fond-Stare" Restanțe cell
    // shows; dueStart/payments are broken out so the drilldown explains how that net figure was
    // reached, and charges/totalDue show this period's own charge and the true full total owed
    // (net Restanțe + charges) — distinct from "amount", which deliberately excludes this month's
    // own new charge.
    const out = rows.map((r) => ({
      fundCode: r.fundCode, fundName: r.fundName,
      dueStart: round2(Number(r.sold)), payments: round2(Number(r.payments)),
      amount: round2(Number(r.sold) - Number(r.payments)),
      charges: round2(Number(r.charges)),
      totalDue: round2(Number(r.sold) - Number(r.payments) + Number(r.charges)),
    }))
    return {
      beCode, beName: be.name, periodCode: period.code, rows: out,
      dueStartTotal: round2(out.reduce((s, r) => s + r.dueStart, 0)),
      paymentsTotal: round2(out.reduce((s, r) => s + r.payments, 0)),
      chargesTotal: round2(out.reduce((s, r) => s + r.charges, 0)),
      totalDueTotal: round2(out.reduce((s, r) => s + r.totalDue, 0)),
      total: round2(out.reduce((s, r) => s + r.amount, 0)),
    }
  }

  /**
   * Payment log for one billing entity in a period: the individual owner receipts collected against
   * that period's cycle (from the imported cash register — payment.provider LIKE 'cash-register%'
   * — each import batch gets its own suffixed provider, e.g. 'cash-register-2026-06' — scoped by
   * providerMeta.cycleCode = the period code), with date, account, reference, payer and fund split.
   */
  async paymentsLog(communityId: string, periodCode: string, beCode: string) {
    const period = await this.resolvePeriod(communityId, periodCode)
    if (!period) return { rows: [], total: 0 }
    const be = await this.prisma.billingEntity.findFirst({ where: { communityId, code: beCode }, select: { id: true, name: true } })
    if (!be) return { rows: [], total: 0 }
    const rows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select id, ts, amount::float8 as amount, provider_ref as "ref", method, provider_meta as "meta"
         from payment
        where community_id = $1 and billing_entity_id = $3 and provider like 'cash-register%'
          and provider_meta->>'cycleCode' = $4
        order by ts, id`,
      communityId, period.id, be.id, period.code,
    )
    const out = rows.map((r) => ({
      date: r.ts, amount: round2(Number(r.amount)), ref: r.ref, method: r.method,
      account: r.meta?.account ?? null, payer: r.meta?.payer ?? null,
      funds: r.meta?.funds ?? null, cycle: r.meta?.cycle ?? null, memo: r.meta?.memo ?? null,
    }))
    return { beCode, beName: be.name, periodCode: period.code, rows: out, total: round2(out.reduce((s, r) => s + r.amount, 0)) }
  }

  /**
   * Explain a billing entity's adjustments for a period: the non-cash balance corrections
   * (be_ledger_entry kind ADJUSTMENT — e.g. penalty forgiveness "scutire-penalizări") per fund.
   */
  async explainAdjustments(communityId: string, periodCode: string, beCode: string) {
    const period = await this.resolvePeriod(communityId, periodCode)
    if (!period) return { rows: [], total: 0 }
    const be = await this.prisma.billingEntity.findFirst({ where: { communityId, code: beCode }, select: { id: true, name: true } })
    if (!be) return { rows: [], total: 0 }
    const rows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select coalesce(f.code, 'ALTELE') as "fundCode", coalesce(f.name, f.code, 'Altele') as "fundName",
              sum(d.amount)::float8 as amount, max(d.meta->>'reason') as reason
         from be_ledger_entry_detail d left join fund f on f.id = d.fund_id
        where d.community_id = $1 and d.period_id = $2 and d.billing_entity_id = $3 and d.kind = 'ADJUSTMENT'
          and not (d.ref_type in ('CHG_OVR_REV','CHG_OVR_SET') and f.code = 'PENALIZARI')
        group by f.code, f.name
       having abs(sum(d.amount)) > 0.0001
        order by coalesce(f.name, f.code)`,
      communityId, period.id, be.id,
    )
    const out = rows.map((r) => ({ fundCode: r.fundCode, fundName: r.fundName, amount: round2(Number(r.amount)), reason: r.reason }))
    return { beCode, beName: be.name, periodCode: period.code, rows: out, total: round2(out.reduce((s, r) => s + r.amount, 0)) }
  }

  /**
   * Manual charge-override audit history for a (BE, fund) in a period: every amendment with its actor,
   * comment, computed value and target. The newest row is the active override (null target = cleared).
   */
  async chargeOverrideHistory(communityId: string, periodCode: string, beCode: string, fundCode = 'PENALIZARI') {
    const period = await this.resolvePeriod(communityId, periodCode)
    if (!period) return { rows: [], active: null }
    const be = await this.prisma.billingEntity.findFirst({ where: { communityId, code: beCode }, select: { id: true, name: true } })
    const fund = await this.prisma.fund.findFirst({ where: { communityId, code: fundCode }, select: { id: true } })
    if (!be || !fund) return { rows: [], active: null }
    const rows = await this.prisma.chargeOverride.findMany({
      where: { communityId, periodId: period.id, billingEntityId: be.id, fundId: fund.id },
      orderBy: { createdAt: 'desc' },
    })
    const out = rows.map((r) => ({
      at: r.createdAt,
      actor: r.actor,
      comment: r.comment,
      computed: round2(Number(r.computedAmount)),
      override: r.overrideAmount == null ? null : round2(Number(r.overrideAmount)),
    }))
    return { beCode, beName: be.name, fundCode, periodCode: period.code, active: out[0] ?? null, rows: out }
  }

  /**
   * Focused penalty-review list for the close wizard: per billing entity, the computed penalty charge
   * (be_statement.charges for the penalty fund) + any active manual override, newest-net first.
   */
  async penaltyReview(communityId: string, periodCode: string, fundCode = 'PENALIZARI') {
    const period = await this.resolvePeriod(communityId, periodCode)
    if (!period) return { period: null, rows: [], totalComputed: 0, totalNet: 0 }
    const penFund = await this.prisma.fund.findFirst({ where: { communityId, code: fundCode }, select: { id: true } })
    const p = await this.prisma.period.findFirst({ where: { communityId, code: period.code }, select: { status: true } })
    if (!penFund) return { period: { code: period.code, status: p?.status ?? null }, rows: [], totalComputed: 0, totalNet: 0 }
    const [stmts, bes, ovAll] = await Promise.all([
      this.prisma.beStatement.findMany({ where: { communityId, periodId: period.id, fundId: penFund.id }, select: { billingEntityId: true, charges: true } }),
      this.prisma.billingEntity.findMany({ where: { communityId }, select: { id: true, code: true, name: true, displayName: true } }),
      this.prisma.chargeOverride.findMany({ where: { communityId, periodId: period.id, fundId: penFund.id }, orderBy: { createdAt: 'desc' } }),
    ])
    const beById = new Map(bes.map((b) => [b.id, b]))
    const activeOv = new Map<string, any>()
    for (const o of ovAll) if (!activeOv.has(o.billingEntityId)) activeOv.set(o.billingEntityId, o)
    const rows = stmts
      .map((s) => {
        const computed = round2(Number(s.charges))
        const ov = activeOv.get(s.billingEntityId)
        const override = ov && ov.overrideAmount != null ? round2(Number(ov.overrideAmount)) : null
        const be = beById.get(s.billingEntityId)
        return { beCode: be?.code, beName: be?.name, displayName: (be as any)?.displayName ?? null, computed, override, net: override != null ? override : computed }
      })
      .filter((r) => r.computed > 0.005 || r.override != null)
      .sort((a, b) => b.net - a.net)
    return {
      period: { code: period.code, status: p?.status ?? null },
      fundCode,
      rows,
      totalComputed: round2(rows.reduce((s, r) => s + r.computed, 0)),
      totalNet: round2(rows.reduce((s, r) => s + r.net, 0)),
    }
  }

  /** Collection rate for a period: charged (be_statement.charges) vs collected (payments). */
  /**
   * `charged` is this period's own be_statement total (correct as a period-scoped figure).
   * `collected`, however, is deliberately NOT be_statement.payments for this same period: residents
   * pay a period's invoice only after it's actually posted (Period.afisareDate) — payments booked
   * into period X's own be_statement are typically settling the PRIOR cycle's invoice (this is why
   * the avizier itself labels period X's payments column "Încasări (X-1)", a cosmetic relabeling of
   * the same underlying number — see AvizierPanel.tsx). So "this period's real collection" is every
   * POSTED payment dated inside this period's own afisare↔scadență window.
   * That window is NOT always chronological — afisareDate (when the invoice was actually posted) can
   * fall AFTER dueDate (the nominal due date printed on it) when the association posts late but keeps
   * the nominal due date fixed (e.g. Kralik's May 2026: due 2026-06-15, afisare 2026-07-13 — see
   * seed-kralik-april-may.ts). So the window is the symmetric range between the two dates, not a
   * fixed afisare-then-due order — min(afisare, due) < ts <= max(afisare, due). Without an upper
   * bound at all (the bug this replaced), "collected" grew unboundedly and pulled in later periods'
   * own payments (e.g. June's) into an earlier period's (May's) collection figure.
   */
  async collection(communityId: string, periodCode?: string) {
    const period = await this.resolvePeriod(communityId, periodCode)
    if (!period) return { periodCode: null, charged: 0, chargedCount: 0, collected: 0, collectedCount: 0, ratePct: null }
    // be_statement has one row per (billing entity, fund) — @@unique([communityId, periodId,
    // billingEntityId, fundId]) — so counting rows overcounts units by however many funds each
    // one spans. Aggregate to one row per billing entity first, then count those with a real charge.
    const chargedRows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select coalesce(sum(charges),0)::float8 as charged,
              (select count(*) from (
                select billing_entity_id from be_statement
                where community_id = $1 and period_id = $2
                group by billing_entity_id
                having sum(charges) > 0
              ) x)::int as "chargedCount"
         from be_statement where community_id = $1 and period_id = $2`,
      communityId, period.id,
    )
    const charged = round2(Number(chargedRows?.[0]?.charged ?? 0))
    const chargedCount = Number(chargedRows?.[0]?.chargedCount ?? 0)

    // Per-fund breakdown for the Dashboard's "Curente" card expander.
    const chargedByFundRows: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select f.code as "fundCode", f.name as "fundName", coalesce(sum(bs.charges),0)::float8 as amount
         from be_statement bs join fund f on f.id = bs.fund_id
        where bs.community_id = $1 and bs.period_id = $2
        group by f.code, f.name
       having coalesce(sum(bs.charges),0) <> 0
        order by f.code`,
      communityId, period.id,
    )
    const chargedByFund = chargedByFundRows.map((r) => ({ ...r, amount: round2(Number(r.amount)) }))

    const periodRow: any[] = await (this.prisma as any).$queryRawUnsafe(
      `select afisare_date as "afisareDate", due_date as "dueDate" from period where id = $1`,
      period.id,
    )
    const afisareDate: Date | null = periodRow?.[0]?.afisareDate ?? null
    const dueDate: Date | null = periodRow?.[0]?.dueDate ?? null
    let collected = 0
    let collectedCount = 0
    if (afisareDate) {
      // Symmetric window: afisareDate and dueDate aren't always in chronological order (see the
      // class comment above), so bound by min/max of the two rather than assuming afisare <= due.
      // No dueDate at all → fall back to the old unbounded-above behavior (lower bound only).
      const windowLo = dueDate && dueDate < afisareDate ? dueDate : afisareDate
      const windowHi = dueDate && dueDate > afisareDate ? dueDate : (dueDate ? afisareDate : null)
      const collectedRows: any[] = await (this.prisma as any).$queryRawUnsafe(
        `select coalesce(sum(amount),0)::float8 as collected, count(distinct billing_entity_id)::int as "collectedCount"
           from payment where community_id = $1 and status = 'POSTED' and ts > $2 and ($3::timestamp is null or ts <= $3)`,
        communityId, windowLo, windowHi,
      )
      collected = round2(Number(collectedRows?.[0]?.collected ?? 0))
      collectedCount = Number(collectedRows?.[0]?.collectedCount ?? 0)
    }
    return {
      periodCode: period.code,
      charged,
      chargedCount,
      chargedByFund,
      collected,
      collectedCount,
      ratePct: charged > 0 ? round2((collected / charged) * 100) : null,
    }
  }
}

function round2(n: number) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100
}
