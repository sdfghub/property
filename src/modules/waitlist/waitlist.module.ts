import { Module } from '@nestjs/common'
import { PrismaService } from '../user/prisma.service'
import { MailModule } from '../mail/mail.module'
import { WaitlistController } from './waitlist.controller'
import { WaitlistService } from './waitlist.service'

@Module({
  imports: [MailModule],
  providers: [PrismaService, WaitlistService],
  controllers: [WaitlistController],
})
export class WaitlistModule {}
