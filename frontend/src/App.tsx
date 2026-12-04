import React from 'react'
// Root app wiring auth + i18n + role-based dashboards.
// The shell handles language switching, role switching, and the login surface.
import { AuthProvider, useAuth } from './hooks/useAuth'
import { CommunityExplorer } from './components/CommunityExplorer'
import { I18nProvider, useI18n } from './i18n/useI18n'
import { useMetadata, labelOf } from './hooks/useMetadata'
import { SystemAdminPanel } from './components/SystemAdminPanel'
import { CommunityAdminDashboard, type CommunityAdminTabKey } from './components/community-admin/CommunityAdminDashboard'
import { BillingEntityResponsibleDashboard } from './components/BillingEntityResponsibleDashboard'
import { MyMeterReadings } from './components/meters/MyMeterReadings'
import { PushPrompt } from './components/PushPrompt'
import { API_BASE } from './api/client'
import '@fontsource-variable/inter'
import './styles/index.css'

type ScopePayload = {
  communities: Array<{ id: string; code: string; name: string }>
  billingEntities: Array<{ id: string; code?: string | null; name?: string | null; communityId?: string | null }>
}

let scopesCache: ScopePayload | null = null
let scopesPromise: Promise<ScopePayload> | null = null

async function fetchScopes(api: { get: <T>(path: string) => Promise<T> }) {
  if (scopesCache) return scopesCache
  if (scopesPromise) return scopesPromise
  scopesPromise = api
    .get<ScopePayload>('/communities/scopes')
    .then((data) => {
      scopesCache = data
      return data
    })
    .catch((err) => {
      scopesPromise = null
      throw err
    })
  return scopesPromise
}

function LangSwitch() {
  const { lang, setLang } = useI18n()
  // Very simple language toggle; persists via i18n context.
  return (
    <div className="seg" role="group" aria-label="Language">
      {(['en', 'ro'] as const).map((l) => (
        <button
          key={l}
          className={`seg-btn${lang === l ? ' active' : ''}`}
          type="button"
          aria-pressed={lang === l}
          onClick={() => setLang(l)}
        >
          {l.toUpperCase()}
        </button>
      ))}
    </div>
  )
}

function ProfileMenu({
  email,
  canOpenNotifications,
  onOpenNotifications,
  onLogout,
}: {
  email?: string | null
  canOpenNotifications: boolean
  onOpenNotifications: () => void
  onLogout: () => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = React.useState(false)
  const containerRef = React.useRef<HTMLDivElement | null>(null)

  React.useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (!containerRef.current) return
      if (!containerRef.current.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
    }
  }, [])

  return (
    <div ref={containerRef} style={{ position: 'relative' }}>
      <button className="btn secondary" type="button" onClick={() => setOpen((prev) => !prev)}>
        {t('app.profile') || 'Profile'}
      </button>
      {open ? (
        <div
          className="card soft"
          style={{
            position: 'absolute',
            right: 0,
            top: 'calc(100% + 8px)',
            minWidth: 220,
            zIndex: 40,
          }}
        >
          <div className="stack" style={{ gap: 10 }}>
            <div>
              <div className="muted" style={{ fontSize: 15 }}>
                {t('auth.emailLabel')}
              </div>
              <div className="badge" style={{ marginTop: 6 }}>
                {email || '-'}
              </div>
            </div>
            <PushPrompt variant="menu" />
            <button
              className="btn secondary"
              type="button"
              onClick={() => {
                onOpenNotifications()
                setOpen(false)
              }}
              disabled={!canOpenNotifications}
              title={!canOpenNotifications ? 'Available in community admin scope' : undefined}
            >
              {t('notifications.prefsTitle') || 'Notification settings'}
            </button>
            <button
              className="btn secondary"
              type="button"
              onClick={() => {
                onLogout()
                setOpen(false)
              }}
            >
              {t('app.logout')}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function AppShell() {
  const { t } = useI18n()
  const { user, status, logout, roles, activeRole, setActiveRole, api } = useAuth()
  const params = React.useMemo(() => new URLSearchParams(window.location.search), [])
  const devCommunity = params.get('community')
  const uiVersion = (import.meta as any)?.env?.VITE_APP_VERSION as string | undefined
  const [apiVersion, setApiVersion] = React.useState<string | null>(null)
  const [adminTabRequest, setAdminTabRequest] = React.useState<CommunityAdminTabKey | null>(null)
  const [communityNames, setCommunityNames] = React.useState<Record<string, string>>({})
  const [beNames, setBeNames] = React.useState<Record<string, string>>({})
  const [accessibleCommunities, setAccessibleCommunities] = React.useState<Array<{ id: string; code: string; name: string }>>([])
  const apiBase = React.useMemo(() => API_BASE.replace(/\/$/, ''), [])
  const roleKey = user ? activeRole?.role || 'member' : 'signed-out'
  const versionLoadRef = React.useRef(false)
  const scopeLoadRef = React.useRef<string | null>(null)

  React.useEffect(() => {
    if (versionLoadRef.current) return
    versionLoadRef.current = true
    let active = true
    async function loadVersion() {
      try {
        const res = await fetch(`${apiBase}/healthz`)
        if (!res.ok) return
        const data = await res.json()
        if (active && typeof data?.version === 'string' && data.version) {
          setApiVersion(data.version)
        }
      } catch {
        if (active) setApiVersion(null)
      }
    }
    void loadVersion()
    return () => {
      active = false
    }
  }, [apiBase])

  React.useEffect(() => {
    if (typeof window === 'undefined') return
    const url = new URL(window.location.href)
    const before = url.toString()
    url.searchParams.delete('invite')
    url.searchParams.delete('inviteToken')
    url.searchParams.delete('token')
    const after = url.toString()
    if (before !== after) {
      window.history.replaceState({}, document.title, after)
    }
  }, [])

  React.useEffect(() => {
    if (typeof document === 'undefined') return
    document.body.dataset.role = roleKey
  }, [roleKey])

  React.useEffect(() => {
    if (!user) {
      setCommunityNames({})
      setBeNames({})
      setAccessibleCommunities([])
      scopeLoadRef.current = null
      return
    }
    const scopeKey = `${user.id || ''}:${roles.length}`
    const hasScopes = accessibleCommunities.length > 0 || Object.keys(communityNames).length > 0
    if (scopeLoadRef.current === scopeKey && hasScopes) return
    let mounted = true
    async function loadScopeNames() {
      try {
        const scopeData = await fetchScopes(api)
        if (!mounted) return
        const communityMap: Record<string, string> = {}
        const communities = scopeData?.communities ?? []
        const billingEntities = scopeData?.billingEntities ?? []
        setAccessibleCommunities(communities)
        communities.forEach((c) => {
          const label = c.name || c.code || c.id
          communityMap[c.id] = label
          if (c.code) {
            communityMap[c.code] = label
          }
        })
        if (mounted) {
          setCommunityNames(communityMap)
          setBeNames(() => {
            const next: Record<string, string> = {}
            billingEntities.forEach((be) => {
              if (!be?.id) return
              const communityLabel = communityMap[be.communityId ?? ''] || (be.communityId ?? '')
              const beLabel = be.name || be.code || be.id
              const fullLabel = [communityLabel, beLabel].filter((val) => val != null && val !== '').join(' · ')
              next[be.id] = fullLabel
              if (be.code) {
                next[be.code] = fullLabel
              }
            })
            return next
          })
          scopeLoadRef.current = scopeKey
        }
      } catch {
        if (mounted) {
          setCommunityNames({})
          setBeNames({})
          setAccessibleCommunities([])
        }
        scopeLoadRef.current = null
      }
    }
    loadScopeNames()
    return () => {
      mounted = false
    }
  }, [api, user?.id, roles.length])

  const handleLogout = React.useCallback(() => {
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href)
      url.searchParams.delete('invite')
      url.searchParams.delete('inviteToken')
      url.searchParams.delete('token')
      window.history.replaceState({}, document.title, url.toString())
    }
    logout()
  }, [logout])

  const handleOpenNotifications = React.useCallback(() => {
    if (activeRole?.role !== 'COMMUNITY_ADMIN') return
    setAdminTabRequest('notifications')
  }, [activeRole?.role])

  const handleCommunityConfigLoaded = React.useCallback(
    (community: { id?: string; code?: string; name?: string } | null, billingEntities: any[]) => {
      if (!community) return
      const communityLabel = communityNames[community.id ?? ''] || community.name || community.code || community.id || ''
      if (!communityLabel) return
      if (!Array.isArray(billingEntities) || billingEntities.length === 0) return
      setBeNames((prev) => {
        const next = { ...prev }
        billingEntities.forEach((be) => {
          if (be?.id) {
            const beLabel = be.name || be.code || be.id
            next[be.id] = [communityLabel, beLabel].filter((val) => val != null && val !== '').join(' · ')
          }
        })
        return next
      })
    },
    [communityNames],
  )

  return (
    <div className="app-shell" data-role={roleKey}>
      <header className="hero">
        <a
          className="brand"
          href={typeof window !== 'undefined' ? window.location.pathname : '/'}
          aria-label="VICUSIA"
          title={[uiVersion && `${t('app.versionUi')}: ${uiVersion}`, apiVersion && `${t('app.versionApi')}: ${apiVersion}`].filter(Boolean).join(' · ') || undefined}
        >
          <img className="brand-symbol" src="/brand/vicusia-symbol.png" alt="" />
          <img className="brand-wordmark" src="/brand/vicusia-wordmark.png" alt="VICUSIA" />
        </a>
        <div className="hero-context">
          {user ? (
            <RolePicker
              roles={roles}
              activeRole={activeRole}
              onChange={setActiveRole}
              communityNames={communityNames}
              beNames={beNames}
              accessibleCommunities={accessibleCommunities}
            />
          ) : (
            <span className="muted" style={{ fontSize: 16 }}>{status === 'loading' ? t('status.connecting') : t('status.signedOut')}</span>
          )}
        </div>
        <div className="hero-actions">
          <LangSwitch />
          {user ? (
            <ProfileMenu
              email={user.email}
              canOpenNotifications={activeRole?.role === 'COMMUNITY_ADMIN'}
              onOpenNotifications={handleOpenNotifications}
              onLogout={handleLogout}
            />
          ) : null}
        </div>
      </header>

      <main className="app-main">
      {devCommunity && activeRole?.role === 'BILLING_ENTITY_USER' ? (
        <div className="page-solo">
          <MyMeterReadings communityId={devCommunity} />
          <BillingEntityResponsibleDashboard />
        </div>
      ) : devCommunity ? (
        <CommunityAdminDashboard
          forceCommunityId={devCommunity}
          requestedTab={adminTabRequest}
          onTabRequestHandled={() => setAdminTabRequest(null)}
          communitiesOverride={accessibleCommunities}
          onCommunityConfigLoaded={handleCommunityConfigLoaded}
          viewerRole={activeRole?.role}
        />
      ) : user ? (
        activeRole?.role === 'SYSTEM_ADMIN' ? (
          <div className="page-solo"><SystemAdminPanel /></div>
        ) : activeRole?.role === 'COMMUNITY_ADMIN' ||
          activeRole?.role === 'CENSOR' ||
          activeRole?.role === 'EXECUTIVE_COMITEE_MEMBER' ? (
          <CommunityAdminDashboard
            requestedTab={adminTabRequest}
            onTabRequestHandled={() => setAdminTabRequest(null)}
            communitiesOverride={accessibleCommunities}
            onCommunityConfigLoaded={handleCommunityConfigLoaded}
            viewerRole={activeRole?.role}
          />
        ) : activeRole?.role === 'BILLING_ENTITY_USER' ? (
          <div className="page-solo"><BillingEntityResponsibleDashboard /></div>
        ) : (
          <div className="page-solo"><CommunityExplorer /></div>
        )
      ) : (
        <div className="page-solo" style={{ alignItems: 'center', justifyContent: 'center', flex: 1 }}>
          <AuthCard />
        </div>
      )}
      </main>
    </div>
  )
}

function RolePicker({
  roles,
  activeRole,
  onChange,
  communityNames,
  beNames,
  accessibleCommunities,
}: {
  roles: { role: string; scopeType: string; scopeId?: string | null }[]
  activeRole?: { role: string; scopeType: string; scopeId?: string | null } | null
  onChange: (r: { role: string; scopeType: string; scopeId?: string | null }) => void
  communityNames: Record<string, string>
  beNames: Record<string, string>
  accessibleCommunities: Array<{ id: string; code: string; name: string }>
}) {
  const { t } = useI18n()
  const meta = useMetadata()
  // Prefer a localized i18n label, else fall back to the backend role registry.
  const roleLabel = (role: string) => {
    const key = `role.${role}`
    const localized = t(key as any)
    return localized && localized !== key ? localized : labelOf(meta?.roles, role)
  }
  const communityIndex = React.useMemo(() => {
    const map: Record<string, string> = { ...communityNames }
    accessibleCommunities.forEach((c) => {
      const label = c.name || c.code || c.id
      const keys = [c.id, c.code, c.id?.toUpperCase(), c.code?.toUpperCase()].filter(Boolean) as string[]
      keys.forEach((key) => {
        if (!map[key]) map[key] = label
      })
    })
    return map
  }, [accessibleCommunities, communityNames])
  function resolveScopeName(scopeType?: string | null, scopeId?: string | null) {
    if (!scopeId) return null
    if (scopeType === 'COMMUNITY') {
      const normalized = scopeId.trim()
      const direct = communityIndex[normalized] || communityIndex[normalized.toUpperCase()]
      if (direct) return direct
      const match = accessibleCommunities.find((c) => c.id === scopeId || c.code === scopeId)
      if (match) return match.name || match.code || match.id
      return scopeId
    }
    if (scopeType === 'BILLING_ENTITY') return beNames[scopeId] || scopeId
    return scopeId
  }
  const options = roles.map((r, idx) => {
    const scopeName = resolveScopeName(r.scopeType, r.scopeId)
    const label = [roleLabel(r.role), scopeName].filter((val) => val != null && val !== '').join(' · ')
    return { label, value: `${label}__${idx}`, role: r }
  })
  const activeLabel =
    activeRole &&
    [roleLabel(activeRole.role), resolveScopeName(activeRole.scopeType, activeRole.scopeId)]
      .filter((val) => val != null && val !== '')
      .join(' · ')
  const [open, setOpen] = React.useState(false)
  const containerRef = React.useRef<HTMLDivElement | null>(null)

  React.useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (!containerRef.current) return
      if (!containerRef.current.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
    }
  }, [])

  // Bail out only after every hook has run — an early return above would change the
  // hook count between renders (users with no roles vs. roles loaded in).
  if (!roles.length) return null

  const displayLabel = activeLabel || options[0]?.label || ''
  return (
    <div className="row" style={{ gap: 6, minWidth: 0 }}>
      <div className="scope-picker" ref={containerRef} style={{ minWidth: 0 }}>
        <button
          className="scope-trigger"
          type="button"
          title={`${displayLabel} · ${t('app.change') || 'Change'}`}
          aria-haspopup="listbox"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
        >
          <span className="scope-trigger-label">{displayLabel}</span>
          <span aria-hidden="true" className="scope-trigger-chevron">⌄</span>
        </button>
        {open && options.length ? (
          <div className="scope-drawer-overlay" role="dialog" aria-label={t('app.scope')}>
            <div className="scope-drawer-panel">
              <div className="scope-drawer-header">
                <span>{t('app.scope')}</span>
                <button className="btn secondary scope-drawer-close" type="button" onClick={() => setOpen(false)}>
                  ✕
                </button>
              </div>
              <div className="scope-drawer" role="listbox">
                {options.map((opt) => {
                  const isActive =
                    activeRole?.role === opt.role.role &&
                    activeRole?.scopeType === opt.role.scopeType &&
                    activeRole?.scopeId === opt.role.scopeId
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      className="scope-drawer-option"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        onChange(opt.role)
                        setOpen(false)
                      }}
                      style={{
                        background: isActive ? 'var(--accent-soft)' : undefined,
                        borderColor: isActive ? 'var(--accent-border)' : undefined,
                      }}
                    >
                      {opt.label}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}

function AuthCard() {
  const { t: rawT } = useI18n()
  const t = (k: string, d = '') => { const v = rawT(k as any); return v && v !== k ? v : d }
  const { loginWithPassword, registerWithPassword, getInviteSummary, error, status } = useAuth()
  const [email, setEmail] = React.useState('')
  const [password, setPassword] = React.useState('')
  const [name, setName] = React.useState('')
  const [working, setWorking] = React.useState(false)
  const [formError, setFormError] = React.useState<string | null>(null)
  const [inviteSummary, setInviteSummary] = React.useState<any | null>(null)
  const [inviteError, setInviteError] = React.useState<string | null>(null)
  const [inviteLoading, setInviteLoading] = React.useState(false)

  const inviteToken = React.useMemo(() => {
    const search = new URLSearchParams(window.location.search)
    return search.get('invite') || search.get('inviteToken') || search.get('token')
  }, [])
  const canRegister = Boolean(inviteToken)
  const resetToken = React.useMemo(() => new URLSearchParams(window.location.search).get('reset'), [])
  const [mode, setMode] = React.useState<'login' | 'forgot'>('login')
  const [notice, setNotice] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!inviteToken) return
    setInviteLoading(true)
    getInviteSummary(inviteToken)
      .then((data: any) => {
        setInviteSummary(data)
        if (data?.email && !email) setEmail(data.email)
      })
      .catch((err: any) => {
        setInviteError(err?.message || t('auth.invite.loadError'))
      })
      .finally(() => setInviteLoading(false))
  }, [getInviteSummary, inviteToken])

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setWorking(true)
    setFormError(null)
    try {
      await loginWithPassword({ email, password, inviteToken })
    } catch (err: any) {
      setFormError(err?.message || t('common.error'))
    } finally {
      setWorking(false)
    }
  }

  async function handleRegister(e: React.FormEvent) {
    e.preventDefault()
    setWorking(true)
    setFormError(null)
    try {
      if (!canRegister) {
        setFormError(t('auth.invite.required'))
        return
      }
      await registerWithPassword({ email, password, name: name || undefined, inviteToken })
    } catch (err: any) {
      setFormError(err?.message || t('common.error'))
    } finally {
      setWorking(false)
    }
  }

  async function handleForgot(e: React.FormEvent) {
    e.preventDefault()
    setWorking(true)
    setFormError(null)
    setNotice(null)
    try {
      await fetch(`${API_BASE}/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      })
      setNotice(t('reset.forgotNotice', 'Dacă există un cont cu acest email, ți-am trimis un link de resetare. Verifică-ți inbox-ul (și folderul Spam).'))
    } catch {
      setFormError(t('reset.sendError', 'Nu am putut trimite emailul. Încearcă din nou.'))
    } finally {
      setWorking(false)
    }
  }

  async function handleReset(e: React.FormEvent) {
    e.preventDefault()
    setWorking(true)
    setFormError(null)
    setNotice(null)
    try {
      const res = await fetch(`${API_BASE}/auth/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: resetToken, password }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(data?.message || 'Link de resetare invalid sau expirat')
      }
      setNotice(t('reset.success', 'Parola a fost schimbată cu succes. Te poți autentifica acum.'))
    } catch (err: any) {
      setFormError(err?.message || 'Eroare la resetarea parolei')
    } finally {
      setWorking(false)
    }
  }

  const linkBtnStyle: React.CSSProperties = {
    background: 'none',
    border: 'none',
    padding: 0,
    color: 'var(--accent, #2563eb)',
    cursor: 'pointer',
    textDecoration: 'underline',
    fontSize: 16,
    textAlign: 'left',
  }

  if (resetToken) {
    const done = Boolean(notice) && !formError
    return (
      <div className="grid two">
        <div className="card">
          <h2>{t('reset.title', 'Resetare parolă')}</h2>
          <p className="muted">{t('reset.subtitle', 'Setează o parolă nouă pentru contul tău.')}</p>
          {done ? (
            <div className="stack" style={{ gap: 12 }}>
              <div className="badge">{notice}</div>
              <a className="btn" href="/">{t('reset.goToSignIn', 'Mergi la autentificare')}</a>
            </div>
          ) : (
            <form className="stack" onSubmit={handleReset}>
              <label className="label">
                <span>{t('reset.newPassword', 'Parolă nouă')}</span>
                <span className="muted">Minim 6 caractere.</span>
              </label>
              <input
                className="input"
                type="password"
                value={password}
                required
                minLength={6}
                placeholder="••••••••"
                onChange={(e) => setPassword(e.target.value)}
              />
              <button className="btn" type="submit" disabled={working}>
                {working ? t('reset.saving', 'Se salvează…') : t('reset.changePassword', 'Schimbă parola')}
              </button>
              {formError && <div className="badge negative">{formError}</div>}
            </form>
          )}
        </div>
        <div />
      </div>
    )
  }

  if (canRegister) {
    return (
      <div className="card">
        <h3>{t('auth.invite.title')}</h3>
        <p className="muted">{t('auth.invite.note')}</p>
        {inviteLoading && <div className="muted">{t('auth.invite.loading')}</div>}
        {inviteError && <div className="badge negative">{inviteError}</div>}
        {inviteSummary && (
          <div className="stack" style={{ gap: 6 }}>
            <div>
              <span className="muted">{t('auth.invite.email')}</span>
              <div>{inviteSummary.email || t('auth.invite.noEmail')}</div>
            </div>
            <div>
              <span className="muted">{t('auth.invite.role')}</span>
              <div>{inviteSummary.role}</div>
            </div>
            <div>
              <span className="muted">{t('auth.invite.scope')}</span>
              <div>
                {inviteSummary.scopeType}
                {inviteSummary.scopeId ? ` · ${inviteSummary.scopeId}` : ''}
              </div>
            </div>
            </div>
          )}
        <form className="stack" onSubmit={handleRegister} style={{ marginTop: 12 }}>
          <label className="label">
            <span>{t('auth.emailLabel')}</span>
            <span className="muted">{t('auth.emailNote')}</span>
          </label>
          <input
            className="input"
            type="email"
            value={email}
            required
            readOnly={Boolean(inviteSummary?.email)}
            placeholder={t('auth.emailPlaceholder')}
            onChange={(e) => setEmail(e.target.value)}
          />
          <label className="label">
            <span>{t('auth.passwordLabel')}</span>
            <span className="muted">{t('auth.passwordNote')}</span>
          </label>
          <input
            className="input"
            type="password"
            value={password}
            required
            placeholder={t('auth.passwordPlaceholder')}
            onChange={(e) => setPassword(e.target.value)}
          />
          <label className="label">
            <span>{t('auth.nameLabel')}</span>
            <span className="muted">{t('auth.nameNote')}</span>
          </label>
          <input
            className="input"
            value={name}
            placeholder={t('auth.namePlaceholder')}
            onChange={(e) => setName(e.target.value)}
          />
          <button className="btn" type="submit" disabled={working || status === 'loading'}>
            {working || status === 'loading' ? t('auth.working') : t('auth.registerCta')}
          </button>
          {(formError || error) && (
            <div className="badge negative">
              {t('common.error')}: {formError || error}
            </div>
          )}
        </form>
      </div>
    )
  }

  if (mode === 'forgot') {
    return (
      <div className="grid two">
        <div className="card">
          <h2>{t('reset.title', 'Resetare parolă')}</h2>
          <p className="muted">{t('reset.forgotSubtitle', 'Introdu emailul contului și îți trimitem un link de resetare.')}</p>
          <form className="stack" onSubmit={handleForgot}>
            <label className="label">
              <span>{t('auth.emailLabel')}</span>
            </label>
            <input
              className="input"
              type="email"
              value={email}
              required
              placeholder={t('auth.emailPlaceholder')}
              onChange={(e) => setEmail(e.target.value)}
            />
            <button className="btn" type="submit" disabled={working}>
              {working ? t('reset.sending', 'Se trimite…') : t('reset.sendLink', 'Trimite linkul de resetare')}
            </button>
            {notice && <div className="badge">{notice}</div>}
            {formError && <div className="badge negative">{formError}</div>}
            <button
              type="button"
              style={linkBtnStyle}
              onClick={() => {
                setMode('login')
                setNotice(null)
                setFormError(null)
              }}
            >
              {t('reset.backToSignIn', '← Înapoi la autentificare')}
            </button>
          </form>
        </div>
        <div />
      </div>
    )
  }

  return (
    <div className="grid two">
      <div className="card">
        <h2>{t('auth.title')}</h2>
        <p className="muted">{t('auth.subtitle')}</p>
        <form className="stack" onSubmit={handleSubmit}>
          <label className="label">
            <span>{t('auth.emailLabel')}</span>
          </label>
          <input
            className="input"
            type="email"
            value={email}
            required
            readOnly={Boolean(inviteSummary?.email)}
            placeholder={t('auth.emailPlaceholder')}
            onChange={(e) => setEmail(e.target.value)}
          />
          <label className="label">
            <span>{t('auth.passwordLabel')}</span>
            <span className="muted">{t('auth.passwordNote')}</span>
          </label>
          <input
            className="input"
            type="password"
            value={password}
            required
            placeholder={t('auth.passwordPlaceholder')}
            onChange={(e) => setPassword(e.target.value)}
          />
          <button className="btn" type="submit" disabled={working || status === 'loading'}>
            {working || status === 'loading' ? t('auth.working') : t('auth.loginCta')}
          </button>
          {(formError || error) && (
            <div className="badge negative">
              {t('common.error')}: {formError || error}
            </div>
          )}
          <button
            type="button"
            style={linkBtnStyle}
            onClick={() => {
              setMode('forgot')
              setFormError(null)
              setPassword('')
            }}
          >
            Ai uitat parola?
          </button>
        </form>
      </div>
      <div />
    </div>
  )
}

export default function App() {
  return (
    <I18nProvider>
      <AuthProvider>
        <AppShell />
      </AuthProvider>
    </I18nProvider>
  )
}
