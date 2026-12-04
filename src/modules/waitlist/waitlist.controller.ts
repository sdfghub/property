import { Body, Controller, HttpCode, Post, Req } from '@nestjs/common'
import type { Request } from 'express'
import { WaitlistService } from './waitlist.service'

// Public endpoint behind the landing page. No auth: anyone can join the list.
@Controller('waitlist')
export class WaitlistController {
  constructor(private readonly waitlist: WaitlistService) {}

  @Post()
  @HttpCode(200)
  join(@Body() body: Record<string, unknown>, @Req() req: Request) {
    return this.waitlist.join(body ?? {}, req.ip || 'unknown')
  }
}
