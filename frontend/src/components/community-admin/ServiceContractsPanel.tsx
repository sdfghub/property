import React from 'react'
import { useAuth } from '../../hooks/useAuth'
import { useI18n } from '../../i18n/useI18n'

// A service's vendors and their contracts (e.g. Interfon → Schmidt: 1. Mentenanță, 2. Instalare),
// each with its deliverables: quantity × price, VAT, gross per billing period, equipment supplied.
type Deliverable = {
  id: string; code: string; name: string; description: string | null; frequency: string; frequencyLabel: string
  quantity: number | null; unitPrice: number | null; vatRate: number | null; net: number | null; vat: number | null; gross: number | null
  equipmentRows: number; equipmentPieces: number
}
type Contract = { id: string; code: string | null; title: string; notes: string | null; vendor: { id: string; name: string }; deliverables: Deliverable[] }

export function ServiceContractsPanel({ communityId, serviceId }: { communityId: string; serviceId: string }) {
  const { api } = useAuth()
  const { t, lang } = useI18n()
  const [data, setData] = React.useState<Contract[] | null>(null)
  const [err, setErr] = React.useState<string | null>(null)

  React.useEffect(() => {
    setData(null)
    api.get<Contract[]>(`/communities/${communityId}/services/${serviceId}/contracts?lang=${lang}`).then(setData).catch((e: any) => setErr(e?.message ?? String(e)))
  }, [api, communityId, serviceId, lang])

  if (!data) return err ? <div className="badge negative">{err}</div> : null
  if (!data.length) return null
  const money = (x: number | null) => (x == null ? '—' : x.toLocaleString(lang === 'en' ? 'en-GB' : 'ro-RO', { minimumFractionDigits: 0, maximumFractionDigits: 2 }))
  const vendors = [...new Map(data.map((c) => [c.vendor.id, c.vendor.name])).values()]

  return (
    <div>
      <label className="label">{t('contracts.heading', 'Furnizori și contracte')}</label>
      <div className="muted" style={{ fontSize: 15, marginBottom: 6 }}>{t('contracts.vendors', 'Furnizor')}: <strong>{vendors.join(', ')}</strong></div>
      <div className="stack" style={{ gap: 10 }}>
        {data.map((c) => (
          <div key={c.id} className="stack" style={{ gap: 4 }}>
            <div style={{ fontSize: 16 }}>
              <strong>{c.code ? `${c.code}. ` : ''}{c.title}</strong>
              <span className="muted"> · {c.vendor.name}</span>
            </div>
            {c.notes && <div className="muted" style={{ fontSize: 15 }}>{c.notes}</div>}
            {c.deliverables.map((d) => (
              <div key={d.id} style={{ fontSize: 15, paddingLeft: 12 }}>
                <div>
                  <strong>{d.code}</strong> {d.name}
                  <span className="muted"> · {d.frequencyLabel}</span>
                </div>
                <div className="muted">
                  {d.quantity != null && d.unitPrice != null && <>{money(d.quantity)} × {money(d.unitPrice)} = </>}
                  {money(d.net)} lei
                  {d.vatRate != null && <> + {t('contracts.vat', 'TVA')} {Math.round(d.vatRate * 100)}% ({money(d.vat)}) = <strong>{money(d.gross)} lei</strong></>}
                  {d.equipmentRows > 0 && <> · {t('contracts.equipment', { n: d.equipmentPieces })}</>}
                </div>
                {d.description && <div className="muted">{d.description}</div>}
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  )
}
