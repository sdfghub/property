import { Feature } from '../../common/decorators/feature.decorator'
import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common'
import { Scopes } from '../../common/decorators/scopes.decorator'
import { FundStatementService } from './fund-statement.service'
import { FundService } from './fund.service'
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard'
import { ScopesGuard } from '../../common/guards/scopes.guard'

@Controller('communities/:communityId/funds')
@Feature('funds')
export class FundController {
  constructor(private readonly svc: FundService, private readonly statements: FundStatementService) {}

  @Get()
  @UseGuards(JwtAuthGuard)
  listBalances(@Param('communityId') communityId: string) {
    return this.svc.listBalances(communityId)
  }

  @Get(':fundId/invoices')
  @UseGuards(JwtAuthGuard)
  listInvoices(@Param('communityId') communityId: string, @Param('fundId') fundId: string) {
    return this.svc.listInvoices(communityId, fundId)
  }

  @Get(':fundId/ledger')
  @UseGuards(JwtAuthGuard)
  ledger(@Param('communityId') communityId: string, @Param('fundId') fundId: string) {
    return this.svc.ledgerEntries(communityId, fundId)
  }

  /** Per-period P&L (fund ledger ACCRUAL lane) and cashflow (cash_tx) — the Fonduri tab's ledger view. */
  @Get(':fundId/statement')
  @UseGuards(JwtAuthGuard, ScopesGuard)
  @Scopes({ role: ['COMMUNITY_ADMIN', 'CENSOR', 'EXECUTIVE_COMITEE_MEMBER'], scopeType: 'COMMUNITY', scopeParam: 'communityId' })
  statement(@Param('communityId') communityId: string, @Param('fundId') fundId: string) {
    return this.statements.statement(communityId, fundId)
  }

  @Get(':fundId/statement/:periodCode/transactions')
  @UseGuards(JwtAuthGuard, ScopesGuard)
  @Scopes({ role: ['COMMUNITY_ADMIN', 'CENSOR', 'EXECUTIVE_COMITEE_MEMBER'], scopeType: 'COMMUNITY', scopeParam: 'communityId' })
  transactions(@Param('communityId') communityId: string, @Param('fundId') fundId: string, @Param('periodCode') periodCode: string, @Query('view') view?: string) {
    return this.statements.transactions(communityId, fundId, periodCode, (view ?? 'pl') as 'pl' | 'cash')
  }

  @Post('import')
  @UseGuards(JwtAuthGuard, ScopesGuard)
  importFunds(@Param('communityId') communityId: string, @Body() body: any, @Req() req: any) {
    return this.svc.importFunds(communityId, req.user?.roles ?? [], body)
  }

  @Post()
  @UseGuards(JwtAuthGuard, ScopesGuard)
  create(@Param('communityId') communityId: string, @Body() body: any, @Req() req: any) {
    return this.svc.createFund(communityId, req.user?.roles ?? [], body)
  }

  @Patch(':fundId')
  @UseGuards(JwtAuthGuard, ScopesGuard)
  update(@Param('communityId') communityId: string, @Param('fundId') fundId: string, @Body() body: any, @Req() req: any) {
    return this.svc.updateFund(communityId, fundId, req.user?.roles ?? [], body)
  }
}
