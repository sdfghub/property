import React from 'react'
import { useAuth } from '../../hooks/useAuth'
import { useI18n } from '../../i18n/useI18n'
import type { Community } from '../../api/types'
import { API_BASE } from '../../api/client'
import { CommunityUsersPanel } from '../CommunityUsersPanel'
import { CommunityExpensesPanel } from '../CommunityExpensesPanel'
import { CommunityMetersPanel } from '../CommunityMetersPanel'
import { PeriodAdmin } from '../PeriodAdmin'
import { OverviewTab } from './OverviewTab'
import { CommandFinanceDashboard } from './CommandFinanceDashboard'
import { ConfigTab } from './ConfigTab'
import { FundsTab } from './FundsTab'
import { EventsTab } from './EventsTab'
import { PollsTab } from './PollsTab'
import { NotificationsTab } from './NotificationsTab'
import { CommunicationsTab } from './CommunicationsTab'
import { InventoryTab } from './InventoryTab'
import { ServicesTab } from './ServicesTab'
import { RequestsTab } from './RequestsTab'
import { IncidentsTab } from './IncidentsTab'
import { ProblemsTab } from './ProblemsTab'
import { TodayHome } from './TodayHome'
import { CloseWizard } from './CloseWizard'
import { PeriodSettingsPanel } from './PeriodSettingsPanel'
import { DebtorsPanel } from '../money/DebtorsPanel'
import { InvoicesStatusTable } from '../money/InvoicesStatusTable'
import { CashRegisterPanel } from '../money/CashRegisterPanel'
import { VendorSummaryTable } from '../money/VendorSummaryTable'
import { AvizierPanel } from './AvizierPanel'
import { AssociationInfoPanel } from './AssociationInfoPanel'
import { PenaltyReviewPanel } from './PenaltyReviewPanel'
import { PenaltyLedgerPanel } from './PenaltyLedgerPanel'
import { CommitteeDecisionsPanel } from './CommitteeDecisionsPanel'
import { CorrectionsPanel } from './CorrectionsPanel'
import { IntakePanel } from './intake/IntakePanel'
import { GovernancePanel } from './GovernancePanel'
import { CollectionRatePanel } from './CollectionRatePanel'
import { CashHistoryPanel } from './CashHistoryPanel'
import { RiskPanel } from './RiskPanel'
import { ForecastPanel } from './ForecastPanel'
import { BudgetPanel } from './BudgetPanel'
import { PeriodProvider, usePeriod } from '../../contexts/PeriodContext'
import { PeriodSelectorBar } from './PeriodSelectorBar'

// One leaf group of the sidebar. `section` = big category; `parent` = an extra folding level inside it
// (Operațiuni → Procese → Închiderea lunii); `flat` groups show their items without a header of their own.
// `alias` items are shortcuts (Acasă → Buget): the page's own place is where it appears without `alias`.
type NavGroup = {
  label: string; section?: string; sectionLabel?: string; parent?: string; flat?: boolean
  items: Array<{ key: CommunityAdminTabKey; label: string; alias?: boolean }>
}

export type CommunityAdminTabKey =
  | 'today'
  | 'close'
  | 'association'
  | 'avizier'
  | 'penalties'
  | 'penaltyLedger'
  | 'debtors'
  | 'vendors'
  | 'cashRegister'
  | 'overview'
  | 'commandFinance'
  | 'config'
  | 'meters'
  | 'expenses'
  | 'funds'
  | 'events'
  | 'polls'
  | 'communications'
  | 'inventory'
  | 'services'
  | 'requests'
  | 'incidents'
  | 'notifications'
  | 'decisions'
  | 'resolutions'
  | 'clients'
  | 'roi'
  | 'problems'
  | 'proposals'
  | 'changes'
  | 'buildingGuide'
  | 'usefulContacts'
  | 'compliance'
  | 'corrections'
  | 'intake'
  | 'governance'
  | 'payments'
  | 'statements'
  | 'users'
  | 'health'
  | 'periodFocus'
  | 'periodSettings'
  | 'collectionRate'
  | 'cashHistory'
  | 'riskExposure'
  | 'forecast'
  | 'budget'

type Props = {
  forceCommunityId?: string
  requestedTab?: CommunityAdminTabKey | null
  onTabRequestHandled?: () => void
  communitiesOverride?: Community[]
  onCommunityConfigLoaded?: (community: { id?: string; code?: string; name?: string } | null, billingEntities: any[]) => void
  /** Viewer's active role — restricts the nav for oversight roles (CENSOR / committee). Defaults to full admin. */
  viewerRole?: string
}

// Which tabs each role may see. Oversight roles get a read-focused subset; the admin-centric
// "today" home is excluded (they land on a role-appropriate page instead).
const OVERSIGHT_TABS: Record<string, CommunityAdminTabKey[]> = {
  CENSOR: ['today', 'close', 'association', 'periodSettings', 'avizier', 'penalties', 'penaltyLedger', 'funds', 'debtors', 'collectionRate', 'cashHistory', 'riskExposure', 'forecast', 'budget', 'vendors', 'cashRegister', 'clients', 'resolutions', 'decisions', 'roi', 'compliance', 'buildingGuide', 'usefulContacts', 'services', 'incidents', 'problems', 'changes'],
  EXECUTIVE_COMITEE_MEMBER: ['today', 'close', 'association', 'periodSettings', 'avizier', 'penalties', 'penaltyLedger', 'funds', 'debtors', 'collectionRate', 'cashHistory', 'riskExposure', 'forecast', 'budget', 'vendors', 'cashRegister', 'clients', 'resolutions', 'decisions', 'roi', 'compliance', 'buildingGuide', 'usefulContacts', 'problems', 'changes', 'proposals', 'communications', 'polls', 'events', 'inventory', 'services', 'incidents', 'requests', 'notifications'],
}
function tabAllowedFor(key: CommunityAdminTabKey, viewerRole?: string): boolean {
  const allow = viewerRole ? OVERSIGHT_TABS[viewerRole] : undefined
  return allow ? allow.includes(key) : true
}
function defaultTabFor(_viewerRole?: string): CommunityAdminTabKey {
  return 'today' // every role lands on a role-aware Today home
}

// Pages placed in the menu but not built yet: an empty card saying what they will hold.
const SOON_TABS: Partial<Record<CommunityAdminTabKey, string>> = {
  resolutions: 'legal.resolutionsSoon',
  compliance: 'legal.complianceSoon',
  roi: 'legal.roiSoon',
  clients: 'ops.clientsSoon',
  buildingGuide: 'community.buildingGuideSoon',
  usefulContacts: 'community.usefulContactsSoon',
  changes: 'ops.changesSoon',
  proposals: 'community.proposalsSoon',
}

// Which per-community feature flag gates each tab (tabs without an entry are always available).
const FEATURE_BY_TAB: Partial<Record<CommunityAdminTabKey, string>> = {
  funds: 'funds',
  meters: 'meters',
  communications: 'announcements',
  polls: 'polls',
  events: 'events',
  inventory: 'inventory',
  services: 'services',
  requests: 'tickets',
  incidents: 'tickets',
  notifications: 'notifications',
  // decisions: always in the menu (Guvernanță); with `committee` off the page says how to turn it on
  intake: 'aiIntake',
}
function featureAllowsTab(key: CommunityAdminTabKey, features?: Record<string, boolean> | null): boolean {
  const flag = FEATURE_BY_TAB[key]
  return !flag || !features || features[flag] !== false
}

export function CommunityAdminDashboard({
  forceCommunityId,
  requestedTab,
  onTabRequestHandled,
  communitiesOverride,
  onCommunityConfigLoaded,
  viewerRole,
}: Props) {
  const { api, activeRole } = useAuth()
  const { t } = useI18n()
  // Oversight roles (cenzor / committee) see the panels read-only: no write controls rendered.
  const readOnly = viewerRole === 'CENSOR' || viewerRole === 'EXECUTIVE_COMITEE_MEMBER'
  const [communities, setCommunities] = React.useState<Community[]>([])
  const [selectedId, setSelectedId] = React.useState<string | null>(null)
  const [message, setMessage] = React.useState<string | null>(null)
  const [activeTab, setActiveTab] = React.useState<CommunityAdminTabKey>(() => {
    const def = defaultTabFor(viewerRole)
    if (typeof window === 'undefined') return def
    const urlTab = new URLSearchParams(window.location.search).get('tab') as CommunityAdminTabKey | null
    return urlTab && tabAllowedFor(urlTab, viewerRole) ? urlTab : def
  })
  // Depth within the dashboard's own history entries (0 = landing) → controls Back visibility.
  const [histDepth, setHistDepth] = React.useState(0)
  const activeTabRef = React.useRef(activeTab)
  React.useEffect(() => { activeTabRef.current = activeTab }, [activeTab])

  const urlFor = (tab: CommunityAdminTabKey, extra?: Record<string, string>) => {
    const u = new URL(window.location.href)
    u.searchParams.set('tab', tab)
    // Deep-link params are per-navigation and must not leak into the next tab (e.g. a stale
    // ?scope=receipts&period=... from an "Încasări" drilldown overriding a later "Sold Bancă RON"
    // drilldown, which only means to pass ?account=...).
    ;['fund', 'account', 'accounts', 'scope', 'period', 'filter'].forEach((k) => u.searchParams.delete(k))
    if (extra) Object.entries(extra).forEach(([k, v]) => u.searchParams.set(k, v))
    return u.pathname + u.search + u.hash
  }
  // navigate() pushes a real browser history entry so both the in-app Back button and the
  // browser Back/Forward buttons move through the dashboard, and the URL is shareable.
  // `extra` adds deep-link params (e.g. { fund: 'RULMENT' }) the target panel can read.
  const navigate = React.useCallback((tab: CommunityAdminTabKey, extra?: Record<string, string>) => {
    if (typeof window === 'undefined') return
    if (tab === activeTabRef.current && !extra) return
    const depth = ((window.history.state?.depth as number) || 0) + 1
    window.history.pushState({ tab, depth }, '', urlFor(tab, extra))
    setHistDepth(depth)
    setActiveTab(tab)
    if (isNarrow()) setNavCollapsed(true)
  }, [])
  const goBack = React.useCallback(() => { window.history.back() }, [])

  React.useEffect(() => {
    if (typeof window === 'undefined') return
    // seed a baseline history entry for the landing tab
    if (window.history.state?.tab == null) {
      window.history.replaceState({ tab: activeTabRef.current, depth: 0 }, '', urlFor(activeTabRef.current))
    } else {
      setHistDepth((window.history.state.depth as number) || 0)
    }
    const onPop = (e: PopStateEvent) => {
      const tab = (e.state?.tab as CommunityAdminTabKey) ||
        (new URLSearchParams(window.location.search).get('tab') as CommunityAdminTabKey) || 'today'
      setActiveTab(tab)
      setHistDepth((e.state?.depth as number) || 0)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const [configJson, setConfigJson] = React.useState<any>(null)
  const [configError, setConfigError] = React.useState<string | null>(null)
  const [features, setFeatures] = React.useState<Record<string, boolean> | null>(null)
  const [metersConfig, setMetersConfig] = React.useState<any | null>(null)
  const [funds, setFunds] = React.useState<any[]>([])
  const [fundError, setFundError] = React.useState<string | null>(null)
  // Narrow screens start with the sidebar folded (it stacks above the page there) and fold it again
  // after each pick, so the page is what you see.
  const isNarrow = () => typeof window !== 'undefined' && window.matchMedia('(max-width: 900px)').matches
  const [navCollapsed, setNavCollapsed] = React.useState(isNarrow)
  const [dashboardData, setDashboardData] = React.useState<any | null>(null)
  const [dashboardLoading, setDashboardLoading] = React.useState(false)
  const [dashboardError, setDashboardError] = React.useState<string | null>(null)
  const [fundsLoadedFor, setFundsLoadedFor] = React.useState<string | null>(null)
  const [invoicesLoadedFor, setInvoicesLoadedFor] = React.useState<string | null>(null)
  const [overviewInv, setOverviewInv] = React.useState<any[]>([])
  const [overviewInvLoading, setOverviewInvLoading] = React.useState(false)
  const [overviewInvError, setOverviewInvError] = React.useState<string | null>(null)

  // Derived community identity — must be declared before the effects and nav below that reference it.
  // (Previously defined ~100 lines lower, after its first use, which threw a temporal-dead-zone
  // ReferenceError on every render and blanked the whole dashboard.)
  const activeCommunity = communities.find((c) => c.id === selectedId) ?? null
  const communityCode = activeCommunity?.code || forceCommunityId || ''
  const communityId = activeCommunity?.id || forceCommunityId || ''

  const navGroupsAll: NavGroup[] = [
    {
      label: t('nav.home') || 'Acasă', section: 'home',
      items: [
        { key: 'today', label: t('tab.today') || 'Today' },
        // shortcuts to the pages people open most; their home is under Operațiuni / Finanțe
        { key: 'avizier', label: t('tab.avizier') || 'Avizier', alias: true },
        { key: 'budget', label: t('nav.budgetShort') || 'Buget', alias: true },
      ],
    },
    {
      label: t('tab.association') || 'Informații asociație', section: 'ops', flat: true,
      items: [
        { key: 'association', label: t('tab.association') || 'Informații asociație' },
      ],
    },
    {
      label: t('nav.monthlyClose') || 'Închiderea lunii', section: 'ops', parent: t('nav.processes') || 'Procese',
      items: [
        { key: 'close', label: t('tab.close') || 'Monthly close' },
        { key: 'periodSettings', label: t('tab.periodSettings') || 'Setări perioadă' },
        { key: 'avizier', label: t('tab.avizier') || 'Avizier' },
        { key: 'expenses', label: t('tab.expenses') || 'Invoices & expenses' },
        { key: 'penaltyLedger', label: t('tab.penaltyLedger') || 'Penalty check' },
        { key: 'intake', label: t('tab.intake') || 'AI intake' },
        { key: 'periodFocus', label: t('tab.periodFocus') || 'Period detail' },
      ],
    },
    {
      label: t('nav.budgetMgmt') || 'Management buget', section: 'ops', parent: t('nav.processes') || 'Procese', flat: true,
      items: [
        { key: 'budget', label: t('nav.budgetMgmt') || 'Management buget', alias: true },
      ],
    },
    {
      label: t('nav.technical') || 'Tehnic', section: 'ops',
      items: [
        { key: 'meters', label: t('tab.meters') || 'Meters' },
        { key: 'inventory', label: t('tab.inventory') || 'Inventory' },
      ],
    },
    {
      // Managementul serviciilor (ITSM-style): requests, incidents, problems (root causes), changes
      label: t('nav.serviceMgmt') || 'Managementul serviciilor', section: 'ops',
      items: [
        { key: 'services', label: t('tab.services') || 'Evaluare servicii' },
        { key: 'requests', label: t('tab.requests') || 'Solicitări' },
        { key: 'incidents', label: t('tab.incidents') || 'Incidente' },
        { key: 'problems', label: t('tab.problems') || 'Probleme' },
        { key: 'changes', label: t('tab.changes') || 'Schimbări' },
      ],
    },
    {
      label: t('tab.vendors') || 'Furnizori', section: 'ops', flat: true,
      items: [
        { key: 'vendors', label: t('tab.vendors') || 'Furnizori' },
      ],
    },
    {
      label: t('tab.clients') || 'Clienți', section: 'ops', flat: true,
      items: [
        { key: 'clients', label: t('tab.clients') || 'Clienți' },
      ],
    },
    {
      // Trezorerie = cash: what came in / went out of the bank and the cash box
      label: t('nav.treasury') || 'Trezorerie', section: 'finance',
      items: [
        { key: 'cashRegister', label: t('tab.cashRegister') || 'Registru' },
        { key: 'cashHistory', label: t('tab.cashHistory') || 'Istoric încasări/plăți' },
        { key: 'payments', label: t('tab.payments') || 'Plăți' },
        { key: 'collectionRate', label: t('tab.collectionRate') || 'Grad de colectare' },
      ],
    },
    {
      // Contabilitate = venituri / cheltuieli (accrual): receivables, payables, funds, corrections
      label: t('nav.accounting') || 'Contabilitate', section: 'finance',
      items: [
        { key: 'debtors', label: t('tab.debtors') || 'Restanțieri' },
        { key: 'funds', label: t('tab.funds') || 'Fonduri' },
        { key: 'corrections', label: t('tab.corrections') || 'Corecții' },
        { key: 'forecast', label: t('tab.forecast') || 'Restanțe și prognoză' },
        { key: 'riskExposure', label: t('tab.riskExposure') || 'Risc de expunere' },
      ],
    },
    {
      label: t('nav.financial') || 'Financiar', section: 'finance',
      items: [
        { key: 'budget', label: t('tab.budget') || 'Buget vs Forecast vs Actual' },
      ],
    },
    {
      label: t('nav.legal') || 'Juridic / Guvernanță', section: 'legal', flat: true,
      items: [
        { key: 'resolutions', label: t('nav.resolutionsAg') || 'Hotărâri (AG)' },
        { key: 'decisions', label: t('nav.decisionsCex') || 'Decizii (CEX)' },
      ],
    },
    {
      label: t('tab.compliance') || 'Conformitate', section: 'legal',
      items: [
        { key: 'roi', label: t('nav.roi') || 'ROI' },
        { key: 'compliance', label: t('nav.legalObligations') || 'Obligații legale' },
      ],
    },
    {
      label: t('nav.community') || 'Comunitate', section: 'community', flat: true,
      items: [
        { key: 'communications', label: t('nav.announcements') || 'Anunțuri' },
        { key: 'events', label: t('nav.calendar') || 'Calendar' },
        { key: 'polls', label: t('tab.polls') || 'Sondaje' },
        { key: 'proposals', label: t('tab.proposals') || 'Propuneri' },
      ],
    },
    {
      label: t('nav.useful') || 'Utile', section: 'community',
      items: [
        { key: 'buildingGuide', label: t('tab.buildingGuide') || 'Ghidul clădirii' },
        { key: 'usefulContacts', label: t('tab.usefulContacts') || 'Contacte utile' },
      ],
    },
    {
      label: t('nav.settings') || 'Setări', section: 'admin',
      items: [
        { key: 'governance', label: t('tab.governance') || 'Roluri & acces' },
        { key: 'users', label: t('tab.users') || 'Users' },
        { key: 'config', label: t('tab.config') || 'Config' },
        { key: 'notifications', label: t('tab.notifications') || 'Notifications' },
      ],
    },
  ]

  // Big menu categories: each leaf group above belongs to one; Acasă / Administrare have a single group.
  const sectionLabels: Record<string, string> = {
    home: t('nav.home') || 'Acasă',
    ops: t('nav.operations') || 'Operațiuni',
    finance: t('nav.finance') || 'Finanțe',
    legal: t('nav.legal') || 'Juridic / Guvernanță',
    community: t('nav.community') || 'Comunitate',
    admin: t('nav.settings') || 'Setări',
  }
  for (const g of navGroupsAll) g.sectionLabel = sectionLabels[g.section ?? ''] ?? g.label

  // Oversight roles (cenzor / committee) get a read-focused subset of tabs.
  React.useEffect(() => {
    if (!communityId) return
    api.get<Record<string, boolean>>(`/communities/${communityId}/features`)
      .then((f: Record<string, boolean>) => setFeatures(f))
      .catch(() => setFeatures(null))
  }, [api, communityId])

  const navGroups = navGroupsAll
    .map((g) => ({ ...g, items: g.items.filter((i) => tabAllowedFor(i.key, viewerRole) && featureAllowsTab(i.key, features)) }))
    .filter((g) => g.items.length)

  // If the current tab isn't allowed for this role or is a disabled feature, send them home.
  React.useEffect(() => {
    if (!tabAllowedFor(activeTab, viewerRole) || !featureAllowsTab(activeTab, features)) navigate(defaultTabFor(viewerRole))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, viewerRole, features])

  React.useEffect(() => {
    if (!requestedTab) return
    setActiveTab(requestedTab)
    onTabRequestHandled?.()
  }, [requestedTab, onTabRequestHandled])

  React.useEffect(() => {
    if (forceCommunityId) return
    if (!communitiesOverride || communitiesOverride.length === 0) return
    setCommunities(communitiesOverride)
    const scopedId = activeRole?.scopeId
    if (scopedId) {
      setSelectedId(scopedId)
    } else if (communitiesOverride.length) {
      setSelectedId(communitiesOverride[0].id)
    }
  }, [communitiesOverride, activeRole?.scopeId, forceCommunityId])

  React.useEffect(() => {
    const endpoint = forceCommunityId ? '/communities/public' : '/communities'
    if (!forceCommunityId && communitiesOverride && communitiesOverride.length) return
    api
      .get<Community[]>(endpoint)
      .then((rows) => {
        setCommunities(rows)
        const scopedId = forceCommunityId || activeRole?.scopeId
        if (scopedId) {
          setSelectedId(scopedId)
        } else if (rows.length) {
          setSelectedId(rows[0].id)
        }
      })
      .catch((err: any) => {
        if (forceCommunityId) {
          const fallback = { id: forceCommunityId, code: forceCommunityId, name: forceCommunityId } as Community
          setCommunities([fallback])
          setSelectedId(forceCommunityId)
        } else {
          setMessage(err?.message || 'Could not load communities')
        }
      })
  }, [api, activeRole?.scopeId, forceCommunityId])

  const refreshFunds = React.useCallback(() => {
    if (!communityCode) return Promise.resolve()
    setFundError(null)
    return fetch(`${API_BASE}/community-funds/${communityCode}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(await res.text())
        return res.json()
      })
      .then((rows) => setFunds(Array.isArray(rows) ? rows : []))
      .catch((err) => setFundError(err?.message || 'Failed to load funds'))
  }, [communityCode])

  const loadOverviewInvoices = React.useCallback(
    async (signal?: AbortSignal) => {
      if (!communityCode) return
      setOverviewInvLoading(true)
      setOverviewInvError(null)
      try {
        const rows = await api.get<any[]>(`/communities/${communityCode}/invoices`, undefined, signal as any)
        const arr = Array.isArray(rows) ? rows : (rows as any)?.items || []
        if (!signal || !signal.aborted) setOverviewInv(arr || [])
      } catch (err: any) {
        if (signal && signal.aborted) return
        setOverviewInvError(err?.message || 'Failed to load invoices')
        setOverviewInv([])
      } finally {
        if (!signal || !signal.aborted) setOverviewInvLoading(false)
      }
    },
    [api, communityCode],
  )

  React.useEffect(() => {
    if (!communityId) {
      setDashboardData(null)
      setDashboardError(null)
      setDashboardLoading(false)
      return
    }
    let active = true
    setDashboardLoading(true)
    setDashboardError(null)
    api
      .get<any>(`/communities/${communityId}/dashboard`)
      .then((data) => {
        if (!active) return
        setDashboardData(data || null)
      })
      .catch((err: any) => {
        if (!active) return
        setDashboardData(null)
        setDashboardError(err?.message || 'Failed to load dashboard')
      })
      .finally(() => {
        if (active) setDashboardLoading(false)
      })
    return () => {
      active = false
    }
  }, [api, communityId])

  React.useEffect(() => {
    if (!communityCode || activeTab !== 'funds') return
    if (fundsLoadedFor === communityCode) return
    setFundsLoadedFor(communityCode)
    refreshFunds()
  }, [activeTab, communityCode, fundsLoadedFor, refreshFunds])

  const ensureFundsLoaded = React.useCallback(() => {
    if (!communityCode) return
    if (fundsLoadedFor === communityCode) return
    setFundsLoadedFor(communityCode)
    refreshFunds()
  }, [communityCode, fundsLoadedFor, refreshFunds])

  const ensureInvoicesLoaded = React.useCallback(() => {
    if (!communityCode) return
    if (invoicesLoadedFor === communityCode) return
    setInvoicesLoadedFor(communityCode)
    loadOverviewInvoices()
  }, [communityCode, invoicesLoadedFor, loadOverviewInvoices])

  React.useEffect(() => {
    if (!communityCode) return
    if (activeTab !== 'meters' && activeTab !== 'config') return
    if (metersConfig && (metersConfig as any).__communityCode === communityCode) return
    fetch(`${API_BASE}/community-config/${communityCode}/meters`)
      .then(async (res) => {
        if (!res.ok) throw new Error(await res.text())
        return res.json()
      })
      .then((data) => setMetersConfig({ ...data, __communityCode: communityCode }))
      .catch(() => setMetersConfig(null))
  }, [communityCode, activeTab, metersConfig])

  React.useEffect(() => {
    if (!communityCode) return
    const needsConfig = activeTab === 'config' || activeTab === 'communications' || activeTab === 'payments' || activeTab === 'overview'
    if (!needsConfig) return
    if (configJson && (configJson as any)?.community?.code === communityCode) return
    setConfigError(null)
    api.get<any>(`/community-config/${communityCode}`)
      .then((data) => {
        setConfigJson(data)
        onCommunityConfigLoaded?.(data?.community ?? null, data?.billingEntities ?? [])
      })
      .catch((err) => setConfigError(err?.message || 'Failed to load config'))
  }, [api, activeTab, communityCode, configJson, onCommunityConfigLoaded])

  if (!communityId) {
    return (
      <div className="page-solo">
        <div className="empty">{selectedId ? t('common.loading') || 'Loading…' : t('communities.empty')}</div>
      </div>
    )
  }

  return (
          <PeriodProvider communityId={communityId}>
            <CommunityAdminContent
              communityId={communityId}
              communityCode={communityCode}
              activeCommunity={activeCommunity}
              activeTab={activeTab}
              navigate={navigate}
              setActiveTab={setActiveTab}
              goBack={goBack}
              histDepth={histDepth}
              navGroups={navGroups}
              viewerRole={viewerRole}
              readOnly={readOnly}
              features={features}
              configJson={configJson}
              configError={configError}
              metersConfig={metersConfig}
              funds={funds}
              fundError={fundError}
              refreshFunds={refreshFunds}
              ensureFundsLoaded={ensureFundsLoaded}
              overviewInv={overviewInv}
              overviewInvLoading={overviewInvLoading}
              overviewInvError={overviewInvError}
              loadOverviewInvoices={loadOverviewInvoices}
              ensureInvoicesLoaded={ensureInvoicesLoaded}
              dashboardData={dashboardData}
              dashboardLoading={dashboardLoading}
              dashboardError={dashboardError}
              navCollapsed={navCollapsed}
              setNavCollapsed={setNavCollapsed}
              message={message}
              setMessage={setMessage}
            />
          </PeriodProvider>
  )
}

type ContentProps = {
  communityId: string
  communityCode: string
  activeCommunity: Community | null
  activeTab: CommunityAdminTabKey
  navigate: (tab: CommunityAdminTabKey, extra?: Record<string, string>) => void
  setActiveTab: (tab: CommunityAdminTabKey) => void
  goBack: () => void
  histDepth: number
  navGroups: NavGroup[]
  viewerRole?: string
  readOnly: boolean
  features: Record<string, boolean> | null
  configJson: any
  configError: string | null
  metersConfig: any | null
  funds: any[]
  fundError: string | null
  refreshFunds: () => Promise<void> | void
  ensureFundsLoaded: () => void
  overviewInv: any[]
  overviewInvLoading: boolean
  overviewInvError: string | null
  loadOverviewInvoices: () => Promise<void>
  ensureInvoicesLoaded: () => void
  dashboardData: any
  dashboardLoading: boolean
  dashboardError: string | null
  navCollapsed: boolean
  setNavCollapsed: React.Dispatch<React.SetStateAction<boolean>>
  message: string | null
  setMessage: (m: string | null) => void
}

// Everything below the global PeriodSelectorBar: the tab nav + whichever panel is active. Lives
// inside <PeriodProvider> so it (and every panel it renders) shares one selected period instead of
// each panel resolving/tracking its own — prepare/close/reopen act on whatever period is selected.
function CommunityAdminContent({
  communityId,
  communityCode,
  activeCommunity,
  activeTab,
  navigate,
  setActiveTab,
  goBack,
  histDepth,
  navGroups,
  viewerRole,
  readOnly,
  features,
  configJson,
  configError,
  metersConfig,
  funds,
  fundError,
  refreshFunds,
  ensureFundsLoaded,
  overviewInv,
  overviewInvLoading,
  overviewInvError,
  loadOverviewInvoices,
  ensureInvoicesLoaded,
  dashboardData,
  dashboardLoading,
  dashboardError,
  navCollapsed,
  setNavCollapsed,
  message,
  setMessage,
}: ContentProps) {
  const { api } = useAuth()
  const { t } = useI18n()
  const { periods, selectedCode, refresh } = usePeriod()

  React.useEffect(() => {
    if (activeTab === 'overview' || activeTab === 'vendors' || activeTab === 'payments') ensureInvoicesLoaded()
  }, [activeTab, ensureInvoicesLoaded])

  const [statusInfo, setStatusInfo] = React.useState<{
    period?: { code: string; status: string }
    meters?: { total: number; closed: number; open?: string[] }
    bills?: { total: number; closed: number; open?: string[] }
    canClose?: boolean
    canPrepare?: boolean
  } | null>(null)
  const [busy, setBusy] = React.useState<null | 'prepare' | 'close' | 'reopen' | 'create'>(null)
  const [periodActionError, setPeriodActionError] = React.useState<string | null>(null)
  const [summary, setSummary] = React.useState<any | null>(null)
  const [summaryError, setSummaryError] = React.useState<string | null>(null)
  const [summaryLoading, setSummaryLoading] = React.useState(false)
  const [lastClosedSummary, setLastClosedSummary] = React.useState<any | null>(null)

  const lastClosed = React.useMemo(() => {
    const closed = periods.filter((p) => p.status === 'CLOSED').sort((a, b) => b.seq - a.seq)
    return closed[0] ? { code: closed[0].code, closedAt: closed[0].closedAt ?? undefined } : null
  }, [periods])

  const loadStatusInfo = React.useCallback(() => {
    if (!communityId || !selectedCode) {
      setStatusInfo(null)
      return Promise.resolve()
    }
    return api
      .get<any>(`/communities/${communityId}/periods/${selectedCode}/status`)
      .then((res: any) => setStatusInfo(res || null))
      .catch(() => setStatusInfo(null))
  }, [api, communityId, selectedCode])

  React.useEffect(() => {
    loadStatusInfo()
  }, [loadStatusInfo])

  const loadSummary = React.useCallback(async () => {
    if (!communityCode || !selectedCode) return
    setSummaryLoading(true)
    setSummaryError(null)
    try {
      const data = await api.get<any>(`/communities/${communityCode}/periods/${selectedCode}/summary`)
      setSummary(data || null)
    } catch (err: any) {
      setSummary(null)
      setSummaryError(err?.message || 'Failed to load summary')
    } finally {
      setSummaryLoading(false)
    }
  }, [api, communityCode, selectedCode])

  const loadLastClosedSummary = React.useCallback(async () => {
    if (!communityCode || !lastClosed?.code) return
    try {
      const data = await api.get<any>(`/communities/${communityCode}/periods/${lastClosed.code}/summary`)
      setLastClosedSummary(data || null)
    } catch {
      setLastClosedSummary(null)
    }
  }, [api, communityCode, lastClosed?.code])

  const handlePrepare = React.useCallback(async () => {
    if (!communityId || !selectedCode) return
    try {
      setMessage(null)
      setPeriodActionError(null)
      setBusy('prepare')
      await api.post(`/communities/${communityId}/periods/${selectedCode}/prepare`)
      await Promise.all([refresh(), loadStatusInfo()])
    } catch (err: any) {
      setMessage(err?.message || 'Failed to prepare period')
      setPeriodActionError(err?.message || 'Failed to prepare period')
    } finally {
      setBusy(null)
    }
  }, [api, communityId, selectedCode, refresh, loadStatusInfo, setMessage])

  const handleClose = React.useCallback(async () => {
    if (!communityId || !selectedCode) return
    try {
      setMessage(null)
      setPeriodActionError(null)
      setBusy('close')
      await api.post(`/communities/${communityId}/periods/${selectedCode}/approve`)
      await Promise.all([refresh(), loadStatusInfo()])
    } catch (err: any) {
      setMessage(err?.message || 'Failed to close period')
      setPeriodActionError(err?.message || 'Failed to close period')
    } finally {
      setBusy(null)
    }
  }, [api, communityId, selectedCode, refresh, loadStatusInfo, setMessage])

  const handleReopen = React.useCallback(
    async (code?: string | null) => {
      const targetCode = code || selectedCode
      if (!communityId || !targetCode) return
      try {
        setMessage(null)
        setBusy('reopen')
        await api.post(`/communities/${communityId}/periods/${targetCode}/reopen`)
        await Promise.all([refresh(), loadStatusInfo()])
      } catch (err: any) {
        setMessage(err?.message || 'Failed to reopen period')
      } finally {
        setBusy(null)
      }
    },
    [api, communityId, selectedCode, refresh, loadStatusInfo, setMessage],
  )

  const handleCreatePeriod = React.useCallback(async () => {
    if (!communityId) return
    try {
      setMessage(null)
      setBusy('create')
      await api.post(`/communities/${communityId}/periods/create`, {})
      await Promise.all([refresh(), loadStatusInfo()])
    } catch (err: any) {
      setMessage(err?.message || 'Failed to create period')
    } finally {
      setBusy(null)
    }
  }, [api, communityId, refresh, loadStatusInfo, setMessage])

  return (
    <div className={`workspace${navCollapsed ? ' nav-collapsed' : ''}`}>
      <aside className="sidebar" aria-label={t('nav.menu') || 'Menu'}>
        <div className="sidebar-head">
          <div className="sidebar-ident" style={{ minWidth: 0 }}>
            <div className="sidebar-title">{activeCommunity?.name || communityCode}</div>
            {activeCommunity?.code && activeCommunity.code !== activeCommunity.name && (
              <div className="sidebar-sub">{activeCommunity.code}</div>
            )}
          </div>
          <button
            className="sidebar-toggle"
            type="button"
            onClick={() => setNavCollapsed((v) => !v)}
            title={navCollapsed ? t('nav.open') : t('nav.collapse')}
            aria-label={navCollapsed ? t('nav.open') : t('nav.collapse')}
            aria-expanded={!navCollapsed}
          >
            {navCollapsed ? '☰' : '‹'}
          </button>
        </div>
        {!navCollapsed && <SidebarNav navGroups={navGroups} activeTab={activeTab} navigate={navigate} />}
      </aside>

      <section className="page">
        {(() => {
          const group = navGroups.find((g) => g.items.some((i) => i.key === activeTab && !i.alias))
            ?? navGroups.find((g) => g.items.some((i) => i.key === activeTab))
          const item = group?.items.find((i) => i.key === activeTab)
          return (
            <div className="page-head">
              <div style={{ minWidth: 0 }}>
                <div className="row" style={{ gap: 8, marginBottom: 2 }}>
                  {histDepth > 0 && (
                    <button className="btn ghost small" type="button" onClick={goBack} style={{ marginLeft: -10 }}>‹ {t('common.back') || 'Back'}</button>
                  )}
                  {group && <div className="page-eyebrow" style={{ margin: 0 }}>{[group.sectionLabel, group.parent, group.flat ? null : group.label].filter((x, i, arr) => x && arr.indexOf(x) === i).join(' · ')}</div>}
                </div>
                <h1 className="page-title">{item?.label ?? activeTab}</h1>
              </div>
              <PeriodSelectorBar />
            </div>
          )
        })()}
        {activeTab === 'today' && (
          <TodayHome communityId={communityId} communityCode={communityCode} onNavigate={navigate} viewerRole={viewerRole} />
        )}
        {activeTab === 'close' && (
          <CloseWizard communityId={communityId} onNavigate={navigate} readOnly={readOnly} />
        )}
        {activeTab === 'association' && (
          <AssociationInfoPanel communityId={communityId} communityCode={communityCode} readOnly={readOnly} />
        )}
        {activeTab === 'periodSettings' && (
          <PeriodSettingsPanel communityId={communityId} readOnly={readOnly} />
        )}
        {activeTab === 'avizier' && (
          <AvizierPanel
            communityId={communityId}
            cenzorEnabled={features ? features.cenzor !== false : true}
          />
        )}
        {activeTab === 'penalties' && <PenaltyReviewPanel communityId={communityId} />}
        {activeTab === 'penaltyLedger' && <PenaltyLedgerPanel communityId={communityId} />}
        {activeTab === 'debtors' && <DebtorsPanel communityId={communityId} />}
        {activeTab === 'collectionRate' && <CollectionRatePanel communityId={communityId} />}
        {activeTab === 'cashHistory' && <CashHistoryPanel communityId={communityId} />}
        {activeTab === 'riskExposure' && <RiskPanel communityId={communityId} />}
        {activeTab === 'forecast' && <ForecastPanel communityId={communityId} />}
        {activeTab === 'budget' && <BudgetPanel communityId={communityId} />}
        {activeTab === 'decisions' && (features?.committee === false ? (
          <div className="card">
            <h3 style={{ marginTop: 0 }}>{t('nav.decisionsCex')}</h3>
            <p className="muted" style={{ margin: 0, fontSize: 16 }}>{t('legal.committeeOff')}</p>
          </div>
        ) : <CommitteeDecisionsPanel communityId={communityId} />)}
        {activeTab === 'corrections' && <CorrectionsPanel communityId={communityId} />}
        {activeTab === 'intake' && <IntakePanel communityId={communityId} />}
        {activeTab === 'governance' && <GovernancePanel communityId={communityId} features={features} />}
        {activeTab === 'vendors' && (
          <div className="card">
            <VendorSummaryTable invoices={overviewInv} />
          </div>
        )}
        {activeTab === 'cashRegister' && (
          <div className="card">
            {/* Remount on every deep-link change (e.g. clicking a different "Sold ..." card while
                already on this tab) so it re-reads the fresh URL params instead of keeping stale state. */}
            <CashRegisterPanel key={window.location.search} communityId={communityId} />
          </div>
        )}
        {activeTab === 'overview' && (
          <OverviewTab
            communityId={communityId}
            communityCode={communityCode}
            communityName={activeCommunity?.name}
            billingEntities={configJson?.billingEntities || []}
            editablePeriod={statusInfo}
            onPrepare={handlePrepare}
            onClose={handleClose}
            busy={busy}
            onRecompute={() => {
              if (!communityId || !selectedCode) return
              setMessage(null)
              setBusy('prepare')
              api
                .post(`/communities/${communityId}/periods/${selectedCode}/recompute`)
                .then(() => Promise.all([refresh(), loadStatusInfo()]))
                .catch((err: any) => setMessage(err?.message || 'Failed to recompute allocations'))
                .finally(() => setBusy(null))
            }}
            lastClosed={lastClosed}
            onReopen={() => handleReopen(null)}
            onReopenPrepared={() => handleReopen(selectedCode || null)}
            onCreatePeriod={handleCreatePeriod}
            summary={summary}
            summaryError={summaryError}
            summaryLoading={summaryLoading}
            onLoadSummary={loadSummary}
            lastClosedSummary={lastClosedSummary}
            onLoadLastClosedSummary={loadLastClosedSummary}
            funds={funds}
            invoices={overviewInv}
            invoicesLoading={overviewInvLoading}
            invoicesError={overviewInvError}
            onReloadInvoices={() => loadOverviewInvoices()}
            dashboardData={dashboardData}
            dashboardLoading={dashboardLoading}
            dashboardError={dashboardError}
            onEnsureFunds={ensureFundsLoaded}
            onEnsureInvoices={ensureInvoicesLoaded}
            onLinkInvoice={async (invoiceId, fundId, amount, portionKey, newInvoicePayload?: any) => {
              // If invoiceId is a sentinel, create invoice first
              let targetInvoiceId = invoiceId
              if (invoiceId === '__create__' && newInvoicePayload) {
                const created = await api.post<any>(`/communities/${communityCode}/invoices`, {
                  vendorName: newInvoicePayload.vendorName,
                  number: newInvoicePayload.number,
                  gross: newInvoicePayload.gross ? Number(newInvoicePayload.gross) : null,
                  currency: newInvoicePayload.currency || 'RON',
                  issueDate: newInvoicePayload.issueDate || null,
                })
                targetInvoiceId = created?.id || created?.invoiceId || created?.invoice?.id || null
              }
              if (targetInvoiceId && fundId) {
                await api.post(`/communities/${communityCode}/invoices/${targetInvoiceId}/fund-links`, {
                  fundId,
                  amount: amount ?? undefined,
                  portionKey: portionKey ?? undefined,
                })
              }
              await loadOverviewInvoices()
              return targetInvoiceId
            }}
          />
        )}
        {activeTab === 'commandFinance' && (
          <CommandFinanceDashboard
            communityCode={communityCode}
            onNavigate={(tab) => setActiveTab(tab)}
            onPrepare={handlePrepare}
            onClose={handleClose}
            onReopen={() => handleReopen(selectedCode || null)}
            onCreatePeriod={handleCreatePeriod}
            periodError={periodActionError}
          />
        )}

        {activeTab === 'meters' && (
          <CommunityMetersPanel
            communityId={communityId}
            onStatusChange={() => loadStatusInfo()}
          />
        )}

        {activeTab === 'periodFocus' && (
          <PeriodAdmin
            communityId={communityId}
            communityCode={communityCode}
            onGoMeters={() => setActiveTab('meters')}
            onGoExpenses={() => setActiveTab('expenses')}
          />
        )}

        {activeTab === 'config' && (
          <ConfigTab
            communityId={communityId}
            configJson={configJson}
            metersConfig={metersConfig}
            configError={configError}
            loadingLabel={t('config.loading')}
          />
        )}

        {activeTab === 'expenses' && (
          <CommunityExpensesPanel
            communityId={communityId}
            onBillStatusChange={() => loadStatusInfo()}
          />
        )}

        {SOON_TABS[activeTab] && (
          <div className="card">
            <h3 style={{ marginTop: 0 }}>{t(`tab.${activeTab}` as any)}</h3>
            <p className="muted" style={{ margin: 0, fontSize: 16 }}>{t(SOON_TABS[activeTab] as any)}</p>
          </div>
        )}
        {activeTab === 'funds' && (
          <FundsTab
            funds={funds}
            fundError={fundError}
            communityCode={communityCode}
            onRefreshFunds={refreshFunds}
            readOnly={readOnly}
          />
        )}
        {activeTab === 'events' && <EventsTab communityCode={communityCode} readOnly={readOnly} />}
        {activeTab === 'polls' && <PollsTab communityCode={communityCode} readOnly={readOnly} />}
        {activeTab === 'communications' && (
          <CommunicationsTab communityId={communityId} unitGroups={configJson?.unitGroups || []} readOnly={readOnly} />
        )}
        {activeTab === 'inventory' && <InventoryTab communityId={communityId} readOnly={readOnly} />}
        {activeTab === 'services' && <ServicesTab communityId={communityId} communityName={activeCommunity?.name} readOnly={readOnly} />}
        {activeTab === 'requests' && <RequestsTab communityId={communityId} readOnly={readOnly} />}
        {activeTab === 'incidents' && <IncidentsTab communityId={communityId} readOnly={readOnly} />}
        {activeTab === 'problems' && <ProblemsTab communityId={communityId} readOnly={readOnly} />}
        {activeTab === 'notifications' && <NotificationsTab readOnly={readOnly} />}
        {activeTab === 'payments' && (() => {
          // Deep-link from the Dashboard's "De plată" widgets (?period=<code>&filter=current|paid)
          // — same URL-param convention as the other panels (CashRegisterPanel, FundsTab).
          const params = new URLSearchParams(window.location.search)
          const filterPeriodCode = params.get('period')
          const filterKind = params.get('filter')
          const filterPeriod = filterPeriodCode ? periods.find((p) => p.code === filterPeriodCode) : null
          const isForFilterPeriod = (inv: any) => !!filterPeriod && (inv.serviceStartPeriodId === filterPeriod.id || inv.serviceEndPeriodId === filterPeriod.id)
          const isPaidInv = (inv: any) => Number(inv.due ?? (Number(inv.gross ?? 0) - Number(inv.paid ?? 0))) <= 0.005
          // Mirrors VendorInvoiceService.invoiceSummaryForPeriod's isBeforeCurrent: an earlier
          // period by seq, not just "any other period" (so a future-period invoice isn't overdue).
          const isBeforeFilterPeriod = (inv: any) => {
            if (!filterPeriod) return false
            const p = inv.serviceStartPeriodId ? periods.find((x) => x.id === inv.serviceStartPeriodId) : null
            return !!p && p.seq < filterPeriod.seq
          }
          // Was still outstanding as of the selected period's start: unpaid today, or paid but
          // only after the period started (so it counts as having been overdue at the start,
          // even though it's since been settled).
          // Anchored to the period's own afisareDate (when its avizier was actually posted), not
          // startDate — mirrors VendorInvoiceService.invoiceSummaryForPeriod exactly.
          const wasOutstandingAtFilterPeriodStart = (inv: any) => {
            if (!isPaidInv(inv)) return true
            return !!filterPeriod?.afisareDate && !!inv.paidAt && new Date(inv.paidAt) >= new Date(filterPeriod.afisareDate)
          }
          // "Facturi plătite" = paid within the selected period's own billing window
          // (afișare → scadență), regardless of which service period the invoice belongs to.
          const wasPaidInFilterPeriodWindow = (inv: any) => {
            if (!isPaidInv(inv) || !inv.paidAt || !filterPeriod?.afisareDate || !filterPeriod?.dueDate) return false
            const paidAt = new Date(inv.paidAt)
            const afisare = new Date(filterPeriod.afisareDate)
            const due = new Date(filterPeriod.dueDate)
            // Mirrors the backend: this association posts its avizier well after the nominal due
            // date, so the window isn't chronologically ordered — span both, not assume afisare <= due.
            const lo = afisare < due ? afisare : due
            const hi = afisare < due ? due : afisare
            return paidAt >= lo && paidAt <= hi
          }
          let filteredInv = overviewInv
          let filteredTitle: string | undefined
          if (filterPeriod && filterKind === 'current') {
            filteredInv = overviewInv.filter(isForFilterPeriod)
            filteredTitle = `${t('today.invoicesCurrent') || 'Facturi curente'} — ${filterPeriod.code}`
          } else if (filterPeriod && filterKind === 'paid') {
            filteredInv = overviewInv.filter(wasPaidInFilterPeriodWindow)
            filteredTitle = `${t('today.invoicesPaid') || 'Facturi plătite'} — ${filterPeriod.code}`
          } else if (filterPeriod && filterKind === 'overdue') {
            filteredInv = overviewInv.filter((inv) => isBeforeFilterPeriod(inv) && wasOutstandingAtFilterPeriodStart(inv))
            filteredTitle = `${t('today.invoicesOverdue') || 'Facturi restante'} — ${filterPeriod.code}`
          }
          return (
            <div className="card">
              <InvoicesStatusTable invoices={filteredInv} title={filteredTitle ?? (t('tab.payments') || 'Plăți')}
                editable={!readOnly} communityId={communityId} onChanged={loadOverviewInvoices} />
            </div>
          )
        })()}

        {activeTab === 'statements' && (
          <div className="stack">
            <h4>{t('statements.heading')}</h4>
            <p className="muted">{t('statements.subtitle')}</p>
          </div>
        )}

        {activeTab === 'users' && <CommunityUsersPanel communityId={communityId} />}

        {activeTab === 'health' && (
          <div className="stack">
            <h4>{t('health.heading')}</h4>
            <p className="muted">{t('health.subtitle')}</p>
          </div>
        )}

        {message && <div className="badge negative">{message}</div>}
      </section>
    </div>
  )
}

// Sidebar: big categories (Acasă, Operațiuni, Finanțe, Administrare), each folding open on click; a
// category with several groups (Finanțe → Trezorerie / Contabilitate / Financiar) folds those too.
// Everything starts collapsed; what the user opens is remembered per browser. A collapsed header
// that holds the current page is marked, so you always know where you are.
const NAV_OPEN_KEY = 'vx-nav-open'
function SidebarNav({ navGroups, activeTab, navigate }: {
  navGroups: NavGroup[]
  activeTab: CommunityAdminTabKey
  navigate: (tab: CommunityAdminTabKey) => void
}) {
  const [open, setOpen] = React.useState<Record<string, boolean>>(() => {
    try { return JSON.parse(localStorage.getItem(NAV_OPEN_KEY) || '{}') || {} } catch { return {} }
  })
  const toggle = (k: string) => setOpen((o) => {
    const n = { ...o, [k]: !o[k] }
    try { localStorage.setItem(NAV_OPEN_KEY, JSON.stringify(n)) } catch { /* private mode */ }
    return n
  })
  const sections: Array<{ key: string; label: string; groups: typeof navGroups }> = []
  for (const g of navGroups) {
    const k = g.section ?? g.label
    let sec = sections.find((x) => x.key === k)
    if (!sec) { sec = { key: k, label: g.sectionLabel ?? g.label, groups: [] }; sections.push(sec) }
    sec.groups.push(g)
  }
  const order = ['home', 'ops', 'finance', 'legal', 'community', 'admin']
  sections.sort((a, b) => (order.indexOf(a.key) + 1 || 99) - (order.indexOf(b.key) + 1 || 99))
  const has = (gs: typeof navGroups) => gs.some((g) => g.items.some((i) => i.key === activeTab))
  const head = (k: string, label: string, here: boolean, sub?: boolean) => (
    <button type="button" className={`sidebar-fold${sub ? ' sub' : ''}${here && !open[k] ? ' here' : ''}`} aria-expanded={!!open[k]} onClick={() => toggle(k)}>
      <span>{label}</span>
      <span className="sidebar-chevron" aria-hidden>{open[k] ? '⌄' : '›'}</span>
    </button>
  )
  const items = (g: (typeof navGroups)[number]) => g.items.map((tab) => (
    <button key={tab.key} className={`sidebar-item${activeTab === tab.key ? ' active' : ''}`} type="button"
      aria-current={activeTab === tab.key ? 'page' : undefined} onClick={() => navigate(tab.key)}>
      {tab.label}
    </button>
  ))
  // groups of one level: a `flat` group shows its items; a group with a `parent` folds under that parent
  const leaf = (prefix: string, g: (typeof navGroups)[number]) => {
    const k = `${prefix}/${g.label}`
    if (g.flat) return <div key={k} className="sidebar-flat">{items(g)}</div>
    return (
      <div key={k} className="sidebar-subgroup">
        {head(k, g.label, has([g]), true)}
        {open[k] && items(g)}
      </div>
    )
  }
  const tree = (prefix: string, gs: typeof navGroups) => {
    const out: React.ReactNode[] = []
    const seen = new Set<string>()
    for (const g of gs) {
      if (!g.parent) { out.push(leaf(prefix, g)); continue }
      if (seen.has(g.parent)) continue
      seen.add(g.parent)
      const kids = gs.filter((x) => x.parent === g.parent)
      const k = `${prefix}/${g.parent}`
      out.push(
        <div key={k} className="sidebar-subgroup">
          {head(k, g.parent, has(kids), true)}
          {open[k] && <div className="sidebar-nested">{kids.map((x) => leaf(k, x))}</div>}
        </div>,
      )
    }
    return out
  }
  return (
    <>
      {sections.map((sec) => (
        <nav key={sec.key} className="sidebar-group" aria-label={sec.label}>
          {head(sec.key, sec.label, has(sec.groups))}
          {open[sec.key] && (sec.groups.length === 1 && !sec.groups[0].parent ? items(sec.groups[0]) : tree(sec.key, sec.groups))}
        </nav>
      ))}
    </>
  )
}
