// Schmidt (interfon): vendor ↔ service Interfon, its 2 contracts with deliverables, and the equipment
// installed by deliverable 2.1 (exterior panel, interior posts and access cards per unit). Idempotent.
//   npm run seed:schmidt-interfon -- Kralik
// Data: data/<COMMUNITY>/interfon-schmidt.json (from the Google Sheet 'Internfon - Posturi').
// A unit with no post in the sheet loses its "Interfon (interior)" row (e.g. AP 12 SAD 4/B, 4/C).
import * as fs from 'fs'
import * as path from 'path'
import { PrismaClient, Prisma } from '@prisma/client'

const VENDOR = 'Schmidt'
const SERVICE = 'Interfon'
const INTERIOR = 'Interfon (interior)'
const CARD = 'Cartelă acces'
// Installation dates: the exterior panel and the association's cards on 6 Oct 2026, the units' posts and cards on 10 Nov 2026.
const COMMON_AT = new Date('2026-10-06')
const UNITS_AT = new Date('2026-11-10')

const prisma = new PrismaClient()
const short = (code: string) => code.split('-').slice(3).join('-') || code

async function main() {
  const commArg = process.argv[2]
  if (!commArg) throw new Error('usage: seed:schmidt-interfon -- <COMMUNITY>')
  const community = await prisma.community.findFirst({ where: { OR: [{ id: commArg }, { code: commArg }] } })
  if (!community) throw new Error(`community ${commArg} not found`)
  const data = JSON.parse(fs.readFileSync(path.join(__dirname, '../../data', community.code, 'interfon-schmidt.json'), 'utf8'))
  const cid = community.id

  const item = await prisma.serviceItem.findFirst({ where: { communityId: cid, name: SERVICE } })
  if (!item) throw new Error(`service "${SERVICE}" not found`)
  const vendor = await prisma.vendor.upsert({
    where: { communityId_name: { communityId: cid, name: VENDOR } },
    create: { communityId: cid, name: VENDOR },
    update: {},
  })

  // --- contracts + deliverables ---
  const contract = async (code: string, title: string, sortOrder: number, notes: string | null) =>
    prisma.vendorContract.upsert({
      where: { vendorId_title: { vendorId: vendor.id, title } },
      create: { communityId: cid, vendorId: vendor.id, serviceItemId: item.id, code, title, sortOrder, notes },
      update: { serviceItemId: item.id, code, sortOrder, notes },
    })
  const deliverable = async (contractId: string, code: string, d: Omit<Prisma.ContractDeliverableUncheckedCreateInput, 'contractId' | 'code'>) =>
    prisma.contractDeliverable.upsert({
      where: { contractId_code: { contractId, code } },
      create: { contractId, code, ...d },
      update: d,
    })

  const c1 = await contract('1', 'Mentenanță', 1, null)
  await deliverable(c1.id, '1.1', {
    name: 'Mentenanță și suport', quantity: 10, unitPrice: 29, vatRate: 0.16, frequency: 'QUARTERLY', sortOrder: 1,
    description: '29 × 10 + TVA (16%), facturat trimestrial',
  })
  const c2 = await contract('2', 'Instalare Interfon Nou (Video & Audio)', 2,
    'Plătit 22.110 + 253 lei: 4.715 lei din operațional (pe lista de întreținere, Interfon - Echipamente), restul din fonduri / proiect strategic.')
  const posts = data.units.filter((u: any) => u.post).length
  const cards = data.units.reduce((a: number, u: any) => a + (u.cards || 0), 0) + data.associationCards
  const d21 = await deliverable(c2.id, '2.1', {
    name: `Interfon exterior ${data.exterior.model}, posturi interioare și cartele`,
    description: `${data.exterior.description}. ${posts} posturi interioare (montaj inclus), ${cards} cartele acces. Detaliu pe unități: Google Sheet „Internfon - Posturi”.`,
    amount: 22110, frequency: 'ONE_OFF', sortOrder: 1,
  })

  // --- equipment ---
  await prisma.serviceItem.update({
    where: { id: item.id },
    data: { equipmentDefs: [{ name: INTERIOR, variants: ['Audio', 'Video'] }, { name: CARD, variants: [] }, { name: data.exterior.name, variants: [] }] },
  })
  const put = async (unitId: string | null, name: string, f: { variant?: string | null; model?: string | null; quantity: number }) => {
    const row = await prisma.unitEquipment.findFirst({ where: { serviceItemId: item.id, unitId, name } })
    const fields = { variant: f.variant ?? null, model: f.model ?? null, quantity: f.quantity, deliverableId: d21.id, installedAt: unitId ? UNITS_AT : COMMON_AT }
    if (row) await prisma.unitEquipment.update({ where: { id: row.id }, data: fields })
    else await prisma.unitEquipment.create({ data: { communityId: cid, serviceItemId: item.id, unitId, name, ...fields } })
  }
  const drop = (unitId: string, name: string) => prisma.unitEquipment.deleteMany({ where: { serviceItemId: item.id, unitId, name } })

  await put(null, data.exterior.name, { model: data.exterior.model, quantity: 1 })
  await put(null, CARD, { model: 'Rezervă + furnizori servicii (admin, curățenie)', quantity: data.associationCards })

  const units = await prisma.unit.findMany({ where: { communityId: cid }, select: { id: true, code: true, name: true } })
  const byLabel = new Map(units.map((u) => [u.name || short(u.code), u.id]))
  const missing = data.units.map((u: any) => u.unit).filter((l: string) => !byLabel.has(l))
  if (missing.length) throw new Error(`units not found: ${missing.join(', ')}`)
  let nPosts = 0, nCards = 0
  for (const u of data.units) {
    const unitId = byLabel.get(u.unit)!
    if (u.post) {
      await put(unitId, INTERIOR, { variant: u.post.startsWith('Video') ? 'Video' : 'Audio', model: u.post, quantity: 1 })
      nPosts++
    } else await drop(unitId, INTERIOR)
    if (u.cards) { await put(unitId, CARD, { quantity: u.cards }); nCards += u.cards } else await drop(unitId, CARD)
  }
  console.log(`vendor ${VENDOR} → ${SERVICE}: contracts "${c1.title}" (1.1), "${c2.title}" (2.1)`)
  console.log(`equipment: 1 exterior panel, ${nPosts} interior posts, ${nCards} unit cards + ${data.associationCards} association cards`)
}

main().catch((e) => { console.error(e); process.exit(1) }).finally(() => prisma.$disconnect())
