import { Module } from '@nestjs/common'
import { PrismaService } from '../user/prisma.service'
import { FundService } from './fund.service'
import { FundController } from './fund.controller'
import { FundStatementService } from './fund-statement.service'

@Module({
  providers: [PrismaService, FundService, FundStatementService],
  controllers: [FundController],
  exports: [FundService, FundStatementService],
})
export class FundModule {}
