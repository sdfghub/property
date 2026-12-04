// Prints the waiting list as CSV. Run: npm run waitlist:list [> waitlist.csv]
import '../load-env'
import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()
const q = (v: unknown) => (v == null ? '' : `"${String(v).replace(/"/g, '""')}"`)

async function main() {
  const rows = await prisma.waitlistSignup.findMany({ orderBy: { createdAt: 'asc' } })
  console.log('createdAt,email,name,role,city,units,note,source')
  for (const r of rows) console.log([r.createdAt.toISOString(), r.email, r.name, r.role, r.city, r.units, r.note, r.source].map(q).join(','))
  console.error(`${rows.length} înscrieri`)
}
main().finally(() => prisma.$disconnect())
