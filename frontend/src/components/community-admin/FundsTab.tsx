import React from 'react'
import { useI18n } from '../../i18n/useI18n'
import { FundDetails } from '../FundDetails'
import { useAuth } from '../../hooks/useAuth'
import { FundEditor } from './FundEditor'
import { FundLedgerPanel } from './FundLedgerPanel'

type Props = {
  funds: any[]
  fundError: string | null
  /** community id — the statement routes are scope-guarded on it (code works only when id === code) */
  communityId?: string
  communityCode: string
  onRefreshFunds?: () => void | Promise<void>
  readOnly?: boolean
}

export function FundsTab({ funds, fundError, communityId, communityCode, onRefreshFunds, readOnly = false }: Props) {
  const { api } = useAuth()
  const { t } = useI18n()
  const [activeCode, setActiveCode] = React.useState<string | null>(() => {
    if (typeof window !== 'undefined') {
      const f = new URLSearchParams(window.location.search).get('fund')
      if (f) return f
    }
    return funds[0]?.code ?? null
  })
  const [ledgerReload, setLedgerReload] = React.useState(0)
  const [invoices, setInvoices] = React.useState<any[]>([])
  const [invLoading, setInvLoading] = React.useState(false)
  const [invLoaded, setInvLoaded] = React.useState(false)
  const [invError, setInvError] = React.useState<string | null>(null)
  const [linking, setLinking] = React.useState(false)
  const [linkInvoiceId, setLinkInvoiceId] = React.useState<string>('')
  const [linkAmount, setLinkAmount] = React.useState<string>('')
  const [linkPortionKey, setLinkPortionKey] = React.useState<string>('')
  const [creating, setCreating] = React.useState(false)
  const [showNewInvoice, setShowNewInvoice] = React.useState(false)
  const [newInv, setNewInv] = React.useState({
    vendorName: '',
    number: '',
    gross: '',
    currency: 'RON',
    issueDate: '',
  })
  const [importFile, setImportFile] = React.useState<File | null>(null)
  const [importLoading, setImportLoading] = React.useState(false)
  const [importError, setImportError] = React.useState<string | null>(null)
  const [importSuccess, setImportSuccess] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!activeCode && funds.length > 0) {
      setActiveCode(funds[0].code)
    } else if (activeCode && funds.length > 0 && funds.every((f) => f.code !== activeCode)) {
      // Reset only once funds are loaded and the active fund is truly gone
      setActiveCode(funds[0]?.code ?? null)
    }
  }, [funds, activeCode])

  const activeFund = funds.find((f) => f.code === activeCode)

  const fetchInvoices = React.useCallback(
    async (signal?: AbortSignal) => {
      if (!communityCode) return
      setInvLoading(true)
      setInvError(null)
      try {
        const rows = await api.get<any[]>(`/communities/${communityCode}/invoices`, undefined, signal as any)
        if (!signal || !signal.aborted) {
          setInvoices(rows || [])
          setInvLoaded(true)
        }
      } catch (err: any) {
        if (signal && signal.aborted) return
        setInvoices([])
        setInvError(err?.message || 'Failed to load invoices')
      } finally {
        if (!signal || !signal.aborted) setInvLoading(false)
      }
    },
    [api, communityCode],
  )

  const reloadInvoicesAndLedger = React.useCallback(async () => {
    await fetchInvoices()
    setLedgerReload((k) => k + 1)
  }, [fetchInvoices])

  const handleLink = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!activeFund?.id || !linkInvoiceId) return
    setLinking(true)
    try {
      await api.post(`/communities/${communityCode}/invoices/${linkInvoiceId}/fund-links`, {
        fundId: activeFund.id,
        amount: linkAmount ? Number(linkAmount) : undefined,
        portionKey: linkPortionKey || undefined,
      })
      setLinkAmount('')
      setLinkPortionKey('')
      await reloadInvoicesAndLedger()
    } catch (err: any) {
      setInvError(err?.message || 'Failed to link invoice')
    } finally {
      setLinking(false)
    }
  }

  const handleUnlink = async (invoiceId: string, portionKey?: string | null) => {
    if (!activeFund?.id) return
    setLinking(true)
    try {
      await api.post(`/communities/${communityCode}/invoices/${invoiceId}/fund-links/remove`, {
        fundId: activeFund.id,
        portionKey: portionKey ?? null,
      })
      await reloadInvoicesAndLedger()
    } catch (err: any) {
      setInvError(err?.message || 'Failed to unlink invoice')
    } finally {
      setLinking(false)
    }
  }

  const linkedInvoiceMap = new Map<string, any[]>()
  invoices.forEach((inv) => {
    const links = (inv.fundInvoices || []).filter((fi: any) => fi.fundId === activeFund?.id)
    if (links.length) linkedInvoiceMap.set(inv.id, links)
  })
  const availableInvoices = activeFund
    ? invoices.filter((inv) => {
        const links = linkedInvoiceMap.get(inv.id) || []
        const linkedSum = links.reduce((s, l) => s + Number(l.amount ?? 0), 0)
        const gross = inv.gross != null ? Number(inv.gross) : null
        if (gross == null) return true
        return linkedSum < gross
      })
    : invoices

  const handleCreateInvoice = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newInv.vendorName || !newInv.number) return
    setCreating(true)
    try {
      await api.post(`/communities/${communityCode}/invoices`, {
        vendorName: newInv.vendorName,
        number: newInv.number,
        gross: newInv.gross ? Number(newInv.gross) : null,
        currency: newInv.currency || 'RON',
        issueDate: newInv.issueDate || null,
      })
      setNewInv({ vendorName: '', number: '', gross: '', currency: 'RON', issueDate: '' })
      await reloadInvoicesAndLedger()
    } catch (err: any) {
      setInvError(err?.message || 'Failed to create invoice')
    } finally {
      setCreating(false)
    }
  }


  const handleImportFunds = async () => {
    if (!communityCode) return
    if (!importFile) {
      setImportError(t('funds.import.noFile'))
      setImportSuccess(null)
      return
    }
    setImportLoading(true)
    setImportError(null)
    setImportSuccess(null)
    try {
      const raw = await importFile.text()
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed)) {
        setImportError(t('funds.import.invalidShape'))
        return
      }
      await api.post(`/communities/${communityCode}/funds/import`, parsed)
      setImportFile(null)
      setImportSuccess(t('funds.import.success'))
      await onRefreshFunds?.()
    } catch (err: any) {
      const message = err?.message || t('funds.import.error')
      setImportError(message)
    } finally {
      setImportLoading(false)
    }
  }

  return (
    <div className="stack">
      {/*<h4>{t('tab.funds')}</h4>
      <p className="muted">{t('funds.subtitle')}</p>*/}
      {fundError && <div className="badge negative">{fundError}</div>}
      {!readOnly && (
      <div className="card soft">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <div className="muted">{t('funds.import.title')}</div>
            <div className="muted" style={{ fontSize: 12 }}>{t('funds.import.subtitle')}</div>
          </div>
          <div className="row" style={{ gap: 8, alignItems: 'center' }}>
            {importError && <span className="badge negative">{importError}</span>}
            {importSuccess && <span className="badge positive">{importSuccess}</span>}
          </div>
        </div>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap', marginTop: 8, alignItems: 'center' }}>
          <input
            className="input"
            type="file"
            accept="application/json"
            onChange={(e) => {
              setImportFile(e.target.files?.[0] || null)
              setImportError(null)
              setImportSuccess(null)
            }}
          />
          <button className="btn primary small" type="button" onClick={handleImportFunds} disabled={importLoading}>
            {importLoading ? t('funds.import.loading') : t('funds.import.button')}
          </button>
        </div>
      </div>
      )}
      {!readOnly && communityCode && (
        <FundEditor communityCode={communityCode} fund={activeFund ?? null} onSaved={onRefreshFunds} />
      )}
      {!fundError && funds.length > 0 ? (
        <div className="stack">
          <div className="row" style={{ flexWrap: 'wrap', gap: 8 }} role="tablist">
            {funds.map((f: any) => {
              const label = f.name || f.code
              const isActive = f.code === activeCode
              return (
                <button
                  key={f.code}
                  type="button"
                  className="btn secondary"
                  onClick={() => setActiveCode(f.code)}
                  role="tab"
                  aria-selected={isActive}
                  style={{
                    padding: '8px 12px',
                    background: isActive ? 'rgba(43,212,213,0.15)' : undefined,
                    borderColor: isActive ? 'rgba(43,212,213,0.5)' : undefined,
                  }}
                >
                  {label}
                </button>
              )
            })}
          </div>
          {activeFund && (
            <div className="stack">
              <FundDetails fund={activeFund} />
              <FundLedgerPanel communityId={communityId || communityCode} fund={activeFund} reloadKey={ledgerReload} />
              <div className="card soft">
                <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                  <div>
                    <div className="muted">{t('funds.invoices', 'Invoices')}</div>
                    <div className="muted" style={{ fontSize: 12 }}>{t('funds.linkHelp', 'Link vendor invoices to this fund')}</div>
                  </div>
                  <div className="row" style={{ gap: 8, alignItems: 'center' }}>
                    {invLoading && <div className="muted">{t('communities.loading', 'Loading...')}</div>}
                    {invError && <div className="badge negative">{invError}</div>}
                    {!invLoaded && (
                      <button
                        type="button"
                        className="btn secondary small"
                        onClick={() => fetchInvoices()}
                        disabled={invLoading}
                      >
                        {t('funds.loadInvoices', 'Link invoice to fund')}
                      </button>
                    )}
                    {invLoaded && (
                      <button
                        type="button"
                        className="btn ghost small"
                        onClick={() => fetchInvoices()}
                        disabled={invLoading}
                      >
                        {t('funds.reloadInvoices', 'Reload invoices')}
                      </button>
                    )}
                  </div>
                </div>
                <div className="stack" style={{ marginTop: 8 }}>
                  {!invLoaded && (
                    <div className="muted">{t('funds.loadInvoicesHint', 'Load invoices to link them to this fund.')}</div>
                  )}
                  {invLoaded && (
                    <>
                  {!readOnly && (
                  <div className="card soft" style={{ background: 'rgba(255,255,255,0.02)' }}>
                    <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                      <strong>{t('funds.addInvoice', 'Add invoice')}</strong>
                      <button
                        type="button"
                        className="btn ghost small"
                        onClick={() => setShowNewInvoice((v) => !v)}
                      >
                        {showNewInvoice ? t('funds.hideForm', 'Hide form') : t('funds.showForm', 'Show form')}
                      </button>
                    </div>
                    {showNewInvoice && (
                      <form className="row" style={{ gap: 8, flexWrap: 'wrap', marginTop: 8 }} onSubmit={handleCreateInvoice}>
                        <input
                          className="input"
                          style={{ minWidth: 160 }}
                          placeholder={t('funds.vendor', 'Vendor')}
                          value={newInv.vendorName}
                          onChange={(e) => setNewInv((s) => ({ ...s, vendorName: e.target.value }))}
                          required
                        />
                        <input
                          className="input"
                          style={{ minWidth: 140 }}
                          placeholder={t('funds.number', 'Number')}
                          value={newInv.number}
                          onChange={(e) => setNewInv((s) => ({ ...s, number: e.target.value }))}
                          required
                        />
                        <input
                          className="input"
                          style={{ width: 120 }}
                          type="number"
                          step="0.01"
                          placeholder={t('funds.gross', 'Gross')}
                          value={newInv.gross}
                          onChange={(e) => setNewInv((s) => ({ ...s, gross: e.target.value }))}
                        />
                        <input
                          className="input"
                          style={{ width: 100 }}
                          placeholder={t('funds.currency', 'Currency')}
                          value={newInv.currency}
                          onChange={(e) => setNewInv((s) => ({ ...s, currency: e.target.value }))}
                        />
                        <input
                          className="input"
                          style={{ width: 160 }}
                          type="date"
                          value={newInv.issueDate}
                          onChange={(e) => setNewInv((s) => ({ ...s, issueDate: e.target.value }))}
                        />
                        <button className="btn primary small" type="submit" disabled={creating}>
                          {t('funds.saveInvoice', 'Save invoice')}
                        </button>
                      </form>
                    )}
                  </div>
                  )}

                  {linkedInvoiceMap.size === 0 && (
                    <div className="muted">{t('funds.noLinkedInvoices', 'No linked invoices')}</div>
                  )}
                  {Array.from(linkedInvoiceMap.entries()).map(([invId, links]) => {
                    const inv = invoices.find((x) => x.id === invId)
                    return (
                      <div
                        key={invId}
                        className="row"
                        style={{ justifyContent: 'space-between', borderBottom: '1px solid var(--border)', padding: '6px 0' }}
                      >
                        <div>
                          <strong>{inv?.number || invId}</strong>{' '}
                          {inv?.vendor?.name && <span className="muted">• {inv.vendor.name}</span>}{' '}
                          {inv?.gross != null && (
                            <span className="muted">
                              • {inv.gross} {inv.currency || 'RON'}
                            </span>
                          )}
                          <div className="muted" style={{ fontSize: 12 }}>
                            {links.map((l, idx) => (
                              <span key={`${invId}-${l.portionKey ?? 'default'}-${idx}`} style={{ marginRight: 8 }}>
                                {t('funds.linkedPortion', 'Portion')}: {l.amount ?? inv?.gross ?? ''}{' '}
                                {!readOnly && (
                                <button
                                  className="btn ghost small"
                                  style={{ padding: '4px 8px' }}
                                  onClick={() => handleUnlink(invId, l.portionKey)}
                                  disabled={linking}
                                >
                                  {t('funds.unlink', 'Unlink')}
                                </button>
                                )}
                              </span>
                            ))}
                          </div>
                        </div>
                      </div>
                    )
                  })}

                {!readOnly && (
                <form
                  className="row"
                  style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}
                  onSubmit={handleLink}
                >
                  <select
                    className="input"
                    style={{
                      minWidth: 220,
                      color: 'var(--text)',
                      background: 'var(--surface)',
                      borderColor: 'var(--border)',
                    }}
                    value={linkInvoiceId}
                    onChange={(e) => setLinkInvoiceId(e.target.value)}
                  >
                    <option value="">{t('funds.selectInvoice', 'Select invoice')}</option>
                    {availableInvoices.map((inv) => {
                        const links = linkedInvoiceMap.get(inv.id) || []
                        const linkedSum = links.reduce((s, l) => s + Number(l.amount ?? 0), 0)
                        const gross = inv.gross != null ? Number(inv.gross) : null
                        const remaining = gross != null ? Math.max(gross - linkedSum, 0) : null
                        return (
                          <option key={inv.id} value={inv.id}>
                            {inv.number || inv.id} {inv.vendor?.name ? `• ${inv.vendor.name}` : ''}{' '}
                            {inv.gross != null ? `• ${inv.gross} ${inv.currency || 'RON'}` : ''}
                            {remaining != null ? ` • ${t('funds.remaining', 'Remaining')}: ${remaining.toFixed(2)}` : ''}
                          </option>
                        )
                      })}
                      {availableInvoices.length === 0 && (
                        <option value="" disabled>
                          {t('funds.noAvailableInvoices', 'No invoices available')}
                        </option>
                      )}
                    </select>
                    <input
                      className="input"
                      style={{ width: 120 }}
                      type="number"
                      step="0.01"
                      placeholder={t('funds.amount', 'Amount')}
                      value={linkAmount}
                      onChange={(e) => setLinkAmount(e.target.value)}
                    />
                    <input
                      className="input"
                      style={{ width: 140 }}
                      type="text"
                      placeholder={t('funds.portion', 'Portion key')}
                      value={linkPortionKey}
                      onChange={(e) => setLinkPortionKey(e.target.value)}
                    />
                    <button className="btn primary small" type="submit" disabled={!linkInvoiceId || linking}>
                      {t('funds.linkInvoice', 'Link invoice')}
                    </button>
                  </form>
                  )}
                    </>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="card soft">
          <div className="muted">{t('funds.label')}</div>
          <p className="muted">{t('funds.loadPrompt')}</p>
        </div>
      )}
    </div>
  )
}
