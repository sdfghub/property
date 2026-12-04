import React from 'react'
import { useAuth } from '../../hooks/useAuth'
import { useI18n } from '../../i18n/useI18n'
import { useMetadata, labelOf } from '../../hooks/useMetadata'

// Probleme — tickets of type PROBLEM: a lasting weakness or the root cause behind incidents, attached
// to one catalogue service (any service, also one that is unavailable today). Each carries when it was
// observed (openedAt), the planned fix (resolution) and when that fix is expected (dueAt). Statuses and
// services come from the API (CLAUDE.md rule 4).

type Problem = {
  id: string
  title: string
  description?: string | null
  resolution?: string | null
  status: string
  serviceItemId?: string | null
  openedAt?: string | null
  dueAt?: string | null
  createdAt?: string
  serviceItem?: { id: string; name: string; domain: string; status?: string | null } | null
  createdBy?: { name: string | null; email: string } | null
}
type Service = { id: string; name: string; domain: string }
type Form = { title: string; description: string; resolution: string; serviceItemId: string; openedAt: string; dueAt: string; status: string }
const EMPTY: Form = { title: '', description: '', resolution: '', serviceItemId: '', openedAt: '', dueAt: '', status: 'NEW' }
const day = (iso?: string | null) => (iso ? iso.slice(0, 10) : '')

type Props = { communityId: string; readOnly?: boolean }

export function ProblemsTab({ communityId, readOnly = false }: Props) {
  const { api } = useAuth()
  const { t, lang } = useI18n()
  const meta = useMetadata()
  const [rows, setRows] = React.useState<Problem[]>([])
  const [services, setServices] = React.useState<Service[]>([])
  const [loading, setLoading] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [onlyOpen, setOnlyOpen] = React.useState(true)
  const [form, setForm] = React.useState<Form>(EMPTY)
  const [editingId, setEditingId] = React.useState<string | null>(null)
  const [showForm, setShowForm] = React.useState(false)

  const statuses = meta?.ticketStatuses ?? []
  const openCodes = new Set(statuses.filter((s) => s.open).map((s) => s.key))
  const fmt = (iso?: string | null) => (iso ? new Date(iso).toLocaleDateString(lang === 'ro' ? 'ro-RO' : 'en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—')

  const load = React.useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [list, cat] = await Promise.all([
        api.get<Problem[]>(`/communities/${communityId}/tickets?type=PROBLEM`),
        api.get<{ items: Service[] }>(`/communities/${communityId}/services?lang=${lang}`).catch(() => ({ items: [] })),
      ])
      setRows(Array.isArray(list) ? list : [])
      setServices(cat?.items ?? [])
    } catch (err: any) {
      setError(err?.message || t('problems.errorLoad', 'Nu s-au putut încărca problemele'))
    } finally {
      setLoading(false)
    }
  }, [api, communityId, lang])

  React.useEffect(() => { if (communityId) load() }, [communityId, load])

  const payload = () => ({
    title: form.title,
    description: form.description,
    resolution: form.resolution,
    serviceItemId: form.serviceItemId || null,
    openedAt: form.openedAt || null,
    dueAt: form.dueAt || null,
  })

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!form.title.trim() || !form.serviceItemId) return
    setSaving(true)
    setError(null)
    try {
      if (editingId) {
        await api.patch(`/communities/${communityId}/tickets/${editingId}`, payload())
      } else {
        const created = await api.post<{ id: string }>(`/communities/${communityId}/tickets`, { type: 'PROBLEM', ...payload() })
        if (form.status && form.status !== 'NEW' && created?.id) await api.post(`/communities/${communityId}/tickets/${created.id}/status`, { status: form.status })
      }
      setForm(EMPTY)
      setEditingId(null)
      setShowForm(false)
      await load()
    } catch (err: any) {
      setError(err?.message || t('problems.errorSave', 'Nu s-a putut salva problema'))
    } finally {
      setSaving(false)
    }
  }

  const startEdit = (r: Problem) => {
    setEditingId(r.id)
    setShowForm(true)
    setForm({
      title: r.title, description: r.description ?? '', resolution: r.resolution ?? '', serviceItemId: r.serviceItemId ?? '',
      openedAt: day(r.openedAt ?? r.createdAt), dueAt: day(r.dueAt), status: r.status,
    })
  }

  const changeStatus = async (id: string, status: string) => {
    setSaving(true)
    try {
      await api.post(`/communities/${communityId}/tickets/${id}/status`, { status })
      await load()
    } catch (err: any) {
      setError(err?.message || t('problems.errorSave', 'Nu s-a putut salva problema'))
    } finally {
      setSaving(false)
    }
  }

  const shown = onlyOpen ? rows.filter((r) => openCodes.has(r.status)) : rows
  const openCount = rows.filter((r) => openCodes.has(r.status)).length

  return (
    <div className="stack">
      <div className="card soft">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <div>
            <h4>{t('problems.heading', 'Probleme')}</h4>
            <div className="muted">{t('problems.subtitle', 'Deficiențe de durată sau cauze ale incidentelor, pe servicii, cu rezolvarea planificată și data estimată.')}</div>
          </div>
          <div className="row" style={{ gap: 8, alignItems: 'center' }}>
            <span className={openCount ? 'badge warning' : 'badge'}>{t('problems.openCount', { n: openCount })}</span>
            <label className="row" style={{ gap: 4, alignItems: 'center', fontSize: 16 }}>
              <input type="checkbox" checked={onlyOpen} onChange={(e) => setOnlyOpen(e.target.checked)} />
              {t('incidents.onlyOpen', 'Doar deschise')}
            </label>
            {!readOnly && !showForm && (
              <button className="btn primary small" type="button" onClick={() => { setForm(EMPTY); setEditingId(null); setShowForm(true) }}>
                {t('problems.new', 'Problemă nouă')}
              </button>
            )}
          </div>
        </div>
      </div>

      {!readOnly && showForm && (
        <form className="card stack" onSubmit={submit} style={{ gap: 10 }}>
          <h4 style={{ margin: 0 }}>{editingId ? t('problems.edit', 'Editează problema') : t('problems.new', 'Problemă nouă')}</h4>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <label className="stack" style={{ gap: 2, minWidth: 220 }}>
              <span className="label">{t('incidents.service', 'Serviciu')}</span>
              <select className="input" required value={form.serviceItemId} onChange={(e) => setForm((f) => ({ ...f, serviceItemId: e.target.value }))}>
                <option value="">—</option>
                {[...new Set(services.map((s) => s.domain))].map((d) => (
                  <optgroup key={d} label={d}>
                    {services.filter((s) => s.domain === d).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </optgroup>
                ))}
              </select>
            </label>
            <label className="stack" style={{ gap: 2 }}>
              <span className="label">{t('problems.openedAt', 'Data creării')}</span>
              <input className="input" type="date" value={form.openedAt} onChange={(e) => setForm((f) => ({ ...f, openedAt: e.target.value }))} />
            </label>
            <label className="stack" style={{ gap: 2 }}>
              <span className="label">{t('problems.dueAt', 'Data estimată')}</span>
              <input className="input" type="date" value={form.dueAt} onChange={(e) => setForm((f) => ({ ...f, dueAt: e.target.value }))} />
            </label>
            {!editingId && (
              <label className="stack" style={{ gap: 2 }}>
                <span className="label">{t('incidents.status', 'Status')}</span>
                <select className="input" value={form.status} onChange={(e) => setForm((f) => ({ ...f, status: e.target.value }))}>
                  {statuses.filter((s) => s.open).map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
                </select>
              </label>
            )}
          </div>
          <input className="input" required placeholder={t('incidents.title', 'Titlu')} value={form.title} onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))} />
          <textarea className="input" style={{ minHeight: 70 }} placeholder={t('incidents.description', 'Descriere')} value={form.description} onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))} />
          <textarea className="input" style={{ minHeight: 50 }} placeholder={t('problems.resolution', 'Rezolvare')} value={form.resolution} onChange={(e) => setForm((f) => ({ ...f, resolution: e.target.value }))} />
          <div className="row" style={{ gap: 8 }}>
            <button className="btn primary" type="submit" disabled={saving}>{t('incidents.save', 'Salvează')}</button>
            <button className="btn ghost" type="button" disabled={saving} onClick={() => { setShowForm(false); setEditingId(null); setForm(EMPTY) }}>{t('incidents.cancel', 'Renunță')}</button>
          </div>
        </form>
      )}

      {error && <div className="badge negative">{error}</div>}
      {loading && <div className="muted">{t('common.loading', 'Se încarcă…')}</div>}
      {!loading && shown.length === 0 && <div className="empty">{t('problems.empty', 'Nicio problemă')}</div>}

      {shown.map((r) => (
        <div key={r.id} className="card" style={{ background: 'rgba(255,255,255,0.02)' }}>
          <div className="row" style={{ justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', alignItems: 'flex-start' }}>
            <div className="stack" style={{ gap: 4, flex: 1, minWidth: 240 }}>
              <strong>{r.title}</strong>
              <div className="row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                {r.serviceItem && <span className="badge secondary">{r.serviceItem.domain} · {r.serviceItem.name}</span>}
                <span className="muted" style={{ fontSize: 15 }}>
                  {t('problems.openedAt', 'Data creării')}: {fmt(r.openedAt ?? r.createdAt)} · {t('problems.dueAt', 'Data estimată')}: {fmt(r.dueAt)}
                </span>
              </div>
              {r.description && <div className="muted">{r.description}</div>}
              {r.resolution && (
                <div style={{ fontSize: 16 }}><span className="muted">{t('problems.resolution', 'Rezolvare')}: </span>{r.resolution}</div>
              )}
              {r.createdBy && <div className="muted" style={{ fontSize: 15 }}>{t('incidents.recordedBy', 'înregistrat de')} {r.createdBy.name || r.createdBy.email}</div>}
            </div>
            <div className="row" style={{ gap: 6, alignItems: 'center' }}>
              {readOnly ? (
                <span className="badge secondary">{labelOf(statuses, r.status)}</span>
              ) : (
                <>
                  <button className="btn secondary small" type="button" onClick={() => startEdit(r)}>{t('incidents.editBtn', 'Editează')}</button>
                  <select className="input" value={r.status} disabled={saving} onChange={(e) => changeStatus(r.id, e.target.value)} aria-label={t('incidents.status', 'Status')}>
                    {statuses.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
                  </select>
                </>
              )}
            </div>
          </div>
        </div>
      ))}
    </div>
  )
}
