// src/app.ts
import './load-env';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core'
import { Controller, Get, Module, ValidationPipe } from '@nestjs/common'
import type { NextFunction, Request, Response } from 'express'
import cookieParser from 'cookie-parser'
import { BillingModule } from './modules/billing/billing.module'
import { UserModule } from './modules/user/user.module'
import { InviteModule } from './modules/invite/invite.module'
import { AuthModule } from './modules/auth/auth.module'
import { MailModule } from './modules/mail/mail.module'
import { CommunityModule } from './modules/community/community.module'
import { PeriodModule } from './modules/period/period.module'
import { BeFinancialsModule } from './modules/be-financials/be-financials.module'
import { FundModule } from './modules/fund/fund.module'
import { PushModule } from './modules/push/push.module'
import { EngagementModule } from './modules/engagement/engagement.module'
import { TicketingModule } from './modules/ticketing/ticketing.module'
import { CommunicationsModule } from './modules/communications/communications.module'
import { NotificationsModule } from './modules/notifications/notifications.module'
import { NotificationsJobsModule } from './modules/notifications-jobs/notifications-jobs.module'
import { InventoryModule } from './modules/inventory/inventory.module'
import { FinanceModule } from './modules/finance/finance.module'
import { CommitteeModule } from './modules/committee/committee.module'
import { CorrectionsModule } from './modules/corrections/corrections.module'
import { IntakeModule } from './modules/intake/intake.module'
import { FeaturesModule } from './modules/features/features.module'
import { MetadataModule } from './modules/metadata/metadata.module'
import { ReportsModule } from './modules/reports/reports.module'
import { ServicesModule } from './modules/services/services.module'
import { BudgetModule } from './modules/budget/budget.module'
import { WaitlistModule } from './modules/waitlist/waitlist.module'

@Controller()
class HealthController {
  @Get('healthz')
  health() {
    const version = process.env.APP_VERSION
    if (version) {
      return { status: 'ok', version }
    }
    return { status: 'ok' }
  }
}

@Module({
  imports: [
    BillingModule, 
    UserModule,
    InviteModule,
    AuthModule,
    MailModule,
    CommunityModule,
    PeriodModule,
    BeFinancialsModule,
    FundModule,
    PushModule,
    EngagementModule,
    TicketingModule,
    CommunicationsModule,
    NotificationsModule,
    NotificationsJobsModule,
    InventoryModule,
    FinanceModule,
    CommitteeModule,
    CorrectionsModule,
    IntakeModule,
    FeaturesModule,
    MetadataModule,
    ReportsModule,
    ServicesModule,
    BudgetModule,
    WaitlistModule,
  ],
  controllers: [HealthController],
})
class AppModule {}

async function bootstrap() {
  const app = await NestFactory.create(AppModule)

  const rawOrigins =
    process.env.CORS_ORIGINS ||
    process.env.APP_ORIGIN ||
    process.env.FRONTEND_ORIGIN
  const corsOrigins = rawOrigins
    ? rawOrigins
        .split(',')
        .map(origin => origin.trim())
        .filter(Boolean)
    : ['http://localhost:5173', 'http://localhost:3000', 'http://localhost:8081']

  app.enableCors({
    origin: (origin, callback) => {
      if (!origin || corsOrigins.includes(origin)) {
        return callback(null, true)
      }
      return callback(new Error('CORS origin not allowed'), false)
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Active-Role', 'X-Active-Scope-Type', 'X-Active-Scope-Id'],
  })
  app.use(cookieParser())
  app.use((_: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
    res.setHeader('Pragma', 'no-cache')
    res.setHeader('Expires', '0')
    next()
  })
  app.use((req: Request, res: Response, next: NextFunction) => {
    // Intake carries prompt packs (~50 KB) and whole agent payloads — log the line, not the bodies.
    const quiet = String(req.originalUrl || req.url).includes('/intake/')
    if (quiet) {
      console.log('[REQ]', { method: req.method, url: req.originalUrl || req.url })
      return next()
    }
    // Debug: log all requests with headers/body.
    console.log('[REQ]', {
      method: req.method,
      url: req.originalUrl || req.url,
      headers: req.headers,
      query: req.query,
      body: req.body,
    })
    const originalSend = res.send.bind(res)
    let responseBody: any = undefined
    res.send = (body?: any) => {
      responseBody = body
      return originalSend(body)
    }
    res.on('finish', () => {
      const serializeBody = (value: any) => {
        if (value == null) return value
        if (typeof value === 'string') return value
        if (Buffer.isBuffer(value)) return value.toString('utf8')
        try {
          return JSON.stringify(value)
        } catch {
          return '[unserializable]'
        }
      }
      console.log('[RES]', {
        method: req.method,
        url: req.originalUrl || req.url,
        status: res.statusCode,
        body: serializeBody(responseBody),
      })
    })
    next()
  })

  // Global config
  app.setGlobalPrefix('api')
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }))

  const port = Number(process.env.PORT) || 3000
  await app.listen(port)
  const url = await app.getUrl()
  // eslint-disable-next-line no-console
  console.log(`✅ API up at ${url}/api`)
}

bootstrap().catch((e) => {
  // eslint-disable-next-line no-console
  console.error(e)
  process.exit(1)
})
