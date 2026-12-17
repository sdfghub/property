// Receipt -> ESC/POS bytes for a 58 mm thermal printer (384 dots, 32 characters per line).
// Pure TypeScript with no React Native imports, so the web frontend can share it later.

export const LINE_WIDTH = 32

export type ReceiptLine =
  | { text: string; align?: 'left' | 'center'; bold?: boolean; big?: boolean }
  | { qr: string }

export type TestReceipt = {
  party: string
  amount: string
  qr?: string
  now?: Date
}

/** Romanian diacritics become plain letters: the printer's built-in fonts do not have them. */
const ROMANIAN: Record<string, string> = {
  ă: 'a', â: 'a', î: 'i', ș: 's', ş: 's', ț: 't', ţ: 't',
  Ă: 'A', Â: 'A', Î: 'I', Ș: 'S', Ş: 'S', Ț: 'T', Ţ: 'T',
}

export function fold(text: string): string {
  return text
    .replace(/[ăâîșşțţĂÂÎȘŞȚŢ]/g, (c) => ROMANIAN[c])
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e]/g, '?')
}

/** Label on the left, value on the right, padded to exactly one paper line. */
export function padRow(left: string, right: string, width = LINE_WIDTH): string {
  const r = fold(right)
  const l = fold(left).slice(0, Math.max(0, width - r.length - 1))
  return l + ' '.repeat(Math.max(1, width - l.length - r.length)) + r
}

const two = (n: number) => String(n).padStart(2, '0')

export function testReceiptLines(input: TestReceipt): ReceiptLine[] {
  const d = input.now ?? new Date()
  const stamp = `${two(d.getDate())}.${two(d.getMonth() + 1)}.${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}`
  const amount = `${input.amount.trim()} RON`
  const rule = '-'.repeat(LINE_WIDTH)
  const lines: ReceiptLine[] = [
    { text: 'VICUSIA', align: 'center', big: true },
    { text: 'Test din aplicatia mobila', align: 'center' },
    { text: stamp, align: 'center' },
    { text: rule },
    { text: 'CHITANTA (incasare)', bold: true },
    { text: 'nr. TEST-0001' },
    { text: `De la: ${input.party}` },
    { text: '' },
    { text: padRow('Suma incasata', amount) },
    { text: rule },
    { text: padRow('Total', amount), bold: true },
    { text: '' },
  ]
  if (input.qr && input.qr.trim()) lines.push({ qr: input.qr.trim() })
  lines.push({ text: 'Document de test, fara valoare.', align: 'center' })
  return lines
}

function utf8(text: string): number[] {
  const out: number[] = []
  for (const ch of text) {
    const c = ch.codePointAt(0) as number
    if (c < 0x80) out.push(c)
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63))
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
  }
  return out
}

export function encodeEscPos(lines: ReceiptLine[]): Uint8Array {
  const out: number[] = [0x1b, 0x40] // reset
  for (const line of lines) {
    if ('qr' in line) {
      const data = utf8(line.qr)
      const n = data.length + 3
      out.push(0x1b, 0x61, 1) // centred
      out.push(0x1d, 0x28, 0x6b, 4, 0, 0x31, 0x41, 0x32, 0) // QR model 2
      out.push(0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x43, 6) // module size
      out.push(0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x45, 0x31) // error correction M
      out.push(0x1d, 0x28, 0x6b, n & 0xff, n >> 8, 0x31, 0x50, 0x30, ...data) // store
      out.push(0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x51, 0x30) // print
      continue
    }
    out.push(0x1b, 0x61, line.align === 'center' ? 1 : 0)
    out.push(0x1b, 0x45, line.bold ? 1 : 0)
    out.push(0x1d, 0x21, line.big ? 0x11 : 0x00)
    const text = fold(line.text)
    for (let i = 0; i < text.length; i++) out.push(text.charCodeAt(i))
    out.push(0x0a)
  }
  out.push(0x1b, 0x45, 0, 0x1d, 0x21, 0, 0x0a, 0x0a, 0x0a, 0x0a) // feed past the tear bar
  return Uint8Array.from(out)
}

/** Plain-text preview of what will come out on paper. */
export function previewText(lines: ReceiptLine[]): string {
  return lines
    .map((line) => {
      if ('qr' in line) return `[QR: ${line.qr}]`
      const text = fold(line.text)
      if (line.align !== 'center') return text
      const printed = text.length * (line.big ? 2 : 1)
      return ' '.repeat(Math.max(0, (LINE_WIDTH - printed) >> 1)) + text
    })
    .join('\n')
}
