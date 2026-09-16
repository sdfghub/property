import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common'
import { PrismaService } from '../user/prisma.service'
import { FundStatementService } from './fund-statement.service'

type RoleAssignment = { role: string; scopeType: string; scopeId?: string | null }
type FundDef = {
  code: string
  name: string
  description?: string
  status?: string
  currency?: string
  totalTarget?: number
  startPeriodCode?: string
  targets?: Array<{ offset: number; amount: number }>
  targetPlan?: { periodCount: number; perPeriodAmount: number }
  allocation?: any
}

@Injectable()
export class FundService {
  constructor(private readonly prisma: PrismaService, private readonly statements: FundStatementService) {}

  private ensureCommunityAdmin(roles: RoleAssignment[], community: { id: string; code: string }, rawId: string) {
    const ok = roles.some(
      (r) =>
        r.role === 'COMMUNITY_ADMIN' &&
        r.scopeType === 'COMMUNITY' &&
        !!r.scopeId &&
        (r.scopeId === community.id || r.scopeId === community.code || r.scopeId === rawId),
    )
    if (!ok) throw new ForbiddenException('Community admin required')
  }

  private async resolveCommunity(idOrCode: string) {
    return this.prisma.community.findFirst({
      where: { OR: [{ id: idOrCode }, { code: idOrCode }] },
      select: { id: true, code: true },
    })
  }

  private parseTargets(raw: any, code: string) {
    if (!Array.isArray(raw)) {
      throw new BadRequestException(`Fund ${code}: targets must be an array`)
    }
    return raw.map((t: any, idx: number) => {
      const offset = Number(t?.offset)
      const amount = Number(t?.amount)
      if (!Number.isFinite(offset) || offset < 0 || !Number.isInteger(offset)) {
        throw new BadRequestException(`Fund ${code}: target[${idx}].offset must be a non-negative integer`)
      }
      if (!Number.isFinite(amount) || amount < 0) {
        throw new BadRequestException(`Fund ${code}: target[${idx}].amount must be a non-negative number`)
      }
      return { offset, amount }
    })
  }

  private parseTargetPlan(raw: any, code: string) {
    if (!raw) return null
    const periodCount = Number(raw?.periodCount)
    const perPeriodAmount = Number(raw?.perPeriodAmount)
    if (!Number.isFinite(periodCount) || periodCount <= 0 || !Number.isInteger(periodCount)) {
      throw new BadRequestException(`Fund ${code}: targetPlan.periodCount must be a positive integer`)
    }
    if (!Number.isFinite(perPeriodAmount) || perPeriodAmount <= 0) {
      throw new BadRequestException(`Fund ${code}: targetPlan.perPeriodAmount must be a positive number`)
    }
    return { periodCount, perPeriodAmount }
  }

  private validateTotalTarget(code: string, totalTarget: number | null | undefined, targets?: Array<{ offset: number; amount: number }>) {
    if (totalTarget == null || !targets?.length) return
    const sum = targets.reduce((s, t) => s + Number(t.amount ?? 0), 0)
    const delta = Math.abs(sum - Number(totalTarget))
    if (delta > 0.01) {
      throw new BadRequestException(
        `Fund ${code}: sum of targets (${sum}) differs from totalTarget (${totalTarget})`,
      )
    }
  }

  /**
   * Per-fund headline numbers for lists (dashboard, mobile). `balance` = accrual surplus
   * (Σ REVENUE − Σ EXPENSE on the fund ledger's ACCRUAL lane: billed into the fund minus spent from
   * it); `cash` = the fund's signed cash book (cash_tx), null when the community has no cash book yet.
   * The former implementation summed be_ledger CHARGE + PAYMENT − FUND_SPEND, which double-counted.
   */
  async listBalances(communityId: string) {
    const funds = await this.prisma.fund.findMany({
      where: { communityId },
      select: { id: true, code: true, name: true, currency: true },
      orderBy: { code: 'asc' },
    })
    if (!funds.length) return []
    const [acc, cash] = await Promise.all([
      this.prisma.$queryRawUnsafe<Array<{ fund_id: string; kind: string; total: number }>>(
        `select fund_id, kind, coalesce(sum(amount), 0)::float8 as total from fund_ledger_entry
          where community_id = $1 and lane = 'ACCRUAL' group by 1, 2`, communityId),
      this.prisma.$queryRawUnsafe<Array<{ fund_id: string; total: number }>>(
        `select t.fund_id, coalesce(sum(case when direction = 'IN' then amount else -amount end), 0)::float8 as total
           from cash_tx t join fund f on f.id = t.fund_id
          where t.community_id = $1 and t.status = 'POSTED' and t.currency = f.currency group by 1`, communityId),
    ])
    const hasBook = cash.length > 0
    const cashBy = new Map(cash.map((c) => [c.fund_id, Number(c.total)]))
    const accBy = new Map<string, { accrued: number; spent: number }>()
    for (const a of acc) {
      const cur = accBy.get(a.fund_id) ?? { accrued: 0, spent: 0 }
      if (a.kind === 'REVENUE') cur.accrued += Number(a.total)
      else if (a.kind === 'EXPENSE') cur.spent += Number(a.total)
      accBy.set(a.fund_id, cur)
    }
    const r2 = (n: number) => Math.round(n * 100) / 100
    return funds.map((p) => {
      const a = accBy.get(p.id) ?? { accrued: 0, spent: 0 }
      return { id: p.id, code: p.code, name: p.name, currency: p.currency, accrued: r2(a.accrued), spent: r2(a.spent), balance: r2(a.accrued - a.spent), cash: hasBook ? r2(cashBy.get(p.id) ?? 0) : null }
    })
  }

  async listInvoices(communityId: string, fundId: string) {
    const fund = await this.prisma.fund.findFirst({ where: { id: fundId, communityId }, select: { id: true } })
    if (!fund) throw new NotFoundException('Fund not found')
    const links: any[] = await (this.prisma as any).fundInvoice.findMany({
      where: { fundId },
      select: {
        fundId: true,
        invoiceId: true,
        amount: true,
        portionKey: true,
        notes: true,
        invoice: { select: { id: true, number: true, gross: true, currency: true, vendorId: true } },
      },
    })
    return links
  }

  /**
   * @deprecated Digest kept for the mobile FundDetailScreen / me-reports; the admin UI uses
   * FundStatementService.statement(). Shape unchanged, numbers now from the fund ledger's ACCRUAL lane
   * (inflow = revenue, outflow = expenses) and the cash book (`recent`, `cashPosition`).
   */
  async ledgerEntries(communityId: string, fundId: string) {
    const st = await this.statements.statement(communityId, fundId)
    const inflow = st.periods.reduce((s, p) => s + p.pl.revenue, 0)
    const outflow = st.periods.reduce((s, p) => s + p.pl.expenses, 0)
    const ledgerPeriods = st.periods.filter((p) => p.hasLedger)
    const recentRows = await this.prisma.cashTx.findMany({
      where: { communityId, fundId, status: 'POSTED' },
      orderBy: { ts: 'desc' },
      take: 10,
      select: { id: true, kind: true, direction: true, refType: true, refId: true, amount: true, currency: true, ts: true, memo: true },
    })
    return {
      fund: { id: st.fund.id, code: st.fund.code, name: st.fund.name },
      summary: {
        inflow: Math.round(inflow * 100) / 100,
        outflow: Math.round(outflow * 100) / 100,
        net: st.totals.plToDate,
        cashPosition: st.totals.cashPosition,
        lineCount: ledgerPeriods.length,
        firstAt: ledgerPeriods[0]?.period.startDate ?? null,
        lastAt: ledgerPeriods[ledgerPeriods.length - 1]?.period.endDate ?? null,
        currency: st.fund.currency,
      },
      byKind: [
        { kind: 'REVENUE', total: Math.round(inflow * 100) / 100, count: ledgerPeriods.length },
        { kind: 'EXPENSE', total: Math.round(outflow * 100) / 100, count: st.periods.filter((p) => p.pl.expenses !== 0).length },
      ],
      byRefType: [] as Array<{ refType: string; total: number; count: number }>,
      recent: recentRows.map((r) => ({ id: r.id, kind: r.kind, direction: r.direction, refType: r.refType, refId: r.refId, amount: r.amount, currency: r.currency, createdAt: r.ts, meta: r.memo ? { memo: r.memo } : null })),
    }
  }

  async importFunds(communityId: string, roles: RoleAssignment[], body: FundDef[]) {
    const community = await this.resolveCommunity(communityId)
    if (!community) throw new NotFoundException('Community not found')
    this.ensureCommunityAdmin(roles, community, communityId)
    if (!Array.isArray(body)) throw new BadRequestException('Funds payload must be an array')

    const imported: string[] = []
    const normalized: FundDef[] = []
    const seenCodes = new Set<string>()

    for (const proj of body) {
      const code = typeof proj?.code === 'string' ? proj.code.trim() : ''
      const name = typeof proj?.name === 'string' ? proj.name.trim() : ''
      if (!code || !name) throw new BadRequestException('Fund code and name are required')
      if (seenCodes.has(code)) throw new BadRequestException(`Duplicate fund code in payload: ${code}`)
      seenCodes.add(code)

      let targets: Array<{ offset: number; amount: number }> | undefined
      if (proj.targets != null) {
        targets = this.parseTargets(proj.targets, code)
      } else if (proj.targetPlan) {
        const plan = this.parseTargetPlan(proj.targetPlan, code)
        if (plan) {
          targets = Array.from({ length: plan.periodCount }, (_, idx) => ({ offset: idx, amount: plan.perPeriodAmount }))
        }
      }

      const totalTarget = proj.totalTarget != null ? Number(proj.totalTarget) : null
      if (totalTarget != null && !Number.isFinite(totalTarget)) {
        throw new BadRequestException(`Fund ${code}: totalTarget must be a number`)
      }
      this.validateTotalTarget(code, totalTarget, targets)

      normalized.push({
        code,
        name,
        description: proj.description,
        status: proj.status,
        currency: proj.currency,
        totalTarget: totalTarget ?? undefined,
        startPeriodCode: proj.startPeriodCode,
        targetPlan: proj.targetPlan,
        targets,
        allocation: proj.allocation,
      })
    }

    await this.prisma.$transaction(async (tx) => {
      for (const proj of normalized) {
        await tx.fund.upsert({
          where: { communityId_code: { communityId: community.id, code: proj.code } },
          update: {
            name: proj.name,
            description: proj.description ?? null,
            status: proj.status ?? 'PLANNED',
            currency: proj.currency ?? 'RON',
            totalTarget: proj.totalTarget ?? null,
            startPeriodCode: proj.startPeriodCode ?? null,
            targetPlan: proj.targetPlan ?? undefined,
            targets: proj.targets ?? undefined,
            allocation: proj.allocation ?? null,
          },
          create: {
            communityId: community.id,
            code: proj.code,
            name: proj.name,
            description: proj.description ?? null,
            status: proj.status ?? 'PLANNED',
            currency: proj.currency ?? 'RON',
            totalTarget: proj.totalTarget ?? null,
            startPeriodCode: proj.startPeriodCode ?? null,
            targetPlan: proj.targetPlan ?? undefined,
            targets: proj.targets ?? undefined,
            allocation: proj.allocation ?? null,
          },
        })
        imported.push(proj.code)
      }
    })

    return { count: imported.length, codes: imported }
  }

  async createFund(communityId: string, roles: RoleAssignment[], body: FundDef) {
    const community = await this.resolveCommunity(communityId)
    if (!community) throw new NotFoundException('Community not found')
    this.ensureCommunityAdmin(roles, community, communityId)

    const code = typeof body?.code === 'string' ? body.code.trim() : ''
    const name = typeof body?.name === 'string' ? body.name.trim() : ''
    if (!code || !name) throw new BadRequestException('Fund code and name are required')

    const existing = await this.prisma.fund.findUnique({
      where: { communityId_code: { communityId: community.id, code } },
    })
    if (existing) return { ok: true, created: false, fund: existing }

    const totalTarget = body?.totalTarget != null ? Number(body.totalTarget) : null
    if (totalTarget != null && (!Number.isFinite(totalTarget) || totalTarget < 0)) {
      throw new BadRequestException(`Fund ${code}: totalTarget must be a non-negative number`)
    }
    const targets = body?.targets ? this.parseTargets(body.targets, code) : null
    const targetPlan = body?.targetPlan ? this.parseTargetPlan(body.targetPlan, code) : null
    this.validateTotalTarget(code, totalTarget ?? null, targets ?? undefined)

    const fund = await this.prisma.fund.create({
      data: {
        communityId: community.id,
        code,
        name,
        description: body?.description ?? null,
        status: body?.status ?? 'PLANNED',
        currency: body?.currency ?? 'RON',
        totalTarget: totalTarget ?? null,
        startPeriodCode: body?.startPeriodCode ?? null,
        ...(targetPlan !== null ? { targetPlan } : {}),
        ...(targets !== null ? { targets } : {}),
        allocation: (body as any)?.allocation ?? null,
      },
    })
    return { ok: true, created: true, fund }
  }

  async updateFund(communityId: string, fundIdOrCode: string, roles: RoleAssignment[], body: Partial<FundDef>) {
    const community = await this.resolveCommunity(communityId)
    if (!community) throw new NotFoundException('Community not found')
    this.ensureCommunityAdmin(roles, community, communityId)

    const fund = await this.prisma.fund.findFirst({
      where: {
        communityId: community.id,
        OR: [{ id: fundIdOrCode }, { code: fundIdOrCode }],
      },
    })
    if (!fund) throw new NotFoundException('Fund not found')

    const totalTarget = body?.totalTarget != null ? Number(body.totalTarget) : null
    if (totalTarget != null && (!Number.isFinite(totalTarget) || totalTarget < 0)) {
      throw new BadRequestException(`Fund ${fund.code}: totalTarget must be a non-negative number`)
    }
    const targets = body?.targets ? this.parseTargets(body.targets, fund.code) : undefined
    const targetPlan = body?.targetPlan ? this.parseTargetPlan(body.targetPlan, fund.code) : undefined
    this.validateTotalTarget(fund.code, totalTarget ?? null, targets ?? (fund.targets as any))

    const updateData: any = {
      name: body?.name ?? fund.name,
      description: body?.description ?? fund.description,
      status: body?.status ?? fund.status,
      currency: body?.currency ?? fund.currency,
      totalTarget: totalTarget ?? fund.totalTarget,
      startPeriodCode: body?.startPeriodCode ?? fund.startPeriodCode,
      allocation: (body as any)?.allocation ?? (fund as any).allocation ?? null,
    }
    if (targets !== undefined) updateData.targets = targets
    if (targetPlan !== undefined) updateData.targetPlan = targetPlan

    const updated = await this.prisma.fund.update({
      where: { id: fund.id },
      data: updateData,
    })
    return { ok: true, fund: updated }
  }
}
