import { BadRequestException, HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common'
import { PrismaService } from '../user/prisma.service'
import { MailService } from '../mail/mail.service'

// Roles offered by the landing page form. Stored as the code; the page shows the label.
const ROLES = ['OWNER', 'TENANT', 'HOA_REP', 'ADMINISTRATOR', 'PROPERTY_MANAGER', 'REAL_ESTATE', 'OTHER'] as const
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/
const WINDOW_MS = 10 * 60 * 1000
const MAX_PER_WINDOW = 8

const clean = (v: unknown, max: number) => {
  const s = typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : ''
  return s ? s.slice(0, max) : null
}
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

@Injectable()
export class WaitlistService {
  private readonly logger = new Logger(WaitlistService.name)
  private readonly hits = new Map<string, number[]>()

  constructor(private readonly prisma: PrismaService, private readonly mail: MailService) {}

  async join(body: Record<string, unknown>, ip: string) {
    // Honeypot: real visitors never see or fill `website`. Answer as if it worked.
    if (clean(body.website, 200)) return { ok: true }
    this.throttle(ip)

    const email = clean(body.email, 254)?.toLowerCase()
    if (!email || !EMAIL.test(email)) throw new BadRequestException({ code: 'EMAIL' })
    const role = clean(body.role, 40)
    if (!role || !(ROLES as readonly string[]).includes(role)) throw new BadRequestException({ code: 'ROLE' })
    if (body.consent !== true) throw new BadRequestException({ code: 'CONSENT' })
    const unitsRaw = Number(body.units)
    const units = Number.isFinite(unitsRaw) && unitsRaw > 0 ? Math.min(Math.round(unitsRaw), 100000) : null

    const data = {
      name: clean(body.name, 120),
      role,
      city: clean(body.city, 120),
      units,
      note: clean(body.note, 1000),
      consent: true,
      source: clean(body.source, 120),
    }
    const existing = await this.prisma.waitlistSignup.findUnique({ where: { email }, select: { id: true } })
    // Same answer for new and repeat sign-ups, so the form can't be used to probe who is on the list.
    // A repeat sign-up fills in or changes answers; it never blanks the ones given before.
    const update = Object.fromEntries(Object.entries(data).filter(([, v]) => v != null))
    await this.prisma.waitlistSignup.upsert({ where: { email }, create: { email, ...data }, update })
    if (!existing) this.notify(email, data).catch((e) => this.logger.warn(`notify failed: ${e?.message ?? e}`))
    return { ok: true }
  }

  private throttle(ip: string) {
    const now = Date.now()
    const recent = (this.hits.get(ip) ?? []).filter((t) => now - t < WINDOW_MS)
    if (recent.length >= MAX_PER_WINDOW) throw new HttpException({ code: 'RATE' }, HttpStatus.TOO_MANY_REQUESTS)
    recent.push(now)
    this.hits.set(ip, recent)
    if (this.hits.size > 5000) this.hits.clear()
  }

  // Optional heads-up to the team: set WAITLIST_NOTIFY_EMAIL to receive one mail per new sign-up.
  private async notify(email: string, d: { name: string | null; role: string; city: string | null; units: number | null; note: string | null }) {
    const to = process.env.WAITLIST_NOTIFY_EMAIL
    if (!to) return
    const rows = [['E-mail', email], ['Nume', d.name], ['Rol', d.role], ['Oraș', d.city], ['Apartamente', d.units], ['Mesaj', d.note]]
      .map(([k, v]) => `<tr><td style="padding:4px 12px 4px 0;color:#4f5a62">${k}</td><td>${esc(String(v ?? '-'))}</td></tr>`).join('')
    await this.mail.send(to, 'VICUSIA: înscriere nouă pe lista de așteptare', `<table>${rows}</table>`)
  }
}
