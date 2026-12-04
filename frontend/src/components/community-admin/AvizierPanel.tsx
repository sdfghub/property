import React from 'react'
import { createPortal } from 'react-dom'
import { useAuth } from '../../hooks/useAuth'
import { useI18n } from '../../i18n/useI18n'
import { beLabel, shortUnit } from './beLabel'
import { usePeriodOptional } from '../../contexts/PeriodContext'
import { SliceTable, tierForDays, toneColor, fmtDate as fmtRiskDate, monthLabel as riskMonthLabel, type TierMeta } from './RiskPanel'

const money = (n: number | null | undefined) =>
  n == null ? '' : Number(n).toLocaleString('ro-RO', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
// A negative amount anywhere in the avizier is a credit (paid more than owed, or an overpaid fund)
// — always green, same convention Risc de expunere already uses for a credit row/fund. `base` is
// the color a cell would otherwise carry (e.g. the muted gray restanțe columns already use).
const negColor = (v: number | null | undefined, base?: string): React.CSSProperties =>
  ({ color: Number(v) < 0 ? 'var(--success, #1a7f54)' : base })

// Column labels come from the backend (avizier.categoryLabels — expense-type/fund names + APA_DIF);
// the frontend no longer hardcodes any code→label knowledge and falls back to the raw code.

// Numeric-column headers wrap (multi-word labels stack) so columns shrink to the small numbers below.
// Centered + bottom-aligned so every header — one-line or two-line (see HLabel2) — shares the same
// baseline and stays centered over its column at every zoom/collapse level (the zoom stepper only
// changes which columns are shown/merged, never font size, so this alignment must hold regardless
// of how many sibling columns are present).
const TH_WRAP: React.CSSProperties = { whiteSpace: 'normal', verticalAlign: 'bottom', maxWidth: 112, textAlign: 'center' }

export function AvizierPanel({
  communityId,
  cenzorEnabled = true,
  reportPath,
  periodsPath,
  associationInfoPath,
  readOnly = false,
}: {
  communityId: string
  cenzorEnabled?: boolean
  // Resident (read-only) mode: point the fetches at the me/ + closed-periods routes and drop every
  // interactive drilldown / admin control (residents only get the whole-community table to read).
  reportPath?: string
  periodsPath?: string
  // Same idea for the signature-block data (board/administrator names) — defaults to the admin
  // route, resident callers pass the me/ equivalent.
  associationInfoPath?: string
  readOnly?: boolean
}) {
  const { api, activeRole } = useAuth()
  const { t: rawT, lang } = useI18n()
  const t = (k: string, d = '') => { const v = rawT(k as any); return v && v !== k ? v : d }
  const periodLabel = (code?: string) => {
    if (!code) return ''
    const [y, m] = code.split('-').map(Number)
    if (!y || !m) return code
    return new Date(y, m - 1, 1).toLocaleDateString(lang === 'ro' ? 'ro-RO' : 'en-US', { month: 'long', year: 'numeric' })
  }
  const avizierBase = reportPath ?? `/communities/${communityId}/finance/avizier`
  const periodsBase = periodsPath ?? `/communities/${communityId}/periods`
  const associationInfoBase = associationInfoPath ?? `/communities/${communityId}/association-info`
  const RO = !!readOnly

  // "Proprietar" / "Unitatea" / "Grup Unități" toggle — which row-grouping the backend's
  // avizier() computes (billing entity / real unit / physical PHYS_ group, see
  // FinanceService.avizier). Unit/group rows carry real per-unit Curente but zero out
  // payments/restanțe (be_statement has no per-unit granularity) — flagged per-row via
  // `sharedWithUnits` when the owning billing entity spans more than one unit, see the 🔗
  // badge below.
  const [groupBy, setGroupBy] = React.useState<'entity' | 'unit' | 'group'>('entity')

  // "Asociație" view — a structurally different 4th view (one row per vendor-service line, not
  // per payer), backed by its own endpoint/component (AvizierAssociationTable below). Kept
  // independent of `groupBy` (rather than adding a 4th groupBy value) since it doesn't share that
  // fetch/table shape at all — selecting it just hides the payer table and shows this one instead.
  const [associationView, setAssociationView] = React.useState(false)

  // Community-admin usage (no periodsPath override) shares the global period selector; the
  // resident read-only embed (periodsPath given) sits outside PeriodProvider and keeps its own
  // self-contained fetch — see the effect below.
  const sharedPeriod = usePeriodOptional()
  const useSharedPeriod = !periodsPath && !!sharedPeriod
  const [localPeriods, setLocalPeriods] = React.useState<any[]>([])
  const [localPeriod, setLocalPeriod] = React.useState<string>('')
  // newest-first in both modes — goPeriod() below relies on it (the shared list comes unsorted)
  const sharedPeriods = sharedPeriod?.periods
  const periods: any[] = React.useMemo(
    () => (useSharedPeriod ? (sharedPeriods ?? []).slice().sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0)) : localPeriods),
    [useSharedPeriod, sharedPeriods, localPeriods],
  )
  const period = useSharedPeriod ? sharedPeriod!.selectedCode : localPeriod
  const setPeriod = useSharedPeriod ? sharedPeriod!.setSelectedCode : setLocalPeriod
  const [data, setData] = React.useState<any>(null)
  const [loading, setLoading] = React.useState(true)
  const [signBusy, setSignBusy] = React.useState<string | null>(null)
  const [signMsg, setSignMsg] = React.useState<string | null>(null)

  const isCensor = !RO && activeRole?.role === 'CENSOR' && cenzorEnabled
  const isAdmin = !RO && activeRole?.role === 'COMMUNITY_ADMIN'
  const [hoverBe, setHoverBe] = React.useState<string | null>(null)
  // Proprietar-mode expand/collapse — a multi-unit billing entity's row can be expanded to show
  // its member units' own real-where-available figures underneath (row.unitBreakdown, from the
  // backend). Keyed by beCode.
  const [expandedBe, setExpandedBe] = React.useState<Set<string>>(new Set())
  const toggleExpandedBe = (beCode: string) => setExpandedBe((s) => { const n = new Set(s); n.has(beCode) ? n.delete(beCode) : n.add(beCode); return n })
  const [editBe, setEditBe] = React.useState<{ be: string; value: string } | null>(null)
  const saveDisplayName = async () => {
    if (!editBe) return
    try {
      await api.patch(`/communities/${communityId}/billing-entities/${encodeURIComponent(editBe.be)}/display-name`, { displayName: editBe.value })
      setEditBe(null); reloadAvizier()
    } catch { setEditBe(null) }
  }
  // The plain pencil-icon edit above is a retroactive correction (typo fixes) — it rewrites every
  // period's report immediately. A genuine rename (ownership/name change) instead needs the old
  // name to keep showing for past periods; this state backs that separate "rename from period"
  // flow. Same scope as the plain edit (displayName only) — the real BillingEntity.name isn't
  // editable from Avizier in unit/group view, since `r.beName` there is the resolved contact
  // string, not the entity's own name.
  const [renamingBe, setRenamingBe] = React.useState<{ be: string; displayName: string } | null>(null)
  const [renameEffectiveFrom, setRenameEffectiveFrom] = React.useState('')
  const [renameError, setRenameError] = React.useState<string | null>(null)
  const [renameBusy, setRenameBusy] = React.useState(false)
  const saveRename = async () => {
    if (!renamingBe || !renameEffectiveFrom) return
    setRenameBusy(true); setRenameError(null)
    try {
      await api.post(`/communities/${communityId}/billing-entities/${encodeURIComponent(renamingBe.be)}/rename`, {
        displayName: renamingBe.displayName || null, effectiveFromPeriodCode: renameEffectiveFrom,
      })
      setRenamingBe(null); reloadAvizier()
    } catch (e: any) { setRenameError(e?.message || t('common.error', 'Eroare')) } finally { setRenameBusy(false) }
  }
  const reloadAvizier = () => {
    const params = new URLSearchParams()
    if (period) params.set('period', period)
    if (!RO) params.set('groupBy', groupBy)
    const q = params.toString()
    api.get<any>(`${avizierBase}${q ? `?${q}` : ''}`).then((d: any) => setData(d)).catch(() => {})
  }
  const signOff = async (action: 'approve' | 'reject') => {
    if (!data?.period?.code) return
    setSignBusy(action); setSignMsg(null)
    try {
      await api.post(`/communities/${communityId}/periods/${data.period.code}/${action}`, {})
      setSignMsg(action === 'approve' ? t('avizier.approved', 'Perioadă aprobată.') : t('avizier.rejected', 'Perioadă respinsă.'))
      reloadAvizier()
    } catch (e: any) {
      setSignMsg(e?.message || t('common.error', 'Eroare'))
    } finally { setSignBusy(null) }
  }
  const [explain, setExplain] = React.useState<{ be: string; cat: string; data: any } | null>(null)
  // Category-level expand: within a fund, breaks "Curente" into its underlying expense categories.
  const [expanded, setExpanded] = React.useState<Set<string>>(new Set())
  const toggleGroup = (k: string) => setExpanded((s) => { const n = new Set(s); n.has(k) ? n.delete(k) : n.add(k); return n })
  // Band-level collapse: folds every fund under a super-group band (or the grand-total band) into
  // one combined "Total" column. The grand-total band ('__total__') starts collapsed, matching the
  // reference report's default "De plată" state.
  const [collapsedBands, setCollapsedBands] = React.useState<Set<string>>(new Set(['__total__']))
  const toggleBand = (k: string) => setCollapsedBands((s) => { const n = new Set(s); n.has(k) ? n.delete(k) : n.add(k); return n })
  // Fund-level collapse: folds a single fund's own Curente+Restanțe into one combined "Total"
  // column, independently of its siblings — one level below band-level collapse.
  const [collapsedFunds, setCollapsedFunds] = React.useState<Set<string>>(new Set())
  const toggleFund = (k: string) => setCollapsedFunds((s) => { const n = new Set(s); n.has(k) ? n.delete(k) : n.add(k); return n })
  const [soldDetail, setSoldDetail] = React.useState<{ be: string; riskRow?: any; data: any } | null>(null)
  const [fullscreen, setFullscreen] = React.useState(false)
  // Fullscreen = "fit to page": the whole table, at whatever zoom level, is scaled (CSS zoom) to fill
  // the available area exactly — every row and column visible, no scrolling. The cells use a larger
  // base font and tight padding in this mode (.avz-fit in styles/index.css) so the scale that fits
  // leaves the text as large as the screen allows. fitScale = min(width ratio, height ratio), capped
  // so a narrow (collapsed) table does not balloon.
  const fitMode = fullscreen
  const fitBoxRef = React.useRef<HTMLDivElement | null>(null)
  const fitTableRef = React.useRef<HTMLTableElement | null>(null)
  const [fitScale, setFitScale] = React.useState(1)
  const fitScaleRef = React.useRef(1)
  React.useLayoutEffect(() => {
    if (!fitMode) { fitScaleRef.current = 1; setFitScale(1); return }
    const measure = () => {
      const box = fitBoxRef.current, table = fitTableRef.current
      if (!box || !table) return
      const r = table.getBoundingClientRect()
      const cur = fitScaleRef.current || 1
      const natW = r.width / cur, natH = r.height / cur
      if (!natW || !natH) return
      const next = Math.min(1.6, (box.clientWidth - 2) / natW, (box.clientHeight - 2) / natH)
      if (Math.abs(next - cur) > 0.004) { fitScaleRef.current = next; setFitScale(next) }
    }
    measure()
    const ro = new ResizeObserver(() => measure())
    if (fitBoxRef.current) ro.observe(fitBoxRef.current)
    if (fitTableRef.current) ro.observe(fitTableRef.current)
    window.addEventListener('resize', measure)
    return () => { ro.disconnect(); window.removeEventListener('resize', measure) }
  })
  const [showInfo, setShowInfo] = React.useState(true) // #7 INFO columns (CPI / persoane / consum apă)
  const [showIncasari, setShowIncasari] = React.useState(false) // per-fund/De-plată Încasări column (prior period's receipts) — off by default
  const [hideRestante, setHideRestante] = React.useState(false) // per-fund/De-plată Restanțe columns — shown by default, hidden on request (e.g. a notice that only needs to show current dues)
  const [publicMode, setPublicMode] = React.useState(true) // #10 GDPR: hide owner names (posted/exported view) — "Nume" off by default
  // Zoom: one stepper that bulk-sets every band/fund/category collapse state at once —
  // 0 = every super-band collapsed, 1 = bands open but every fund collapsed, 2 = normal
  // (Curente/Restanțe per fund, the landing state), 3 = every multi-category fund expanded.
  const [zoomLevel, setZoomLevel] = React.useState(2)
  // Column bands: the fund buckets (Întreținere / Fond Operațional / Fond Reabilitare) or, as an
  // alternative, the management dimensions sent by the API (Operațional / Tactic / Strategic).
  const [bandBy, setBandBy] = React.useState<'funds' | 'dims'>('funds')
  // Single-column sort applied to the row list (not the totals row, which stays a whole-community sum).
  const [sortKey, setSortKey] = React.useState<string | null>(null)
  const [sortDir, setSortDir] = React.useState<'asc' | 'desc'>('desc')
  const toggleSort = (k: string) => {
    if (sortKey !== k) { setSortKey(k); setSortDir('desc') }
    else setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'))
  }
  const SortIcon = ({ k }: { k: string }) => (
    <button type="button" onClick={() => toggleSort(k)} title={t('avizier.sort', 'Sortează')}
      style={{ background: 'none', border: 'none', padding: '0 0 0 3px', cursor: 'pointer', color: sortKey === k ? 'var(--accent, #0e4d6b)' : 'var(--border, #ccc)', fontSize: 13, verticalAlign: 'middle', flex: '0 0 auto' }}>
      {sortKey === k ? (sortDir === 'asc' ? '↑' : '↓') : '↕'}
    </button>
  )
  // A header's label and its trailing sort icon as one flex unit — auto table-layout sizes a
  // column to its widest cell's *intrinsic* content width, and two sibling inline-blocks (a
  // label/button plus the icon button) can independently wrap apart if that width is tight.
  // Flexing them together makes their combined width the intrinsic width, so they never split.
  const HLabel = ({ children }: { children: React.ReactNode }) => (
    <span style={{ display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', columnGap: 4, minWidth: 0 }}>{children}</span>
  )
  // A two-line header (label, then its unit of measure on its own line below — always, not just
  // when the column narrows) for CPI / Pers / Apă. Centered column layout keeps both lines lined
  // up over the numbers beneath, and the sort icon rides with the label on the first line so it
  // doesn't add a third line.
  const HLabel2 = ({ label, unit, sortKey: sk }: { label: React.ReactNode; unit: React.ReactNode; sortKey: string }) => (
    <span style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'center', minWidth: 0, lineHeight: 1.25 }}>
      <span style={{ display: 'inline-flex', alignItems: 'center', columnGap: 4 }}>{label}<SortIcon k={sk} /></span>
      <span style={{ fontSize: '0.85em', color: 'var(--muted, #666)' }}>{unit}</span>
    </span>
  )
  // Row filter: CPI range + an explicit hidden-unit set (checklist), both scoped to the Apartament column.
  // The popover renders as position:fixed at the end of the tree (not nested inside the sticky
  // header cell) — the table's own sticky first-column cells create competing stacking contexts
  // that would otherwise paint over an absolutely-positioned child of the sticky header.
  const [filterOpen, setFilterOpen] = React.useState(false)
  const [filterAnchor, setFilterAnchor] = React.useState<{ top: number; left: number } | null>(null)
  const [filterCpiMin, setFilterCpiMin] = React.useState('')
  const [filterCpiMax, setFilterCpiMax] = React.useState('')
  const [unitSearch, setUnitSearch] = React.useState('')
  const [hiddenUnits, setHiddenUnits] = React.useState<Set<string>>(new Set())
  const toggleUnitHidden = (be: string) => setHiddenUnits((s) => { const n = new Set(s); n.has(be) ? n.delete(be) : n.add(be); return n })
  const filterActive = hiddenUnits.size > 0 || filterCpiMin !== '' || filterCpiMax !== ''

  // `row` (the full avizier row, when available) rides along purely to resolve this same unit/BE's
  // risk breakdown in the dialog below — the dialog's actual sold/payments data still comes from
  // `beCode` alone, exactly as before.
  const openSold = (beCode: string, row?: any) => {
    if (RO) return
    setSoldDetail({ be: beCode, riskRow: row, data: null })
    api.get<any>(`/communities/${communityId}/finance/avizier/explain-sold?period=${encodeURIComponent(data?.period?.code || period)}&be=${encodeURIComponent(beCode)}`)
      .then((d) => setSoldDetail((cur) => (cur && cur.be === beCode ? { ...cur, data: d } : cur)))
      .catch(() => setSoldDetail((cur) => (cur ? { ...cur, data: { error: true } } : cur)))
  }

  const [payDetail, setPayDetail] = React.useState<{ be: string; data: any } | null>(null)
  const openPayments = (beCode: string) => {
    if (RO) return
    setPayDetail({ be: beCode, data: null })
    api.get<any>(`/communities/${communityId}/finance/avizier/payments?period=${encodeURIComponent(data?.period?.code || period)}&be=${encodeURIComponent(beCode)}`)
      .then((d: any) => setPayDetail((cur) => (cur && cur.be === beCode ? { ...cur, data: d } : cur)))
      .catch(() => setPayDetail((cur) => (cur ? { ...cur, data: { error: true } } : cur)))
  }

  const [adjDetail, setAdjDetail] = React.useState<{ be: string; data: any } | null>(null)
  const openAdjustments = (beCode: string) => {
    if (RO) return
    setAdjDetail({ be: beCode, data: null })
    api.get<any>(`/communities/${communityId}/finance/avizier/adjustments?period=${encodeURIComponent(data?.period?.code || period)}&be=${encodeURIComponent(beCode)}`)
      .then((d: any) => setAdjDetail((cur) => (cur && cur.be === beCode ? { ...cur, data: d } : cur)))
      .catch(() => setAdjDetail((cur) => (cur ? { ...cur, data: { error: true } } : cur)))
  }

  const openExplain = (beCode: string, category: string) => {
    if (RO) return
    setExplain({ be: beCode, cat: category, data: null })
    api.get<any>(`/communities/${communityId}/finance/avizier/explain?period=${encodeURIComponent(data?.period?.code || period)}&be=${encodeURIComponent(beCode)}&category=${encodeURIComponent(category)}`)
      .then((d) => setExplain((cur) => (cur && cur.be === beCode && cur.cat === category ? { ...cur, data: d } : cur)))
      .catch(() => setExplain((cur) => (cur ? { ...cur, data: { error: true } } : cur)))
  }

  const [penDetail, setPenDetail] = React.useState<{ be: string; scope: 'month' | 'total'; fund?: string; data: any } | null>(null)
  const openPenalty = (beCode: string, scope: 'month' | 'total', fund?: string) => {
    if (RO) return
    setPenDetail({ be: beCode, scope, fund, data: null })
    const fq = fund ? `&fund=${encodeURIComponent(fund)}` : ''
    api.get<any>(`/communities/${communityId}/finance/avizier/explain-penalty?period=${encodeURIComponent(data?.period?.code || period)}&be=${encodeURIComponent(beCode)}${fq}`)
      .then((d) => setPenDetail((cur) => (cur && cur.be === beCode && cur.fund === fund ? { ...cur, data: d } : cur)))
      .catch(() => setPenDetail((cur) => (cur ? { ...cur, data: { error: true } } : cur)))
  }

  // Cell click router: penalty columns go to the rich per-bucket drilldown (per fund for a `PEN:<fund>`
  // category, all funds for the aggregate PENALIZARI); every other category keeps the generic per-unit
  // formula.
  const openCell = (beCode: string, category: string) =>
    category.startsWith('PEN:') ? openPenalty(beCode, 'month', category.slice(4))
      : category === 'PENALIZARI' ? openPenalty(beCode, 'month')
        : openExplain(beCode, category)

  // Escape exits fullscreen — but only when no drilldown modal is open (let those dismiss first).
  React.useEffect(() => {
    if (!fullscreen) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !explain && !soldDetail && !penDetail) setFullscreen(false) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [fullscreen, explain, soldDetail, penDetail])

  React.useEffect(() => {
    if (useSharedPeriod) return // global selector (PeriodProvider) owns the fetch + selection
    if (!communityId) return
    api.get<any[]>(periodsBase).then((rows) => {
      const sorted = (rows || []).slice().sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0))
      setLocalPeriods(sorted)
      // default to the newest period (the one being closed), not the latest CLOSED one
      if (sorted.length) setLocalPeriod((cur) => cur || sorted[0].code)
      else setLoading(false)
    }).catch(() => { setLocalPeriods([]); setLoading(false) })
  }, [api, communityId, periodsBase, useSharedPeriod])

  React.useEffect(() => {
    if (!communityId || !period) return
    let alive = true
    setLoading(true)
    const q = `?period=${encodeURIComponent(period)}${RO ? '' : `&groupBy=${groupBy}`}`
    api.get<any>(`${avizierBase}${q}`)
      .then((d) => { if (alive) { setData(d); setLoading(false) } })
      .catch(() => { if (alive) { setData(null); setLoading(false) } })
    return () => { alive = false }
  }, [api, communityId, period, avizierBase, groupBy, RO])

  // Risc de expunere (#13 v2) overlay: same reconciled-against-the-ledger data RiskPanel shows,
  // joined onto this table's own rows by unit code ("unit" mode) or BE code ("entity" mode) — an
  // admin/censor-only overlay (RO/resident and public/posted views never fetch or show it, same
  // as every other drilldown here), since a risk classification is internal association business,
  // not something to post publicly alongside residents' names/amounts.
  const [riskData, setRiskData] = React.useState<any>(null)
  React.useEffect(() => {
    if (RO || !communityId || !period) { setRiskData(null); return }
    let alive = true
    api.get<any>(`/communities/${communityId}/reports/risk-detail?period=${encodeURIComponent(period)}`)
      .then((d: any) => { if (alive) setRiskData(d) })
      .catch(() => { if (alive) setRiskData(null) })
    return () => { alive = false }
  }, [api, communityId, period, RO])
  const riskByUnit = React.useMemo(() => {
    const m = new Map<string, Record<string, any>>()
    for (const u of riskData?.units ?? []) m.set(u.unitCode, u.byFund)
    return m
  }, [riskData])
  const riskByBe = React.useMemo(() => {
    const m = new Map<string, Record<string, any>>()
    for (const o of riskData?.owners ?? []) if (o.beCode) m.set(o.beCode, o.byFund)
    return m
  }, [riskData])
  // Only "unit" and "entity" avizier rows have a clean 1:1 join key against risk-detail (a real
  // unit code, or a real BE code) — "group" mode rows are physical PHYS_ groups, which can span
  // several BEs, so there's no single risk row to point at.
  const riskCellFor = (r: any, fundCode: string): any =>
    groupBy === 'unit' ? riskByUnit.get(r.units?.[0])?.[fundCode]
      : groupBy === 'entity' ? riskByBe.get(r.beCode)?.[fundCode]
        : undefined
  const RISK_TONE: Record<string, string> = { success: '#1a7f54', warning: '#eab308', orange: '#f97316', destructive: '#c62828' }
  // Worst tier among the cell's own buckets — same "max, not average" rule as Risc de expunere
  // (a single ancient bucket behind several fresh ones must still flag), kept in sync with that
  // screen's own RiskDotSpan/tierForDays. Always same-size, transparent for no-risk instead of
  // omitted, so a column of amounts stays aligned whether or not a given row carries risk.
  const tierForCell = (cell: any) => {
    const ages = (cell?.slices ?? []).filter((s: any) => s.principal > 0.005).map((s: any) => s.ageDays)
    const maxAge = ages.length ? Math.max(...ages) : 0
    return { tier: tierForDays(riskData?.tiers ?? [], maxAge), maxAge }
  }
  // Row-level counterpart of tierForCell — worst tier and per-tier totals across EVERY fund a
  // unit/owner touches, for the "bulină per apartament" next to the name and its hover breakdown
  // ("sumele per grad de risc"), same max-not-average rule, pooled community-wide instead of one fund.
  const rowRiskInfo = (r: any) => {
    const riskFunds = groupBy === 'unit' ? riskByUnit.get(r.units?.[0]) : groupBy === 'entity' ? riskByBe.get(r.beCode) : undefined
    const tiers: TierMeta[] = riskData?.tiers ?? []
    const byTier = new Map<string, number>()
    let maxAge = 0
    if (riskFunds) {
      for (const fundCode of Object.keys(riskFunds)) {
        for (const s of riskFunds[fundCode]?.slices ?? []) {
          if (s.principal <= 0.005) continue
          if (s.ageDays > maxAge) maxAge = s.ageDays
          const tier = tierForDays(tiers, s.ageDays)
          if (tier) byTier.set(tier.key, round2((byTier.get(tier.key) ?? 0) + s.principal))
        }
      }
    }
    return { tier: riskFunds ? tierForDays(tiers, maxAge) : null, byTier, tiers }
  }
  const RowRiskDot = ({ r }: { r: any }) => {
    const { tier, byTier, tiers } = rowRiskInfo(r)
    const show = tier && tier.tone !== 'success'
    const breakdown = tiers.map((tr) => [tr, byTier.get(tr.key) ?? 0] as const).filter(([, sum]) => sum > 0.005)
    const title = breakdown.length ? breakdown.map(([tr, sum]) => `${tr.label}: ${money(sum)}`).join(' · ') : undefined
    // Real risk sits on at least one fund, but the row's own TOTAL nets to zero/negative because
    // another fund is in credit — the debt is real and can't just cancel out against a different
    // fund's surplus, so flag it distinctly instead of a dot that (correctly, but confusingly)
    // would otherwise disappear right where the Total column also reads as "nothing owed".
    if (show && Number(r.totalDue) <= 0.005) {
      const hint = t('riskDetail.needsRedistribution', 'Există risc pe unele fonduri, dar totalul e zero sau negativ — administratorul trebuie să redistribuie fondurile')
      return (
        <span title={title ? `${title} — ${hint}` : hint} style={{ marginRight: 5, flexShrink: 0, color: toneColor(tier!.tone), fontWeight: 700 }}>⚠</span>
      )
    }
    return (
      <span
        title={title}
        style={{ display: 'inline-block', width: 7, height: 7, borderRadius: '50%', background: show ? toneColor(tier!.tone) : 'transparent', marginRight: 5, flexShrink: 0 }}
      />
    )
  }
  // "Detalii restanță" — one fund's own bucket-by-bucket breakdown (same SliceTable Risc de
  // expunere uses), opened from a click on that specific restanță value in the main matrix —
  // deliberately NOT the whole-row openSold summary (Restanțe precedente/Încasări/Net/…), which
  // stays reachable from the row name for the coarser multi-fund view.
  const [bucketDetail, setBucketDetail] = React.useState<{ row: any; fundCode: string } | null>(null)
  const openBucketDetail = (row: any, fundCode: string) => { if (!RO) setBucketDetail({ row, fundCode }) }
  const RiskDot = ({ cell }: { cell: any }) => {
    const { tier } = tierForCell(cell)
    const show = tier && tier.tone !== 'success'
    return (
      <span
        title={show ? tier.label : undefined}
        style={{ display: 'inline-block', width: 7, height: 7, borderRadius: '50%', background: show ? (RISK_TONE[tier.tone] || tier.tone) : 'transparent', marginLeft: 5, flexShrink: 0 }}
      />
    )
  }
  const fmtDaysPrecise = (n: number) => n.toLocaleString('ro-RO', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  const [riskTotalOpen, setRiskTotalOpen] = React.useState(false)

  // Signature block (bottom of the printed avizier): Președinte / Cenzor / Administrator, sourced
  // from "Informații Asociație" (board members + administrator) — never hardcoded here.
  const [assocInfo, setAssocInfo] = React.useState<any>(null)
  React.useEffect(() => {
    if (!communityId) return
    api.get<any>(associationInfoBase).then((d: any) => setAssocInfo(d)).catch(() => setAssocInfo(null))
  }, [api, communityId, associationInfoBase])
  // `role` on a board member is free text an admin typed (AssociationInfoPanel's "Funcție" field,
  // no fixed enum) — normalize diacritics and match by substring so "Președinte", "presedinte" or
  // "Președinte Comitet" all resolve, instead of an exact-match that silently shows "—" the moment
  // someone's typed role doesn't byte-for-byte match "președinte"/"cenzor".
  const normalizeRole = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim()
  const boardMemberByRole = (needle: string) => {
    const members: any[] = assocInfo?.boardMembers ?? []
    const n = normalizeRole(needle)
    const hit = members.find((m) => normalizeRole(String(m?.role || '')).includes(n))
    return hit?.name || null
  }
  const signatories = [
    { role: t('avizier.sigPresident', 'Președinte'), name: boardMemberByRole('președinte') },
    { role: t('avizier.sigCenzor', 'Cenzor'), name: boardMemberByRole('cenzor') },
    { role: t('avizier.sigAdministrator', 'Administrator'), name: assocInfo?.administrator?.rep || assocInfo?.administrator?.company || null },
  ]

  const cats: string[] = data?.categories ?? []
  const rows: any[] = data?.rows ?? []
  const totals = data?.totals
  const hasAdj = Math.abs(Number(totals?.adjustments ?? 0)) > 0.005

  // Group category columns under their owning fund; each group is a collapsible column.
  // `superGroup` is the coarse avizier bucket (Întreținere / Fond Operațional / Fond Reabilitare)
  // the backend assigns each fund group, used to band the columns under a spanning header row.
  type SuperGroup = { key: string; label: string }
  type Group = { key: string; label: string; superGroup?: SuperGroup; dimension?: SuperGroup; categories: string[] }
  const rawGroups: Group[] =
    data?.groups ?? cats.map((c) => ({ key: c, label: catLabel(c), categories: [c] }))
  const groups: Group[] = bandBy === 'dims' ? rawGroups.map((g) => (g.dimension ? { ...g, superGroup: g.dimension } : g)) : rawGroups
  // Column labels are supplied by the backend; fall back to the raw code.
  const catLabels: Record<string, string> = (data as any)?.categoryLabels ?? {}
  const catLabel = (c: string) => (c.startsWith('PEN:') ? `Penaliz. ${catLabels[c.slice(4)] ?? c.slice(4)}` : (catLabels[c] ?? c))

  type Col =
    | { kind: 'incasari'; group: Group; sg?: SuperGroup }
    | { kind: 'cat'; cat: string; group: Group; sg?: SuperGroup }
    | { kind: 'curente'; group: Group; sg?: SuperGroup }
    | { kind: 'restante'; group: Group; sg?: SuperGroup }
    | { kind: 'fundTotal'; group: Group; sg?: SuperGroup }
    | { kind: 'pen'; scope: 'month' | 'total'; group: Group; sg?: SuperGroup }
    | { kind: 'bandTotal'; sg: SuperGroup; bandGroups: Group[] }
    | { kind: 'adjustments'; group: Group; sg?: SuperGroup }
    | { kind: 'penDue'; group: Group; sg?: SuperGroup }
    | { kind: 'finalTotal'; group: Group; sg?: SuperGroup }

  // Synthetic pseudo-fund for the grand bottom line — mirrors the reference report's unified
  // "De plată" band (Încasări / Curente / Restanțe / Total), collapsible exactly like a real fund.
  const DEPLATA_SG: SuperGroup = { key: '__total__', label: t('avizier.grandTotal', 'De plată') }
  const DEPLATA_GROUP: Group = { key: '__total__', label: DEPLATA_SG.label, superGroup: DEPLATA_SG, categories: [] }
  const isDeplata = (g: Group) => g.key === DEPLATA_GROUP.key
  // Stable identity for a column, independent of its current position — used to target sort at a
  // column that may disappear/reappear as bands and funds collapse/expand.
  const colKey = (col: Col): string =>
    col.kind === 'bandTotal' ? `bandTotal:${col.sg.key}`
      : col.kind === 'pen' ? `pen:${col.group.key}:${col.scope}`
        : col.kind === 'cat' ? `cat:${col.cat}`
          : `${col.kind}:${col.group.key}`
  // Zoom: bulk-sets collapsedBands/collapsedFunds/expanded for every fund at once, leaving the
  // grand-total band's own collapse state untouched (it's controlled independently, like the
  // reference report's "De plată").
  const applyZoom = (level: number) => {
    const clamped = Math.max(0, Math.min(3, level))
    setZoomLevel(clamped)
    const nextBands = new Set<string>(collapsedBands.has(DEPLATA_SG.key) ? [DEPLATA_SG.key] : [])
    const nextFunds = new Set<string>()
    const nextExpanded = new Set<string>()
    if (clamped === 0) {
      for (const g of groups) if (g.superGroup) nextBands.add(g.superGroup.key)
    } else if (clamped === 1) {
      for (const g of groups) nextFunds.add(g.key)
    } else if (clamped === 3) {
      for (const g of groups) if (g.categories.length > 1) nextExpanded.add(g.key)
    }
    setCollapsedBands(nextBands)
    setCollapsedFunds(nextFunds)
    setExpanded(nextExpanded)
  }

  React.useEffect(() => { applyZoom(zoomLevel) }, [bandBy]) // eslint-disable-line react-hooks/exhaustive-deps

  // Print always renders the fully-expanded Proprietar view — regardless of whatever view the
  // admin happens to be looking at on screen — since a printed notice needs every unit's full
  // detail, not a Unitatea/Asociație breakdown. Its columns are exactly the on-screen ones (current
  // zoom level and collapse state, see printPages below), so only groupBy/associationView (which
  // decide what `rows` even IS) need forcing here. Snapshot them so they can be restored once the print dialog closes (afterprint),
  // so clicking Printează doesn't permanently change what the admin was looking at.
  const printRestoreRef = React.useRef<null | { associationView: boolean; groupBy: typeof groupBy }>(null)
  const [printPending, setPrintPending] = React.useState(false)
  const handlePrint = () => {
    printRestoreRef.current = { associationView, groupBy }
    setAssociationView(false)
    setGroupBy('entity')
    setPrintPending(true)
  }
  React.useEffect(() => {
    if (!printPending) return
    setPrintPending(false)
    window.print()
    const restore = () => {
      const prev = printRestoreRef.current
      if (!prev) return
      setAssociationView(prev.associationView)
      setGroupBy(prev.groupBy)
      printRestoreRef.current = null
      window.removeEventListener('afterprint', restore)
    }
    window.addEventListener('afterprint', restore)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [printPending])

  // Row 2 (below) groups columns by owning fund (or the grand-total band); a collapsed super-band's
  // single combined column has no one fund to name (its row-1 label already says so), same for the
  // grand-total band.
  const groupOf = (col: Col): { key: string; label: string; kind: 'band' | 'deplata' | 'fund' } =>
    col.kind === 'bandTotal' ? { key: `b:${col.sg.key}`, label: '', kind: 'band' }
      : isDeplata(col.group) ? { key: 'deplata', label: '', kind: 'deplata' }
        : { key: col.group.key, label: col.group.label, kind: 'fund' }
  // Pure column-list builder, parameterized by collapse/expand state instead of reading it from
  // component state directly — used once below for the live interactive table (fed the live
  // collapsedBands/collapsedFunds/expanded state) and, unchanged, 4 more times for the fully-static
  // print pages (fed a synthetic per-zoom-level state), so print can never drift from what the
  // screen itself would show for that same collapse state.
  const buildCols = (collapsedBandsSet: Set<string>, collapsedFundsSet: Set<string>, expandedSet: Set<string>) => {
    const cols2: Col[] = []
    const emittedBands2 = new Set<string>()
    for (const g of groups) {
      const sg = g.superGroup
      // A collapsed super-band folds every one of its funds into a single combined column.
      if (sg && collapsedBandsSet.has(sg.key)) {
        if (emittedBands2.has(sg.key)) continue
        emittedBands2.add(sg.key)
        const bandGroups = groups.filter((x) => x.superGroup?.key === sg.key)
        cols2.push({ kind: 'bandTotal', sg, bandGroups })
        continue
      }
      // A collapsed fund folds just its own Curente+Restanțe into one combined column.
      if (collapsedFundsSet.has(g.key)) {
        cols2.push({ kind: 'fundTotal', group: g, sg })
        continue
      }
      if (showIncasari) cols2.push({ kind: 'incasari', group: g, sg })
      if (g.categories.length > 1 && expandedSet.has(g.key)) {
        g.categories.forEach((c) => cols2.push({ kind: 'cat', cat: c, group: g, sg }))
      }
      cols2.push({ kind: 'curente', group: g, sg })
      if (!hideRestante) cols2.push({ kind: 'restante', group: g, sg })
    }
    // The grand-total band — always present, defaults collapsed (see collapsedBands init) to a
    // single "Total" column, exactly like the reference report's "De plată" band.
    if (collapsedBandsSet.has(DEPLATA_SG.key)) {
      cols2.push({ kind: 'finalTotal', group: DEPLATA_GROUP, sg: DEPLATA_SG })
    } else {
      if (showIncasari) cols2.push({ kind: 'incasari', group: DEPLATA_GROUP, sg: DEPLATA_SG })
      cols2.push({ kind: 'curente', group: DEPLATA_GROUP, sg: DEPLATA_SG })
      if (!hideRestante) cols2.push({ kind: 'restante', group: DEPLATA_GROUP, sg: DEPLATA_SG })
      cols2.push({ kind: 'penDue', group: DEPLATA_GROUP, sg: DEPLATA_SG })
      if (hasAdj) cols2.push({ kind: 'adjustments', group: DEPLATA_GROUP, sg: DEPLATA_SG })
      cols2.push({ kind: 'finalTotal', group: DEPLATA_GROUP, sg: DEPLATA_SG })
    }
    // Row 1: contiguous runs of columns sharing a super-group, for the spanning band header row.
    const sgRuns2: { key: string; label: string; span: number }[] = []
    for (const col of cols2) {
      const key = col.sg?.key ?? '_'
      const label = col.sg?.label ?? ''
      const last = sgRuns2[sgRuns2.length - 1]
      if (last && last.key === key) last.span++
      else sgRuns2.push({ key, label, span: 1 })
    }
    const groupRuns2: { key: string; label: string; span: number; kind: 'band' | 'deplata' | 'fund' }[] = []
    for (const col of cols2) {
      const g = groupOf(col)
      const last = groupRuns2[groupRuns2.length - 1]
      if (last && last.key === g.key) last.span++
      else groupRuns2.push({ ...g, span: 1 })
    }
    return { cols: cols2, sgRuns: sgRuns2, groupRuns: groupRuns2 }
  }
  const { cols, sgRuns, groupRuns } = buildCols(collapsedBands, collapsedFunds, expanded)
  // #8 configurator: which INFO columns the community enabled, and how many are visible now.
  const infoCfg = (data?.config?.info ?? { cpi: true, residents: true, consumption: true }) as { cpi: boolean; residents: boolean; consumption: boolean }
  const infoVis = { cpi: showInfo && infoCfg.cpi !== false, residents: showInfo && infoCfg.residents !== false, consumption: showInfo && infoCfg.consumption !== false }
  const infoCount = (infoVis.cpi ? 1 : 0) + (infoVis.residents ? 1 : 0) + (infoVis.consumption ? 1 : 0)
  // `periods` is sorted newest-first (see the fetch effect above), so "older" moves the index forward
  // and "newer" moves it back.
  const periodIdx = periods.findIndex((p) => p.code === period)
  const goPeriod = (dir: 1 | -1) => {
    const idx = periodIdx + dir
    if (idx >= 0 && idx < periods.length) setPeriod(periods[idx].code)
  }
  const sumCats = (charges: Record<string, number>, keys: string[]) => keys.reduce((s, c) => s + (Number(charges?.[c]) || 0), 0)
  // "De plată" band: penalties apart from Curente / Restanțe, so Curente + Restanțe + Penalități + Ajustări = Total.
  // Penalități = the penalty fund's closing balance (old + this month's); Curente drop this month's PEN:* charges;
  // Restanțe is the rest of the total. Works on a row (charges) and on the totals row (byCategory).
  const penCharged = (ch: Record<string, number> | undefined) => Object.entries(ch || {}).reduce((s, [k, v]) => s + (k.startsWith('PEN:') ? Number(v) || 0 : 0), 0)
  const dpPen = (r: any) => Number(r?.penaltyTotal) || 0
  const dpCur = (r: any) => round2((Number(r?.curentTotal) || 0) - penCharged(r?.charges ?? r?.byCategory))
  const dpRest = (r: any) => round2((Number(r?.totalDue) || 0) - dpCur(r) - dpPen(r) - (Number(r?.adjustments) || 0))
  const leadColspan = 1 + infoCount
  // Screen-only sticky-left stack: identity, then whichever of CPI/Pers/Apă are visible, each
  // pinned right after the last so the whole lead block scrolls together as one frozen strip. Fixed
  // widths (not just a max-width) are what make the offsets below exact — narrow on purpose, since
  // these columns hold a name and a couple of short digits, not a paragraph. Mirrors INFO_COL_PX
  // further down (same 50px), kept as its own constant since that one belongs to the print layout's
  // fully separate width budget.
  const STICKY_IDENTITY_PX = 190
  const STICKY_INFO_PX = 50
  const stickyLeftCpi = STICKY_IDENTITY_PX
  const stickyLeftResidents = stickyLeftCpi + (infoVis.cpi ? STICKY_INFO_PX : 0)
  const stickyLeftConsumption = stickyLeftResidents + (infoVis.residents ? STICKY_INFO_PX : 0)
  // Vertical separators between fund groups (Cheltuieli Întreținere, Penalizări, Fond Rulment,
  // Reparații, Reabilitare 1/2/3…), carried down through every row — the header already draws one
  // via groupRuns'/sgRuns' own borderLeft, but only on itself. A band boundary is always also a fund
  // boundary (a band is just a run of contiguous funds), so this single line covers both.
  const fundBoundaryIdx = new Set<number>()
  { let idx = 0; for (const run of groupRuns) { fundBoundaryIdx.add(idx); idx += run.span } }
  // A plain literal, not var(--border, ...): this app's own --border resolves to rgba(0,0,0,.08),
  // an Apple-style hairline that's invisible at the weight these dividers need (confirmed via
  // devtools — a border-left using that token computed to a barely-there 0.667px line once
  // border-collapse got through with it). No --border-strong token exists here to fall back to
  // and there's no dark theme to reconcile, so a plain, clearly visible gray is the honest choice.
  const SEP_COLOR = '#9a9a9a'
  // box-shadow, not border-left: this table is border-collapse:collapse, and collapsed borders on
  // a `position:sticky` cell are a known rendering trap — the browser computes/paints the border
  // against the table's pre-scroll grid, so it can end up a fraction of a pixel wide, the wrong
  // color (as above), or visually left behind while the cell itself scrolls (exactly "linia nu e
  // locked" — the sticky cell moves, its collapsed border doesn't). An inset box-shadow paints as
  // part of the cell's own box, immune to border-collapse, and simply moves with the cell.
  const FUND_SEPARATOR_SHADOW = `inset 2px 0 0 0 ${SEP_COLOR}`
  const colSepStyle = (i: number): React.CSSProperties => (fundBoundaryIdx.has(i) ? { boxShadow: FUND_SEPARATOR_SHADOW } : {})
  // Finer, dashed divider inside the sticky lead block itself (identity vs. the CPI/Pers/Apă info
  // columns, and De plată vs. the repeated identity column) — a lighter touch than the fund
  // separator since it's splitting one logical block, not marking a fund boundary. box-shadow
  // can't do a dashed pattern, so this is a background-image gradient instead — same reasoning as
  // above (both cells this lands on are themselves sticky), and equally immune to border-collapse.
  const DOTTED_SEPARATOR: React.CSSProperties = {
    backgroundImage: `repeating-linear-gradient(to bottom, ${SEP_COLOR} 0 4px, transparent 4px 8px)`,
    backgroundPosition: 'left top', backgroundSize: '2px 100%', backgroundRepeat: 'repeat-y',
  }
  // The identity column repeats at the far right too — past a wide fund section you'd otherwise
  // lose track of which row you're even on. Sticky right:0, same width as the real one; De plată
  // (the actual last data column) shifts its own sticky offset left by that width to sit right
  // before it, exactly mirroring how the left-hand stack stacks identity/CPI/Pers/Apă.
  const TRAILING_UNIT_PX = STICKY_IDENTITY_PX
  // Încasări always reports the prior period's collection cycle (e.g. shows 2026-05's receipts
  // while viewing 2026-06) — no longer spelled out in the header itself, just the plain label.
  const incasariLabel = t('avizier.incasari', 'Încasări')
  // The value a given column would display for a row — reused so sort can target any column,
  // including ones derived at render time (fundTotal/bandTotal/finalTotal).
  const colValue = (r: any, col: Col): number => {
    switch (col.kind) {
      case 'incasari': return isDeplata(col.group) ? (Number(r.payments) || 0) : (Number(r.paymentsByFund?.[col.group.key]) || 0)
      case 'cat': return Number(r.charges?.[col.cat]) || 0
      case 'curente': return isDeplata(col.group) ? dpCur(r) : sumCats(r.charges, col.group.categories)
      case 'restante': return isDeplata(col.group) ? dpRest(r) : (Number(r.soldByFund?.[col.group.key]) || 0)
      case 'penDue': return dpPen(r)
      case 'pen': return Number(r.penaltyByFund?.[col.group.key]?.[col.scope]) || 0
      case 'fundTotal': return round2(sumCats(r.charges, col.group.categories) + (Number(r.soldByFund?.[col.group.key]) || 0))
      case 'bandTotal': return round2(col.bandGroups.reduce((s, g) => s + sumCats(r.charges, g.categories) + (Number(r.soldByFund?.[g.key]) || 0), 0))
      case 'adjustments': return Number(r.adjustments) || 0
      case 'finalTotal': return Number(r.totalDue) || 0
    }
  }
  const sortValueOf = (r: any): number | string => {
    if (sortKey === 'name') return beLabel(r, { publicMode }).primary
    if (sortKey === 'cpi') return Number(r.cpi) || 0
    if (sortKey === 'residents') return Number(r.residents) || 0
    if (sortKey === 'consumption') return Number(r.consumption) || 0
    const col = cols.find((c) => colKey(c) === sortKey)
    return col ? colValue(r, col) : 0
  }
  // Filter (CPI range + explicit hidden units) and sort only affect the row list — the totals row
  // stays the whole-community sum supplied by the backend.
  let displayRows = rows
  if (filterActive) {
    displayRows = displayRows.filter((r) => {
      if (hiddenUnits.has(r.rowKey ?? r.beCode)) return false
      const cpi = Number(r.cpi) || 0
      if (filterCpiMin !== '' && cpi < Number(filterCpiMin)) return false
      if (filterCpiMax !== '' && cpi > Number(filterCpiMax)) return false
      return true
    })
  }
  if (sortKey) {
    displayRows = displayRows.slice().sort((a, b) => {
      const va = sortValueOf(a); const vb = sortValueOf(b)
      const cmp = typeof va === 'string' ? va.localeCompare(vb as string) : (Number(va) - Number(vb))
      return sortDir === 'asc' ? cmp : -cmp
    })
  }
  // Proprietar mode: interleave a multi-unit BE's expanded member-unit rows (row.unitBreakdown,
  // from the backend) right after their parent — flattened once here so the table body below
  // stays a single, uniform .map() over rows that already know their own indent level.
  const renderRows: Array<{ row: any; indent: boolean }> = []
  for (const r of displayRows) {
    renderRows.push({ row: r, indent: false })
    if (groupBy === 'entity' && r.unitBreakdown?.length && expandedBe.has(r.beCode)) {
      for (const ur of r.unitBreakdown) renderRows.push({ row: ur, indent: true })
    }
  }

  // Print renders one fully static page with the on-screen columns (current zoom/collapse state) —
  // "the whole table, with every unit",
  // regardless of any active filter or per-row collapse, so it always uses every row from the
  // (already print-forced, see handlePrint) entity-view data, every multi-unit BE force-expanded.
  const printRenderRows: Array<{ row: any; indent: boolean }> = []
  for (const r of rows) {
    printRenderRows.push({ row: r, indent: false })
    if (r.unitBreakdown?.length) {
      for (const ur of r.unitBreakdown) printRenderRows.push({ row: ur, indent: true })
    }
  }
  // Mirrors the live header switch's label text (not its interactive affordances — sort/collapse/
  // expand icons/click handlers make no sense on paper) so print can never say something different
  // from what the same column would be labeled on screen.
  const colHeaderLabel = (col: Col, expandedSet: Set<string>): string => {
    switch (col.kind) {
      case 'incasari': return incasariLabel
      case 'cat': return catLabel(col.cat)
      case 'curente': {
        const expandable = !isDeplata(col.group) && col.group.categories.length > 1
        const isExpandedTail = expandable && expandedSet.has(col.group.key)
        return isExpandedTail ? t('avizier.total', 'Total') : t('avizier.curente', 'Curente')
      }
      case 'restante': return t('avizier.soldPrec', 'Restanțe')
      case 'pen': return col.scope === 'total' ? t('avizier.penTotalShort', 'Penaliz. restante') : t('avizier.penMonthShort', 'Penaliz. curente')
      case 'adjustments': return t('avizier.adjustments', 'Ajustări')
      case 'penDue': return t('avizier.penDue', 'Penalități')
      default: return t('avizier.total', 'Total') // fundTotal | bandTotal | finalTotal
    }
  }
  // One page at the current zoom level, sized to fit the entire table on a single A3-landscape
  // sheet at the largest legible font. The print table uses
  // `table-layout:fixed` with an explicit `<colgroup>` (below) instead of the browser's normal
  // content-driven auto layout: auto layout has no single column that can "give" — nowrap numeric
  // cells refuse to shrink, so once a page has enough columns to exceed the physical page width,
  // ALL the necessary shrinking gets dumped onto whichever one cell is still allowed to wrap (the
  // identity column), which can cascade into that column wrapping to 3-4 lines and wildly
  // inflating every row's height in a way that has nothing to do with the font size actually
  // chosen. Fixed layout makes column widths a deterministic function of the page's physical
  // width and the column count — never the browser's content-fitting heuristics — so width can
  // never silently blow up the height budget.
  // Margins here are deliberately generous (not just a couple % like a normal print margin): a
  // real headless print (page-break-driven pagination confirmed correct in isolation — see
  // fix-avizier-print-multipage session notes) of oversized content showed that any page whose
  // *actual* rendered height exceeds the physical page — even slightly — spills onto an extra
  // page, silently breaking the "4 pages" promise instead of just being a bit cozy. Since this
  // height is only ever estimated from an on-screen DOM clone (there's no way to safely measure
  // real print-engine layout from here), that estimate needs real headroom against whatever
  // print-specific layout differences it doesn't capture, not just a rounding buffer.
  const usableWidthPx = 1512 * 0.94
  const usableHeightPx = 1047 * 0.85
  const IDENTITY_COL_PX = 208 // ~55mm — fixed width for the Proprietar/Unitatea column; a rare very
  // long shared-unit label wraps to 2 lines within this budget rather than widening the column
  const INFO_COL_PX = 50 // ~13mm — fixed width for each of CPI/Pers/Apa, short 1-6 digit numbers
  // Widest real number this table renders (measured: a 6-figure fund total, "168.254,10" ≈ 67px at
  // an 11px reference font) sets how narrow a data column can get before that number would clip.
  // +10% to cover the TOTAL row specifically: it's bold, and bold digits measure wider than the
  // regular weight this was measured in — without the margin, only the totals row's biggest sums
  // clipped by a couple of px.
  const PX_PER_FONT_UNIT_FOR_NUMBERS = (67 / 11) * 1.1
  // These height coefficients (unlike the width one above) are absolute px measured AT a 6px
  // reference font — a small one deliberately chosen so measuring it involved no risk of the
  // identity column wrapping and inflating the sample (see fix-avizier-print-multipage session
  // notes): 182px of fixed overhead (title + 3 header rows + totals row + signatures) plus ~11.6px
  // per single-line data row, both level-invariant since neither the header's own height nor a
  // row's height depends on how many fund columns are on the page.
  const REF_FONT = 6
  const pxOverheadAtRef = 182
  const pxPerDataRowAtRef = 11.6
  const dataRows = printRenderRows.length
  const heightDrivenFont = (usableHeightPx * REF_FONT) / (pxOverheadAtRef + pxPerDataRowAtRef * dataRows)
  const infoColsCount = (infoVis.cpi ? 1 : 0) + (infoVis.residents ? 1 : 0) + (infoVis.consumption ? 1 : 0)
  // Print = one page, exactly the columns on screen: the current zoom level and every band/fund/
  // category collapsed or expanded by hand (the live state, not a synthetic per-level one).
  const printPages = [zoomLevel].map((level) => {
    const sets = { collapsedBands, collapsedFunds, expanded }
    const { cols: pCols, sgRuns: pSgRuns, groupRuns: pGroupRuns } = buildCols(sets.collapsedBands, sets.collapsedFunds, sets.expanded)
    const dataColWidthPx = (usableWidthPx - IDENTITY_COL_PX - infoColsCount * INFO_COL_PX) / pCols.length
    const widthDrivenFont = dataColWidthPx / PX_PER_FONT_UNIT_FOR_NUMBERS
    // No lower clamp above what width/height actually allow: the most-expanded zoom level
    // legitimately needs the smallest font on a table this wide (that's the fundamental trade-off
    // of showing every fund's every category on one A3 sheet), and forcing a floor here previously
    // caused those columns to visually overflow instead of just being smaller.
    const fontSize = Math.max(4.5, Math.min(22, Math.min(heightDrivenFont, widthDrivenFont)))
    const colWidthPct = {
      identity: (IDENTITY_COL_PX / usableWidthPx) * 100,
      info: (INFO_COL_PX / usableWidthPx) * 100,
      data: (dataColWidthPx / usableWidthPx) * 100,
    }
    return { level, cols: pCols, sgRuns: pSgRuns, groupRuns: pGroupRuns, expanded: sets.expanded, collapsedFunds: sets.collapsedFunds, fontSize, colWidthPct }
  })

  return (
    <div
      className="stack"
      style={fullscreen
        ? { gap: 12, position: 'fixed', inset: 0, zIndex: 800, background: 'var(--bg, #fff)', padding: 16, overflow: 'auto' }
        // The table below is wider than the viewport (many fund columns) and scrolls within its own
        // card — but without an explicit width here, this whole column shrink-wraps to that width too,
        // dragging the header/toolbar off-screen to the right along with it. minWidth:0 lets a flex
        // child actually shrink below its content's natural width instead of overriding it.
        : { gap: 12, width: '100%', minWidth: 0 }}
    >
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 16, minWidth: 0 }}>
        <div className="stack" style={{ gap: 2 }}>
          <div className="row" style={{ gap: 10, alignItems: 'center' }}>
            <h2 style={{ margin: 0, fontSize: 22, fontWeight: 700, letterSpacing: -0.2 }}>{t('avizier.title', 'Avizier')}</h2>
            {data?.period?.status ? <span className={`badge ${data.period.status === 'CLOSED' ? 'secondary' : 'tertiary'}`}>{data.period.status}</span> : null}
          </div>
          <div className="muted" style={{ fontSize: 16 }}>{t('avizier.list', 'Listă de întreținere')} · {periodLabel(data?.period?.code || period)}</div>
        </div>
        <div className="row" style={{ gap: 22, alignItems: 'flex-start', flexWrap: 'wrap' }}>
          {/* Data afișării / Scadență moved to the global PeriodSelectorBar (shared by every tab). */}
          <button type="button" className="btn small" style={{ borderRadius: 999, background: 'none', color: 'var(--text, #111111)', borderColor: 'var(--border, #e5e5e5)' }}
            onClick={handlePrint} title={t('avizier.print', 'Printează')}>
            🖨 {t('avizier.print', 'Printează')}
          </button>
        </div>
      </div>

      {/* The global period selector sits under the fullscreen overlay, so in fullscreen the panel shows
          its own month navigation (driving that same shared selection) — every view setting is local
          state here and survives the switch. */}
      <div className="row" style={{ justifyContent: useSharedPeriod && !fullscreen ? 'flex-end' : 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        {(!useSharedPeriod || fullscreen) && (
          <div className="row" style={{ gap: 4, alignItems: 'center' }}>
            <button type="button" className="btn ghost small" disabled={periodIdx < 0 || periodIdx >= periods.length - 1}
              onClick={() => goPeriod(1)} title={t('avizier.prevPeriod', 'Perioada anterioară')} aria-label={t('avizier.prevPeriod', 'Perioada anterioară')}>‹</button>
            <select className="input" value={period} onChange={(e) => setPeriod(e.target.value)}>
              {periods.map((p) => <option key={p.code} value={p.code}>{p.code} ({p.status})</option>)}
            </select>
            <button type="button" className="btn ghost small" disabled={periodIdx <= 0}
              onClick={() => goPeriod(-1)} title={t('avizier.nextPeriod', 'Perioada următoare')} aria-label={t('avizier.nextPeriod', 'Perioada următoare')}>›</button>
          </div>
        )}
        <div className="row" style={{ gap: 8, alignItems: 'center' }}>
          {!RO && (
            <div className="row" style={{ gap: 4, alignItems: 'center' }}>
              <button type="button" className={!associationView && groupBy === 'entity' ? 'btn primary small' : 'btn secondary small'} onClick={() => { setAssociationView(false); setGroupBy('entity') }}
                title={t('avizier.entityOwnerHint', 'Restanțe și Total de plată sunt disponibile doar în acest mod (sunt ținute per proprietar, nu per unitate)')}>
                {t('avizier.entityOwner', 'Proprietar')}
              </button>
              <button type="button" className={!associationView && groupBy === 'unit' ? 'btn primary small' : 'btn secondary small'} onClick={() => { setAssociationView(false); setGroupBy('unit') }}>
                {t('avizier.entityUnit', 'Unitatea')}
              </button>
              {/* "Grup Unități" (groupBy === 'group') removed from the UI per request — the backend
                  mode still exists (FinanceService.avizier), just no longer reachable from here. */}
              <button type="button" className={associationView ? 'btn primary small' : 'btn secondary small'} onClick={() => setAssociationView(true)}>
                {t('avizier.viewAssociation', 'Asociație')}
              </button>
            </div>
          )}
          {(data?.groups ?? []).some((g: any) => g.dimension) && (
            <div className="row" role="group" aria-label={t('avizier.bandBy', 'Grupează coloanele pe')} style={{ gap: 4, alignItems: 'center' }}>
              <button type="button" className={bandBy === 'funds' ? 'btn primary small' : 'btn secondary small'} aria-pressed={bandBy === 'funds'} onClick={() => setBandBy('funds')}>
                {t('avizier.bandFunds', 'Fonduri')}
              </button>
              <button type="button" className={bandBy === 'dims' ? 'btn primary small' : 'btn secondary small'} aria-pressed={bandBy === 'dims'} onClick={() => setBandBy('dims')}
                title={t('avizier.bandDimsHint', 'Operațional (Întreținere + Penalități) · Tactic (Rulment, Reparații) · Strategic (Reabilitare 1–3)')}>
                {t('avizier.bandDims', 'Dimensiuni')}
              </button>
            </div>
          )}
          <div className="row" style={{ gap: 0, alignItems: 'center', border: '1px solid var(--border, #e5e5e5)', borderRadius: 999, padding: '2px 2px' }}>
            <button type="button" onClick={() => applyZoom(zoomLevel - 1)} disabled={zoomLevel <= 0}
              title={t('avizier.zoomOut', 'Comprimă o treaptă')} aria-label={t('avizier.zoomOut', 'Comprimă o treaptă')}
              style={{ background: 'none', border: 'none', width: 24, height: 24, borderRadius: '50%', cursor: zoomLevel <= 0 ? 'default' : 'pointer', color: zoomLevel <= 0 ? 'var(--border, #ccc)' : 'var(--text, #111111)', fontSize: 17, lineHeight: 1 }}>
              −
            </button>
            <span style={{ fontSize: 15, color: 'var(--muted, #666)', padding: '0 6px' }}>{t('avizier.zoom', 'Zoom')}</span>
            <button type="button" onClick={() => applyZoom(zoomLevel + 1)} disabled={zoomLevel >= 3}
              title={t('avizier.zoomIn', 'Detaliază o treaptă')} aria-label={t('avizier.zoomIn', 'Detaliază o treaptă')}
              style={{ background: 'none', border: 'none', width: 24, height: 24, borderRadius: '50%', cursor: zoomLevel >= 3 ? 'default' : 'pointer', color: zoomLevel >= 3 ? 'var(--border, #ccc)' : 'var(--text, #111111)', fontSize: 17, lineHeight: 1 }}>
              +
            </button>
          </div>
          <button
            type="button"
            className="btn ghost small"
            onClick={() => setPublicMode((v) => !v)}
            title={t('avizier.publicToggle', 'Mod public: ascunde numele proprietarilor (GDPR) pentru afișare/print')}
            aria-pressed={!publicMode}
            style={{ borderRadius: 999 }}
          >
            {!publicMode ? '☑ ' : '☐ '}{t('avizier.publicOff', 'Nume')}
          </button>
          {!RO && riskData ? (
            <button
              type="button"
              className="btn ghost small"
              onClick={() => setRiskTotalOpen(true)}
              title={t('avizier.riskTotalHint', 'Sumele totale pe nivel de risc, și minimul de plată pentru a evita fiecare prag')}
            >
              {t('avizier.riskTotalBtn', 'Risc total')}
            </button>
          ) : null}
          <button
            type="button"
            className="btn ghost small"
            onClick={() => setShowInfo((v) => !v)}
            title={t('avizier.infoToggle', 'Arată/ascunde coloanele informative (CPI, persoane, consum apă)')}
            aria-pressed={showInfo}
            style={{ borderRadius: 999 }}
          >
            {showInfo ? '☑ ' : '☐ '}{t('avizier.info', 'Info')}
          </button>
          <button
            type="button"
            className="btn ghost small"
            onClick={() => setShowIncasari((v) => !v)}
            title={t('avizier.incasariToggle', 'Arată/ascunde coloana de încasări')}
            aria-pressed={showIncasari}
            style={{ borderRadius: 999 }}
          >
            {showIncasari ? '☑ ' : '☐ '}{t('avizier.incasari', 'Încasări')}
          </button>
          <button
            type="button"
            className="btn ghost small"
            onClick={() => setHideRestante((v) => !v)}
            title={t('avizier.restanteToggle', 'Ascunde/arată coloanele de restanțe')}
            aria-pressed={hideRestante}
            style={{ borderRadius: 999 }}
          >
            {hideRestante ? '☑ ' : '☐ '}{t('avizier.hideRestante', 'Ascunde Restanțe')}
          </button>
          <button
            type="button"
            className="btn ghost small"
            onClick={() => setFullscreen((v) => !v)}
            title={fullscreen ? t('avizier.exitFullscreen', 'Ieși din ecran complet (Esc)') : t('avizier.fullscreen', 'Ecran complet')}
            aria-label={fullscreen ? t('avizier.exitFullscreen', 'Ieși din ecran complet') : t('avizier.fullscreen', 'Ecran complet')}
            style={{ borderRadius: 999 }}
          >
            {fullscreen ? '🗗 ' + t('avizier.exit', 'Închide') : '⛶ ' + t('avizier.fullscreen', 'Ecran complet')}
          </button>
        </div>
      </div>

      {isCensor && data?.period?.status === 'PREPARED' && (
        <div className="card soft row" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
          <div className="stack" style={{ gap: 2 }}>
            <strong>{t('avizier.signoffTitle', 'Semnătură cenzor')}</strong>
            <span className="muted" style={{ fontSize: 16 }}>{t('avizier.signoffHint', 'Verificați lista și aprobați sau respingeți închiderea perioadei.')}</span>
          </div>
          <div className="row" style={{ gap: 8, alignItems: 'center' }}>
            {signMsg && <span className="muted">{signMsg}</span>}
            <button className="btn primary small" type="button" disabled={!!signBusy} onClick={() => signOff('approve')}>
              {signBusy === 'approve' ? t('common.loading', '…') : t('avizier.approve', 'Aprobă închiderea')}
            </button>
            <button className="btn ghost small" type="button" disabled={!!signBusy} onClick={() => signOff('reject')}>
              {signBusy === 'reject' ? t('common.loading', '…') : t('avizier.reject', 'Respinge')}
            </button>
          </div>
        </div>
      )}

      {associationView ? (
        <AvizierAssociationTable communityId={communityId} avizierBase={avizierBase} period={period} />
      ) : loading && !data ? <div className="empty">{t('common.loading', 'Loading…')}</div> : !rows.length ? (
        <div className="empty">{t('avizier.none', 'No data for this period.')}</div>
      ) : !displayRows.length ? (
        <div className="empty">{t('avizier.filterNone', 'Niciun apartament nu corespunde filtrului.')}</div>
      ) : (
        // flex:1 + minHeight:0 lets this card grow to fill whatever vertical space its flex
        // parent actually has (the .stack becomes a real flex column with height only in
        // fullscreen mode, where inset:0 gives it one) so the table reaches all the way down to
        // the sticky signatures footer instead of shrink-wrapping to its own row count and
        // leaving a gap above it. The 70vh cap only applies in the embedded (non-fullscreen) view,
        // which has no bounded parent height to fill anyway (flex:1 is a no-op there) — capping it
        // there keeps the panel from growing arbitrarily tall on a page with room to spare. In
        // fullscreen the cap must NOT apply: 70vh is routinely smaller than the space actually
        // available (100vh minus the toolbar/title/footer chrome), and a cap smaller than the real
        // budget is exactly what left a visible gap above the signatures before this fix.
        // While another month loads the previous table stays mounted (dimmed), so the scroll position
        // and every expand/collapse/sort setting carry over to the new month.
        <div className="card" ref={fitBoxRef} style={{
          overflowX: fitMode ? 'hidden' : 'auto', overflowY: fitMode ? 'hidden' : 'auto', flex: 1, minHeight: 0,
          maxHeight: fullscreen ? undefined : '70vh', padding: 0, minWidth: 0,
          opacity: loading ? 0.55 : 1, transition: 'opacity 120ms',
        }}>
          {/* Fit mode (fullscreen): CSS zoom shrinks/grows the whole table to the card — see fitScale. */}
          <div style={fitMode ? { zoom: fitScale } : undefined}>
          <table ref={fitTableRef} className={fitMode ? 'avz-table avz-fit' : 'avz-table'} style={{ width: '100%', borderCollapse: 'collapse', fontSize: 17 }}>
            <thead style={{ position: 'sticky', top: 0, zIndex: 5 }}>
              <tr style={{ background: 'var(--muted-bg, #f4f4f5)' }}>
                <th style={{ position: 'sticky', left: 0, zIndex: 2, background: 'var(--muted-bg, #f4f4f5)' }} colSpan={leadColspan} />
                {sgRuns.map((run, i) => {
                  const collapsible = run.key !== '_'
                  const isCollapsed = collapsedBands.has(run.key)
                  return (
                    <th key={`bd${i}`} colSpan={run.span}
                      onClick={collapsible ? () => toggleBand(run.key) : undefined}
                      title={collapsible ? t('avizier.collapseBand', 'Restrânge/extinde tot grupul') : undefined}
                      style={{
                        padding: '4px 10px', textAlign: 'center', fontSize: 15, textTransform: 'uppercase', letterSpacing: 0.3, fontWeight: 600,
                        color: isCollapsed ? 'var(--accent, #0e4d6b)' : 'var(--muted, #666)', cursor: collapsible ? 'pointer' : 'default',
                        boxShadow: (i === 0 || run.label) ? FUND_SEPARATOR_SHADOW : 'none',
                      }}>
                      {collapsible ? (isCollapsed ? '+ ' : '− ') : ''}{run.label}
                    </th>
                  )
                })}
                <th className="avz-trailing" style={{ position: 'sticky', right: 0, zIndex: 2, background: 'var(--muted-bg, #f4f4f5)', width: TRAILING_UNIT_PX }} />
              </tr>
              <tr style={{ background: 'var(--muted-bg, #f4f4f5)' }}>
                <th style={{ position: 'sticky', left: 0, zIndex: 2, background: 'var(--muted-bg, #f4f4f5)' }} colSpan={leadColspan} />
                {groupRuns.map((run, i) => (
                  <th key={`gr${i}`} colSpan={run.span}
                    onClick={run.kind === 'fund' ? () => toggleFund(run.key) : undefined}
                    title={run.kind === 'fund' ? t('avizier.collapseFund', 'Restrânge/extinde acest fond') : undefined}
                    style={{
                      padding: '4px 10px', textAlign: 'center', fontSize: 15, fontWeight: 500,
                      color: run.kind === 'fund' && collapsedFunds.has(run.key) ? 'var(--accent, #0e4d6b)' : 'var(--muted, #666)',
                      cursor: run.kind === 'fund' ? 'pointer' : 'default', boxShadow: FUND_SEPARATOR_SHADOW,
                    }}>
                    {run.kind === 'fund' ? `${collapsedFunds.has(run.key) ? '+' : '−'} ${run.label}` : ''}
                  </th>
                ))}
                <th className="avz-trailing" style={{ position: 'sticky', right: 0, zIndex: 2, background: 'var(--muted-bg, #f4f4f5)', width: TRAILING_UNIT_PX }} />
              </tr>
              <tr style={{ textAlign: 'right', background: 'var(--muted-bg, #f4f4f5)' }}>
                <th style={{ textAlign: 'left', padding: '8px 10px', position: 'sticky', left: 0, zIndex: 2, background: 'var(--muted-bg, #f4f4f5)', width: STICKY_IDENTITY_PX, maxWidth: STICKY_IDENTITY_PX }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                    {groupBy === 'entity' ? t('avizier.entityOwner', 'Proprietar') : groupBy === 'unit' ? t('avizier.entityUnit', 'Unitatea') : t('avizier.entityGroup', 'Grup Unități')}
                    <SortIcon k="name" />
                    <button type="button"
                      onClick={(e) => {
                        const r = e.currentTarget.getBoundingClientRect()
                        setFilterAnchor({ top: r.bottom + 6, left: r.left })
                        setFilterOpen((v) => !v)
                      }}
                      title={t('avizier.filter', 'Filtrează')}
                      style={{ background: 'none', border: 'none', padding: '0 0 0 4px', cursor: 'pointer', fontSize: 16, color: filterActive ? 'var(--accent, #0e4d6b)' : 'var(--border, #ccc)' }}>
                      ▽
                    </button>
                  </span>
                </th>
                {infoVis.cpi && <th style={{ ...TH_WRAP, padding: '8px 10px', color: 'var(--muted, #666)', fontWeight: 400, position: 'sticky', left: stickyLeftCpi, zIndex: 2, background: 'var(--muted-bg, #f4f4f5)', width: STICKY_INFO_PX, maxWidth: STICKY_INFO_PX, ...DOTTED_SEPARATOR }} title={t('avizier.cpiHint', 'Cotă-parte indiviză')}><HLabel2 label={t('avizier.cpiLabel', 'CPI')} unit={t('avizier.cpiUnit', '[%]')} sortKey="cpi" /></th>}
                {infoVis.residents && <th style={{ ...TH_WRAP, padding: '8px 10px', color: 'var(--muted, #666)', fontWeight: 400, position: 'sticky', left: stickyLeftResidents, zIndex: 2, background: 'var(--muted-bg, #f4f4f5)', width: STICKY_INFO_PX, maxWidth: STICKY_INFO_PX }} title={t('avizier.persHint', 'Număr persoane')}><HLabel2 label={t('avizier.persLabel', 'Pers')} unit={t('avizier.persUnit', '[#]')} sortKey="residents" /></th>}
                {infoVis.consumption && <th style={{ ...TH_WRAP, padding: '8px 10px', color: 'var(--muted, #666)', fontWeight: 400, position: 'sticky', left: stickyLeftConsumption, zIndex: 2, background: 'var(--muted-bg, #f4f4f5)', width: STICKY_INFO_PX, maxWidth: STICKY_INFO_PX }} title={t('avizier.apaHint', 'Consum apă (mc)')}><HLabel2 label={t('avizier.apaLabel', 'Apa')} unit={t('avizier.apaUnit', '[m3]')} sortKey="consumption" /></th>}
                {cols.map((col, i) => {
                  if (col.kind === 'incasari') return (
                    <th key={`i${i}`} style={{ ...TH_WRAP, padding: '8px 10px', color: 'var(--muted, #666)', fontStyle: 'italic' }}><HLabel>{incasariLabel}<SortIcon k={colKey(col)} /></HLabel></th>
                  )
                  if (col.kind === 'cat') return (
                    <th key={`c${i}`} style={{ ...TH_WRAP, padding: '8px 10px', fontWeight: 400, color: 'var(--muted, #666)' }}><HLabel>{catLabel(col.cat)}<SortIcon k={colKey(col)} /></HLabel></th>
                  )
                  if (col.kind === 'curente') {
                    const expandable = !isDeplata(col.group) && col.group.categories.length > 1
                    const isExpandedTail = expandable && expanded.has(col.group.key)
                    return (
                      <th key={`cu${i}`} style={{ ...TH_WRAP, padding: '8px 10px' }}>
                        <HLabel>
                          {expandable ? (
                            <button type="button" onClick={() => toggleGroup(col.group.key)} title={t('avizier.expand', 'Detaliază')}
                              style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'inherit', font: 'inherit', fontWeight: isExpandedTail ? 700 : 400 }}>
                              {isExpandedTail ? '− ' : '+ '}{isExpandedTail ? t('avizier.total', 'Total') : t('avizier.curente', 'Curente')}
                            </button>
                          ) : t('avizier.curente', 'Curente')}
                          <SortIcon k={colKey(col)} />
                        </HLabel>
                      </th>
                    )
                  }
                  if (col.kind === 'restante') return (
                    <th key={`r${i}`} style={{ ...TH_WRAP, padding: '8px 10px', color: 'var(--muted, #666)' }}><HLabel>{t('avizier.soldPrec', 'Restanțe')}<SortIcon k={colKey(col)} /></HLabel></th>
                  )
                  if (col.kind === 'fundTotal') return (
                    <th key={`ft${i}`} style={{ ...TH_WRAP, padding: '8px 10px', fontWeight: 700 }}><HLabel>{t('avizier.total', 'Total')}<SortIcon k={colKey(col)} /></HLabel></th>
                  )
                  if (col.kind === 'bandTotal') return (
                    <th key={`bt${i}`} style={{ ...TH_WRAP, padding: '8px 10px', fontWeight: 700 }} title={t('avizier.bandCollapsedHint', 'Grup restrâns — sumă pe toate fondurile din grup')}>
                      <HLabel>{t('avizier.total', 'Total')}<SortIcon k={colKey(col)} /></HLabel>
                    </th>
                  )
                  if (col.kind === 'penDue') return (
                    <th key={`pd${i}`} style={{ ...TH_WRAP, padding: '8px 10px', color: '#b45309' }} title={t('avizier.penDueHint', 'Penalități totale: restante + calculate luna aceasta')}><HLabel>{t('avizier.penDue', 'Penalități')}<SortIcon k={colKey(col)} /></HLabel></th>
                  )
                  if (col.kind === 'adjustments') return (
                    <th key={`a${i}`} style={{ ...TH_WRAP, padding: '8px 10px' }} title={t('avizier.adjustmentsHint', 'Corecții fără numerar (ex. scutire penalizări)')}><HLabel>{t('avizier.adjustments', 'Ajustări')}<SortIcon k={colKey(col)} /></HLabel></th>
                  )
                  return (
                    <th key={`fin${i}`} style={{
                      ...TH_WRAP, padding: '8px 10px', fontWeight: 700,
                      ...(i === cols.length - 1 ? { position: 'sticky' as const, right: TRAILING_UNIT_PX, zIndex: 1, background: 'var(--muted-bg, #f4f4f5)' } : {}),
                    }}><HLabel>{t('avizier.total', 'Total')}<SortIcon k={colKey(col)} /></HLabel></th>
                  )
                  // Fund-boundary separator: cloned onto whichever element the branch above returned,
                  // rather than threading a border prop through every branch individually.
                }).map((el, i) => (fundBoundaryIdx.has(i) ? React.cloneElement(el, { style: { ...(el as React.ReactElement<any>).props.style, ...colSepStyle(i) } }) : el))}
                <th className="avz-trailing" style={{ textAlign: 'left', padding: '8px 10px', position: 'sticky', right: 0, zIndex: 2, background: 'var(--muted-bg, #f4f4f5)', width: TRAILING_UNIT_PX, maxWidth: TRAILING_UNIT_PX, ...DOTTED_SEPARATOR }}>
                  {groupBy === 'entity' ? t('avizier.entityOwner', 'Proprietar') : groupBy === 'unit' ? t('avizier.entityUnit', 'Unitatea') : t('avizier.entityGroup', 'Grup Unități')}
                </th>
              </tr>
            </thead>
            <tbody style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
              {renderRows.map(({ row: r, indent }, rowIdx) => {
                const rowKey = r.rowKey ?? r.beCode
                const hov = hoverBe === rowKey
                const zebraBg = rowIdx % 2 === 1 ? 'var(--muted-bg, #fafafa)' : 'var(--bg, #fff)'
                const rowBg = indent ? 'var(--muted-bg, #f7f7f8)' : (hov ? 'var(--hover-bg, #eef4ff)' : zebraBg)
                // Row shape (displayName/units/beName/beCode) already matches beLabel()'s contract —
                // the backend resolves "Unitatea"/"Grup Unități" grouping and Contact Principal
                // itself now (FinanceService.avizier), including the red "contactMismatch" case
                // (a physical group whose units don't agree, e.g. a box sold separately from its
                // apartment). `beCode` here still names the real billing entity for the drilldowns
                // below — it stays stable even when the display axis is the unit/group.
                const l = beLabel(r, { publicMode })
                const secondary = publicMode ? undefined : l.secondary
                const expandable = !indent && groupBy === 'entity' && r.unitBreakdown?.length
                const isExpanded = expandable && expandedBe.has(r.beCode)
                return (
                <tr key={rowKey} onMouseEnter={() => setHoverBe(rowKey)} onMouseLeave={() => setHoverBe(null)}
                  style={{ borderTop: indent ? 'none' : '1px solid var(--border, #eee)', textAlign: 'center', background: rowBg }}>
                  <td style={{ textAlign: 'left', padding: indent ? '4px 10px 4px 26px' : '6px 10px', position: 'sticky', left: 0, zIndex: 2, background: indent ? rowBg : (hov ? 'var(--hover-bg, #eef4ff)' : zebraBg),
                      width: STICKY_IDENTITY_PX, maxWidth: STICKY_IDENTITY_PX, overflow: 'hidden', textOverflow: 'ellipsis' }}
                    title={`${l.primary}${secondary ? ' · ' + secondary : ''}`}>
                    {!indent && editBe?.be === r.beCode ? (
                      <span className="row" style={{ gap: 4, alignItems: 'center' }}>
                        <input className="input" autoFocus value={editBe.value} placeholder={beLabel({ ...r, displayName: null }).primary}
                          onChange={(e) => setEditBe({ be: r.beCode, value: e.target.value })}
                          onKeyDown={(e) => { if (e.key === 'Enter') saveDisplayName(); if (e.key === 'Escape') setEditBe(null) }}
                          style={{ fontSize: 16, padding: '2px 4px', width: 150 }} />
                        <button type="button" className="btn ghost small" onClick={saveDisplayName} title={t('common.save', 'Salvează')}>✓</button>
                      </span>
                    ) : (
                      <span style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                        <span>
                          {expandable ? (
                            <button type="button" onClick={() => toggleExpandedBe(r.beCode)}
                              title={isExpanded ? t('avizier.collapseUnits', 'Ascunde unitățile') : t('avizier.expandUnits', 'Arată unitățile')}
                              style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0, marginRight: 4, fontSize: 15, color: 'var(--muted, #666)' }}>
                              {isExpanded ? '▾' : '▸'}
                            </button>
                          ) : null}
                          {!indent ? <RowRiskDot r={r} /> : null}
                          {RO || indent ? (
                            <span style={{ fontWeight: indent ? 400 : 600, fontSize: indent ? 12 : undefined }}>{l.primary}</span>
                          ) : (
                            <button type="button" onClick={() => openSold(r.beCode, r)} title={t('avizier.rowDetail', 'Vezi restanțe/încasări pe fonduri')}
                              style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'inherit', font: 'inherit', fontWeight: 600, textDecoration: 'underline dotted' }}>
                              {l.primary}
                            </button>
                          )}
                          {indent && r.trusted === false ? (
                            <span title={t('avizier.unitEstimateHint', 'Restanțe necunoscute la nivel de unitate pentru această perioadă — doar taxele curente sunt reale aici')} style={{ marginLeft: 6, fontSize: 15, opacity: 0.6 }}>🔗</span>
                          ) : null}
                          {!indent && !RO && r.sharedWithUnits?.length ? (
                            <button type="button" onClick={(e) => { e.stopPropagation(); openSold(r.beCode, r) }}
                              title={`${t('avizier.sharedArrearsHint', 'Restanțe comune cu')} ${r.sharedWithUnits.map(shortUnit).join(', ')} — ${t('avizier.entityOwner', 'Proprietar')}`}
                              style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0, marginLeft: 6, fontSize: 15, opacity: 0.7 }}>
                              🔗
                            </button>
                          ) : null}
                          {!indent && r.inheritedFrom ? (
                            <span title={`${t('avizier.inheritedFromHint', 'Include')} ${money(r.inheritedFrom.total)} RON ${t('avizier.inheritedFromHint2', 'restanță moștenită de la')} ${r.inheritedFrom.beName}`}
                              style={{ marginLeft: 6, fontSize: 15, opacity: 0.7, cursor: 'help' }}>
                              ↩
                            </span>
                          ) : null}
                          {!indent && isAdmin && hov && !publicMode ? <button type="button" title={t('avizier.rename', 'Redenumește')}
                            onClick={(e) => { e.stopPropagation(); setEditBe({ be: r.beCode, value: r.displayName || '' }) }}
                            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--link, #0e4d6b)', fontSize: 15, marginLeft: 6, padding: 0 }}>✎</button> : null}
                          {!indent && isAdmin && hov && !publicMode ? <button type="button" title={t('avizier.renameFromPeriod', 'Redenumește de la o perioadă')}
                            onClick={(e) => { e.stopPropagation(); setRenamingBe({ be: r.beCode, displayName: r.displayName || '' }); setRenameEffectiveFrom(data?.period?.code || ''); setRenameError(null) }}
                            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--link, #0e4d6b)', fontSize: 15, marginLeft: 4, padding: 0 }}>🕐</button> : null}
                        </span>
                        {/* Complementary name (unit's owner, or owner's unit code) on its own line below
                            the row's primary label — see beLabel()'s {primary, secondary} contract. */}
                        {secondary ? <span style={r.contactMismatch ? { color: 'var(--danger, #d32f2f)', fontWeight: 600, fontSize: 15 } : { fontSize: 15 }} className={r.contactMismatch ? undefined : 'muted'}>{secondary}</span> : null}
                      </span>
                    )}
                  </td>
                  {infoVis.cpi && <td style={{ padding: '6px 10px', color: 'var(--muted, #666)', position: 'sticky', left: stickyLeftCpi, zIndex: 2, background: indent ? rowBg : (hov ? 'var(--hover-bg, #eef4ff)' : zebraBg), width: STICKY_INFO_PX, maxWidth: STICKY_INFO_PX, ...DOTTED_SEPARATOR }}>{r.cpi != null ? money(r.cpi) : ''}</td>}
                  {infoVis.residents && <td style={{ padding: '6px 10px', color: 'var(--muted, #666)', position: 'sticky', left: stickyLeftResidents, zIndex: 2, background: indent ? rowBg : (hov ? 'var(--hover-bg, #eef4ff)' : zebraBg), width: STICKY_INFO_PX, maxWidth: STICKY_INFO_PX }}>{r.residents != null ? r.residents : ''}</td>}
                  {infoVis.consumption && <td style={{ padding: '6px 10px', color: 'var(--muted, #666)', position: 'sticky', left: stickyLeftConsumption, zIndex: 2, background: indent ? rowBg : (hov ? 'var(--hover-bg, #eef4ff)' : zebraBg), width: STICKY_INFO_PX, maxWidth: STICKY_INFO_PX }}>{r.consumption != null ? money(r.consumption) : ''}</td>}
                  {cols.map((col, i) => {
                    if (col.kind === 'incasari') {
                      // The grand-total band's own Încasări carries the payments-journal drilldown —
                      // it's the only place that number appears now.
                      if (isDeplata(col.group)) return (
                        <td key={`i${i}`} style={{ padding: '6px 10px', color: 'var(--muted, #666)', fontStyle: 'italic' }}>{r.payments ? (RO ? money(r.payments) : (
                          <button type="button" onClick={() => openPayments(r.beCode)} title={t('avizier.paymentsLog', 'Jurnal încasări')}
                            style={{ background: 'none', border: 'none', padding: 0, font: 'inherit', fontStyle: 'italic', color: 'var(--link, #0e4d6b)', cursor: 'pointer', textDecoration: 'underline dotted' }}>
                            {money(r.payments)}
                          </button>
                        )) : ''}</td>
                      )
                      const v = r.paymentsByFund?.[col.group.key]
                      return <td key={`i${i}`} style={{ padding: '6px 10px', color: 'var(--muted, #666)', fontStyle: 'italic' }}>{v ? money(v) : ''}</td>
                    }
                    if (col.kind === 'cat') {
                      const v = r.charges[col.cat]
                      return (
                        <td key={`c${i}`} style={{ padding: '6px 10px', ...negColor(v, 'var(--muted, #666)') }}>
                          {v ? (RO ? <span style={{ fontVariantNumeric: 'tabular-nums' }}>{money(v)}</span> : (
                            <button type="button" onClick={() => openCell(r.beCode, col.cat)} title={t('avizier.explain', 'Cum s-a calculat?')}
                              style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'inherit', textDecoration: 'underline dotted', fontVariantNumeric: 'tabular-nums' }}>
                              {money(v)}
                            </button>
                          )) : ''}
                        </td>
                      )
                    }
                    if (col.kind === 'curente') {
                      if (isDeplata(col.group)) return (
                        <td key={`cu${i}`} style={{ padding: '6px 10px', fontWeight: 700, ...negColor(dpCur(r)) }}>{dpCur(r) ? money(dpCur(r)) : ''}</td>
                      )
                      const single = col.group.categories.length === 1
                      const v = sumCats(r.charges, col.group.categories)
                      return (
                        <td key={`cu${i}`} style={{ padding: '6px 10px', fontWeight: expanded.has(col.group.key) ? 700 : 400, ...negColor(v) }}>
                          {v ? (single ? (RO ? money(v) : (
                            <button type="button" onClick={() => openCell(r.beCode, col.group.categories[0])} title={t('avizier.explain', 'Cum s-a calculat?')}
                              style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'inherit', textDecoration: 'underline dotted', fontVariantNumeric: 'tabular-nums' }}>
                              {money(v)}
                            </button>
                          )) : money(v)) : ''}
                        </td>
                      )
                    }
                    if (col.kind === 'restante') {
                      // Net of this period's fund-scoped payments (dueStart − payments), NOT clamped at
                      // zero — an owner who paid more than they owed shows a negative (credit) figure.
                      if (isDeplata(col.group)) {
                        const v = dpRest(r)
                        return <td key={`r${i}`} style={{ padding: '6px 10px', ...negColor(v, 'var(--muted, #666)') }}>{v ? money(v) : ''}</td>
                      }
                      const v = r.soldByFund?.[col.group.key]
                      const riskCell = riskCellFor(r, col.group.key)
                      return (
                        <td key={`r${i}`} style={{ padding: '6px 10px', ...negColor(v, 'var(--muted, #666)') }}>
                          {v ? (RO ? <span style={{ fontVariantNumeric: 'tabular-nums' }}>{money(v)}<RiskDot cell={riskCell} /></span> : (
                            <span style={{ display: 'inline-flex', alignItems: 'center' }}>
                              <button type="button" onClick={() => openBucketDetail(r, col.group.key)} title={t('avizier.bucketDetail', 'Detalii restanță pe luni')}
                                style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'inherit', textDecoration: 'underline dotted', fontVariantNumeric: 'tabular-nums' }}>
                                {money(v)}
                              </button>
                              <RiskDot cell={riskCell} />
                            </span>
                          )) : ''}
                        </td>
                      )
                    }
                    if (col.kind === 'fundTotal') {
                      const v = round2(sumCats(r.charges, col.group.categories) + (Number(r.soldByFund?.[col.group.key]) || 0))
                      return <td key={`ft${i}`} style={{ padding: '6px 10px', fontWeight: 700, ...negColor(v) }}>{v ? money(v) : ''}</td>
                    }
                    if (col.kind === 'bandTotal') {
                      const v = round2(col.bandGroups.reduce((s, g) => s + sumCats(r.charges, g.categories) + (Number(r.soldByFund?.[g.key]) || 0), 0))
                      return <td key={`bt${i}`} style={{ padding: '6px 10px', fontWeight: 700, ...negColor(v) }}>{v ? money(v) : ''}</td>
                    }
                    if (col.kind === 'penDue') {
                      const v = dpPen(r)
                      return <td key={`pd${i}`} style={{ padding: '6px 10px', ...negColor(v, '#b45309') }}>{v ? (RO ? money(v) : (
                        <button type="button" onClick={() => openPenalty(r.beCode, 'total')} title={t('avizier.explain', 'Cum s-a calculat?')}
                          style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'inherit', textDecoration: 'underline dotted', fontVariantNumeric: 'tabular-nums' }}>
                          {money(v)}
                        </button>
                      )) : ''}</td>
                    }
                    if (col.kind === 'adjustments') return (
                      <td key={`a${i}`} style={{ padding: '6px 10px', ...negColor(r.adjustments) }}>{r.adjustments ? (RO ? money(r.adjustments) : (
                        <button type="button" onClick={() => openAdjustments(r.beCode)} title={t('avizier.adjustments', 'Ajustări')}
                          style={{ background: 'none', border: 'none', padding: 0, font: 'inherit', color: r.adjustments < 0 ? 'inherit' : 'var(--link, #0e4d6b)', cursor: 'pointer', textDecoration: 'underline dotted' }}>
                          {money(r.adjustments)}
                        </button>
                      )) : ''}</td>
                    )
                    // finalTotal
                    return <td key={`fin${i}`} style={{
                      padding: '6px 10px', fontWeight: 700, ...negColor(r.totalDue),
                      ...(i === cols.length - 1 ? { position: 'sticky' as const, right: TRAILING_UNIT_PX, zIndex: 1, background: rowBg } : {}),
                    }}>{money(r.totalDue)}</td>
                  }).map((el, i) => (fundBoundaryIdx.has(i) ? React.cloneElement(el, { style: { ...(el as React.ReactElement<any>).props.style, ...colSepStyle(i) } }) : el))}
                  <td className="avz-trailing" style={{ textAlign: 'left', padding: indent ? '4px 10px 4px 26px' : '6px 10px', position: 'sticky', right: 0, zIndex: 1,
                      background: indent ? rowBg : (hov ? 'var(--hover-bg, #eef4ff)' : zebraBg),
                      width: TRAILING_UNIT_PX, maxWidth: TRAILING_UNIT_PX, overflow: 'hidden', textOverflow: 'ellipsis', ...DOTTED_SEPARATOR }}
                    title={`${l.primary}${secondary ? ' · ' + secondary : ''}`}>
                    <span style={{ fontWeight: indent ? 400 : 600, fontSize: indent ? 12 : undefined }}>{l.primary}</span>
                  </td>
                </tr>
                )
              })}
              {totals ? (
                <tr style={{ borderTop: '2px solid var(--border, #ccc)', textAlign: 'center', fontWeight: 700, background: 'var(--muted-bg, #f4f4f5)', position: 'sticky', bottom: 0, zIndex: 3 }}>
                  <td style={{ textAlign: 'left', padding: '8px 10px', position: 'sticky', left: 0, zIndex: 2, background: 'var(--muted-bg, #f4f4f5)', width: STICKY_IDENTITY_PX, maxWidth: STICKY_IDENTITY_PX }}>{t('avizier.totalRow', 'TOTAL')}</td>
                  {infoVis.cpi && <td style={{ padding: '8px 10px', position: 'sticky', left: stickyLeftCpi, zIndex: 2, background: 'var(--muted-bg, #f4f4f5)', width: STICKY_INFO_PX, maxWidth: STICKY_INFO_PX, ...DOTTED_SEPARATOR }}>{totals.cpi != null ? money(totals.cpi) : ''}</td>}
                  {infoVis.residents && <td style={{ padding: '8px 10px', position: 'sticky', left: stickyLeftResidents, zIndex: 2, background: 'var(--muted-bg, #f4f4f5)', width: STICKY_INFO_PX, maxWidth: STICKY_INFO_PX }}>{totals.residents != null ? totals.residents : ''}</td>}
                  {infoVis.consumption && <td style={{ padding: '8px 10px', position: 'sticky', left: stickyLeftConsumption, zIndex: 2, background: 'var(--muted-bg, #f4f4f5)', width: STICKY_INFO_PX, maxWidth: STICKY_INFO_PX }}>{totals.consumption != null ? money(totals.consumption) : ''}</td>}
                  {cols.map((col, i) => {
                    if (col.kind === 'incasari') return (
                      <td key={`i${i}`} style={{ padding: '8px 10px', fontStyle: 'italic' }}>{money(isDeplata(col.group) ? totals.payments : totals.paymentsByFund?.[col.group.key])}</td>
                    )
                    if (col.kind === 'curente') {
                      const v = isDeplata(col.group) ? dpCur(totals) : sumCats(totals.byCategory || {}, col.group.categories)
                      return <td key={`cu${i}`} style={{ padding: '8px 10px', ...negColor(v) }}>{money(v)}</td>
                    }
                    if (col.kind === 'restante') {
                      const v = isDeplata(col.group) ? dpRest(totals) : totals.soldByFund?.[col.group.key]
                      return <td key={`r${i}`} style={{ padding: '8px 10px', ...negColor(v, 'var(--muted, #666)') }}>{money(v)}</td>
                    }
                    if (col.kind === 'cat') {
                      const v = totals.byCategory?.[col.cat]
                      return <td key={`c${i}`} style={{ padding: '8px 10px', ...negColor(v) }}>{money(v)}</td>
                    }
                    if (col.kind === 'fundTotal') {
                      const v = round2(sumCats(totals.byCategory || {}, col.group.categories) + (Number(totals.soldByFund?.[col.group.key]) || 0))
                      return <td key={`ft${i}`} style={{ padding: '8px 10px', ...negColor(v) }}>{money(v)}</td>
                    }
                    if (col.kind === 'bandTotal') {
                      const v = round2(col.bandGroups.reduce((s, g) => s + sumCats(totals.byCategory || {}, g.categories) + (Number(totals.soldByFund?.[g.key]) || 0), 0))
                      return <td key={`bt${i}`} style={{ padding: '8px 10px', ...negColor(v) }}>{money(v)}</td>
                    }
                    if (col.kind === 'penDue') return (
                      <td key={`pd${i}`} style={{ padding: '8px 10px', ...negColor(dpPen(totals), '#b45309') }}>{money(dpPen(totals))}</td>
                    )
                    if (col.kind === 'adjustments') return (
                      <td key={`a${i}`} style={{ padding: '8px 10px', ...negColor(totals.adjustments) }}>{money(totals.adjustments)}</td>
                    )
                    return <td key={`fin${i}`} style={{
                      padding: '8px 10px', ...negColor(totals.totalDue),
                      ...(i === cols.length - 1 ? { position: 'sticky' as const, right: TRAILING_UNIT_PX, zIndex: 1, background: 'var(--muted-bg, #f4f4f5)' } : {}),
                    }}>{money(totals.totalDue)}</td>
                  }).map((el, i) => (fundBoundaryIdx.has(i) ? React.cloneElement(el, { style: { ...(el as React.ReactElement<any>).props.style, ...colSepStyle(i) } }) : el))}
                  <td className="avz-trailing" style={{ textAlign: 'left', padding: '8px 10px', position: 'sticky', right: 0, zIndex: 1, background: 'var(--muted-bg, #f4f4f5)', width: TRAILING_UNIT_PX, maxWidth: TRAILING_UNIT_PX, ...DOTTED_SEPARATOR }}>{t('avizier.totalRow', 'TOTAL')}</td>
                </tr>
              ) : null}
            </tbody>
          </table>
          </div>
        </div>
      )}

      {(!loading || data) && rows.length > 0 && (
        // Fixed footer, pinned to the bottom of whatever scrolls it (the fullscreen panel, or the
        // page) via sticky+marginTop:auto, with a minHeight so the 3-signature row never collapses
        // below the space its own border-line + label needs, regardless of how few rows are above it.
        <div className="row" style={{
          gap: 24, flexWrap: 'wrap', marginTop: 'auto', paddingTop: 12,
          position: 'sticky', bottom: 0, zIndex: 4, minHeight: 96,
          background: 'var(--bg, #fff)', borderTop: '1px solid var(--border, #e5e5e5)',
        }}>
          {signatories.map((s, i) => (
            <div key={i} className="stack" style={{ gap: 4, flex: '1 1 200px', minWidth: 180 }}>
              <div style={{ fontWeight: 600, fontSize: 16 }}>{s.role}</div>
              <div className="muted" style={{ fontSize: 15 }}>{s.name || '—'}</div>
              <div style={{ borderTop: '1px solid var(--border, #ccc)', marginTop: 10, paddingTop: 3 }}>
                <span className="muted" style={{ fontSize: 14 }}>{t('avizier.signature', 'Semnătură')}</span>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Hidden on screen (display:none below), shown ONLY for print — see the
          `.avizier-print-root` rule in styles/index.css, which also hides everything else in the
          document (app chrome included) so print shows literally just this. Fully static: no
          click handlers, no sort/collapse/expand affordances — none of that means anything on
          paper, and it always shows every row (see printRenderRows above), regardless of any
          on-screen filter or per-BE collapse state.

          Portaled straight to <body>: AvizierPanel is hosted inside layers of app layout (cards,
          the fullscreen overlay, dashboard tabs) that this component doesn't control, and any one
          of them setting `position` or `overflow` would silently break the print isolation CSS's
          `position:absolute` (wrong containing block) or clip content taller than that ancestor,
          which showed up as pages not actually splitting apart when printed. A body-level portal
          makes <body> the only ancestor, always, regardless of where this panel is mounted. */}
      {createPortal(
      <div className="avizier-print-root" style={{ display: 'none' }}>
        {printPages.map((page, pageIdx) => (
          <div key={page.level} style={{
            // `page-break-after` is the legacy (but still Chrome-honored) property name;
            // `breakAfter` is its modern replacement — set both since print-CSS support for the
            // newer name alone is inconsistent across engines.
            pageBreakAfter: pageIdx < printPages.length - 1 ? 'always' : 'auto',
            breakAfter: pageIdx < printPages.length - 1 ? 'page' : 'auto',
            fontSize: page.fontSize, fontFamily: 'inherit', color: '#000', padding: '4mm 6mm',
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '2mm' }}>
              <div>
                <div style={{ fontSize: '1.8em', fontWeight: 700 }}>{t('avizier.title', 'Avizier')}</div>
                <div style={{ fontSize: '1.1em', color: '#555' }}>{t('avizier.list', 'Listă de întreținere')} · {periodLabel(data?.period?.code || period)}</div>
              </div>
              <div style={{ fontSize: '1.1em', color: '#555' }}>{t('avizier.zoom', 'Zoom')} {page.level + 1}/4</div>
            </div>
            <table style={{ width: '100%', tableLayout: 'fixed', borderCollapse: 'collapse', fontSize: 'inherit', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
              {/* table-layout:fixed uses ONLY these widths (ignoring cell content) to size every
                  column — see printPages/colWidthPct above for why. Must list one <col> per column
                  actually rendered below, in the same order: identity, then whichever of CPI/Pers/
                  Apa are on, then one per page.cols entry. */}
              <colgroup>
                <col style={{ width: `${page.colWidthPct.identity}%` }} />
                {infoVis.cpi && <col style={{ width: `${page.colWidthPct.info}%` }} />}
                {infoVis.residents && <col style={{ width: `${page.colWidthPct.info}%` }} />}
                {infoVis.consumption && <col style={{ width: `${page.colWidthPct.info}%` }} />}
                {page.cols.map((_, i) => <col key={i} style={{ width: `${page.colWidthPct.data}%` }} />)}
              </colgroup>
              <thead>
                <tr>
                  <th colSpan={leadColspan} />
                  {page.sgRuns.map((run, i) => (
                    <th key={`bd${i}`} colSpan={run.span} style={{
                      padding: '0.2em 0.3em', textAlign: 'center', fontSize: '0.85em', textTransform: 'uppercase',
                      letterSpacing: 0.2, fontWeight: 600, color: '#555', borderLeft: run.label ? '1px solid #ccc' : 'none',
                    }}>
                      {run.label}
                    </th>
                  ))}
                </tr>
                <tr>
                  <th colSpan={leadColspan} />
                  {page.groupRuns.map((run, i) => (
                    <th key={`gr${i}`} colSpan={run.span} style={{
                      padding: '0.2em 0.3em', textAlign: 'center', fontSize: '0.85em', fontWeight: 500,
                      color: '#555', borderLeft: '1px solid #ccc',
                    }}>
                      {run.kind === 'fund' ? run.label : ''}
                    </th>
                  ))}
                </tr>
                <tr style={{ borderBottom: '1px solid #999' }}>
                  <th style={{ textAlign: 'left', padding: '0.25em 0.3em' }}>
                    {groupBy === 'entity' ? t('avizier.entityOwner', 'Proprietar') : groupBy === 'unit' ? t('avizier.entityUnit', 'Unitatea') : t('avizier.entityGroup', 'Grup Unități')}
                  </th>
                  {infoVis.cpi && (
                    <th style={{ padding: '0.25em 0.3em', textAlign: 'center', fontWeight: 400 }}>
                      {t('avizier.cpiLabel', 'CPI')}<br /><span style={{ fontSize: '0.85em' }}>{t('avizier.cpiUnit', '[%]')}</span>
                    </th>
                  )}
                  {infoVis.residents && (
                    <th style={{ padding: '0.25em 0.3em', textAlign: 'center', fontWeight: 400 }}>
                      {t('avizier.persLabel', 'Pers')}<br /><span style={{ fontSize: '0.85em' }}>{t('avizier.persUnit', '[#]')}</span>
                    </th>
                  )}
                  {infoVis.consumption && (
                    <th style={{ padding: '0.25em 0.3em', textAlign: 'center', fontWeight: 400 }}>
                      {t('avizier.apaLabel', 'Apa')}<br /><span style={{ fontSize: '0.85em' }}>{t('avizier.apaUnit', '[m3]')}</span>
                    </th>
                  )}
                  {page.cols.map((col, i) => (
                    <th key={i} style={{
                      padding: '0.25em 0.3em', textAlign: 'center',
                      fontWeight: (col.kind === 'fundTotal' || col.kind === 'bandTotal' || col.kind === 'finalTotal') ? 700 : 400,
                      fontStyle: col.kind === 'incasari' ? 'italic' : 'normal',
                      color: (col.kind === 'pen' || col.kind === 'penDue') ? '#b45309' : undefined,
                    }}>
                      {colHeaderLabel(col, page.expanded)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {printRenderRows.map(({ row: r, indent }, rowIdx) => {
                  const l = beLabel(r, { publicMode })
                  const secondary = publicMode ? undefined : l.secondary
                  return (
                    <tr key={`${r.rowKey ?? r.beCode}-${rowIdx}`} style={{ borderTop: indent ? 'none' : '1px solid #ddd' }}>
                      {/* One line, not stacked like the on-screen table (see beLabel's
                          {primary,secondary} contract) — with ~35 units on a page, doubling every
                          row's height for a second name line was the single biggest cost against
                          a readable font size; on paper, "AP 1 · Guțuleac Alexandru" reads fine
                          run together. The column's actual width comes from the <colgroup> above
                          (IDENTITY_COL_PX) — `whiteSpace:'normal'` here just lets an occasional
                          long shared-unit label wrap within that fixed width instead of overflowing
                          it, unlike every other (nowrap) column. */}
                      <td style={{
                        textAlign: 'left', padding: indent ? '0.15em 0.3em 0.15em 1em' : '0.15em 0.3em',
                        whiteSpace: 'normal', overflowWrap: 'break-word',
                      }}>
                        <span style={{ fontWeight: indent ? 400 : 600 }}>{l.primary}</span>
                        {secondary ? <span style={{ color: '#666' }}> · {secondary}</span> : null}
                      </td>
                      {infoVis.cpi && <td style={{ textAlign: 'center', padding: '0.15em 0.3em', color: '#666' }}>{r.cpi != null ? money(r.cpi) : ''}</td>}
                      {infoVis.residents && <td style={{ textAlign: 'center', padding: '0.15em 0.3em', color: '#666' }}>{r.residents != null ? r.residents : ''}</td>}
                      {infoVis.consumption && <td style={{ textAlign: 'center', padding: '0.15em 0.3em', color: '#666' }}>{r.consumption != null ? money(r.consumption) : ''}</td>}
                      {page.cols.map((col, i) => {
                        const v = colValue(r, col)
                        const isBold = col.kind === 'fundTotal' || col.kind === 'bandTotal' || col.kind === 'finalTotal'
                        return (
                          <td key={i} style={{
                            textAlign: 'center', padding: '0.15em 0.3em', fontWeight: isBold ? 700 : 400,
                            fontStyle: col.kind === 'incasari' ? 'italic' : 'normal',
                            color: Number(v) < 0 ? 'var(--success, #1a7f54)' : ((col.kind === 'pen' || col.kind === 'penDue') ? '#b45309' : undefined),
                          }}>
                            {v ? money(v) : ''}
                          </td>
                        )
                      })}
                    </tr>
                  )
                })}
                {totals ? (
                  <tr style={{ borderTop: '2px solid #999', fontWeight: 700 }}>
                    <td style={{ textAlign: 'left', padding: '0.25em 0.3em' }}>{t('avizier.totalRow', 'TOTAL')}</td>
                    {infoVis.cpi && <td style={{ textAlign: 'center', padding: '0.25em 0.3em' }}>{totals.cpi != null ? money(totals.cpi) : ''}</td>}
                    {infoVis.residents && <td style={{ textAlign: 'center', padding: '0.25em 0.3em' }}>{totals.residents != null ? totals.residents : ''}</td>}
                    {infoVis.consumption && <td style={{ textAlign: 'center', padding: '0.25em 0.3em' }}>{totals.consumption != null ? money(totals.consumption) : ''}</td>}
                    {page.cols.map((col, i) => {
                      // Mirrors the live table's own totals row (below) — `totals` shapes its
                      // fields differently from a row (byCategory instead of charges), so it can't
                      // reuse colValue() as-is.
                      let v: number | undefined
                      switch (col.kind) {
                        case 'incasari': v = isDeplata(col.group) ? totals.payments : totals.paymentsByFund?.[col.group.key]; break
                        case 'curente': v = isDeplata(col.group) ? dpCur(totals) : sumCats(totals.byCategory || {}, col.group.categories); break
                        case 'restante': v = isDeplata(col.group) ? dpRest(totals) : totals.soldByFund?.[col.group.key]; break
                        case 'penDue': v = dpPen(totals); break
                        case 'cat': v = totals.byCategory?.[col.cat]; break
                        case 'pen': v = totals.penaltyByFund?.[col.group.key]?.[col.scope]; break
                        case 'fundTotal': v = round2(sumCats(totals.byCategory || {}, col.group.categories) + (Number(totals.soldByFund?.[col.group.key]) || 0)); break
                        case 'bandTotal': v = round2(col.bandGroups.reduce((s, g) => s + sumCats(totals.byCategory || {}, g.categories) + (Number(totals.soldByFund?.[g.key]) || 0), 0)); break
                        case 'adjustments': v = totals.adjustments; break
                        default: v = totals.totalDue
                      }
                      return <td key={i} style={{ textAlign: 'center', padding: '0.25em 0.3em', ...negColor(v) }}>{money(v)}</td>
                    })}
                  </tr>
                ) : null}
              </tbody>
            </table>
            <div style={{ display: 'flex', gap: '8mm', flexWrap: 'wrap', marginTop: '4mm', paddingTop: '2mm', borderTop: '1px solid #999' }}>
              {signatories.map((s, i) => (
                <div key={i} style={{ flex: '1 1 45mm', minWidth: '40mm' }}>
                  <div style={{ fontWeight: 600, fontSize: '0.9em' }}>{s.role}</div>
                  <div style={{ fontSize: '0.8em', color: '#666' }}>{s.name || '—'}</div>
                  <div style={{ borderTop: '1px solid #ccc', marginTop: '5mm', paddingTop: '1mm' }}>
                    <span style={{ fontSize: '0.75em', color: '#666' }}>{t('avizier.signature', 'Semnătură')}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>,
      document.body,
      )}

      {filterOpen && filterAnchor && (
        <>
          <div onClick={() => setFilterOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 1000 }} />
          <div onClick={(e) => e.stopPropagation()} className="card"
            style={{ position: 'fixed', top: filterAnchor.top, left: filterAnchor.left, width: 260, zIndex: 1001, textAlign: 'left', fontWeight: 400, background: 'var(--bg, #fff)', boxShadow: '0 8px 24px rgba(0,0,0,0.18)', padding: 12 }}>
            <div className="stack" style={{ gap: 8 }}>
              <div>
                <label className="muted" style={{ fontSize: 14 }}>{t('avizier.cpi', 'CPI')}</label>
                <div className="row" style={{ gap: 6, marginTop: 2 }}>
                  <input className="input" type="number" step="0.01" placeholder={t('avizier.min', 'Min')} value={filterCpiMin}
                    onChange={(e) => setFilterCpiMin(e.target.value)} style={{ width: '50%', fontSize: 15, padding: '4px 6px' }} />
                  <input className="input" type="number" step="0.01" placeholder={t('avizier.max', 'Max')} value={filterCpiMax}
                    onChange={(e) => setFilterCpiMax(e.target.value)} style={{ width: '50%', fontSize: 15, padding: '4px 6px' }} />
                </div>
              </div>
              <input className="input" placeholder={t('avizier.searchUnit', 'Caută apartament')} value={unitSearch}
                onChange={(e) => setUnitSearch(e.target.value)} style={{ fontSize: 15, padding: '4px 6px' }} />
              <button type="button"
                onClick={() => setHiddenUnits(hiddenUnits.size ? new Set() : new Set(rows.map((r) => r.rowKey ?? r.beCode)))}
                style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--link, #0e4d6b)', fontSize: 15, textAlign: 'left' }}>
                {hiddenUnits.size ? t('avizier.selectAll', 'Selectează tot') : t('avizier.deselectAll', 'Deselectează tot')}
              </button>
              <div style={{ maxHeight: 220, overflow: 'auto' }} className="stack">
                {rows
                  .filter((r) => !unitSearch || beLabel(r, { publicMode }).primary.toLowerCase().includes(unitSearch.toLowerCase()))
                  .map((r) => (
                    <label key={r.rowKey ?? r.beCode} className="row" style={{ gap: 6, alignItems: 'center', fontSize: 15, padding: '2px 0' }}>
                      <input type="checkbox" checked={!hiddenUnits.has(r.rowKey ?? r.beCode)} onChange={() => toggleUnitHidden(r.rowKey ?? r.beCode)} />
                      <span style={{ flex: 1 }}>{beLabel(r, { publicMode }).primary}</span>
                      <span className="muted">{r.cpi != null ? money(r.cpi) : ''}</span>
                    </label>
                  ))}
              </div>
            </div>
          </div>
        </>
      )}

      {soldDetail && (
        <div onClick={() => setSoldDetail(null)}
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)', display: 'grid', placeItems: 'center', zIndex: 1000 }}>
          <div className="card" onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: 560, width: '90%', maxHeight: '80vh', overflow: 'auto', background: 'var(--bg,#fff)' }}>
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <h4 style={{ margin: 0 }}>{t('avizier.soldTitle', 'Restanțe — pe fonduri')}</h4>
              <button className="btn ghost small" onClick={() => setSoldDetail(null)}>✕</button>
            </div>
            <div className="muted" style={{ fontSize: 15, marginBottom: 8 }}>{soldDetail.data?.beName || soldDetail.be} · {data?.period?.code}</div>
            {!soldDetail.data ? (
              <div className="empty">{t('common.loading', 'Loading…')}</div>
            ) : soldDetail.data.error ? (
              <div className="badge negative">{t('common.error', 'Error')}</div>
            ) : !(soldDetail.data.rows || []).length ? (
              <div className="empty">{t('avizier.soldNone', 'Fără restanțe.')}</div>
            ) : (() => {
              const riskFunds = groupBy === 'unit' ? riskByUnit.get(soldDetail.riskRow?.units?.[0])
                : groupBy === 'entity' ? riskByBe.get(soldDetail.riskRow?.beCode) : undefined
              return (
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 16, fontVariantNumeric: 'tabular-nums' }}>
                <thead>
                  <tr style={{ textAlign: 'right', color: 'var(--muted, #666)' }}>
                    <th style={{ textAlign: 'left', padding: '4px 8px', fontWeight: 400 }}>{t('avizier.fund', 'Fond')}</th>
                    <th style={{ padding: '4px 8px', fontWeight: 400 }} title={t('avizier.soldPrecHint', 'Ce era de plată din luna trecută')}>{t('avizier.soldPrec', 'Restanțe')}</th>
                    <th style={{ padding: '4px 8px', fontWeight: 400 }} title={t('avizier.incasariHint', 'Ce s-a încasat luna aceasta')}>{t('avizier.incasari', 'Încasări')}</th>
                    <th style={{ padding: '4px 8px', fontWeight: 400 }} title={t('avizier.netHint', 'Restanțe rămase (Restanțe − Încasări), fără cheltuielile din luna curentă')}>{t('avizier.net', 'Net')}</th>
                    <th style={{ padding: '4px 8px', fontWeight: 400 }} title={t('avizier.curenteHint', 'Cheltuielile din luna curentă')}>{t('avizier.curente', 'Curente')}</th>
                    <th style={{ padding: '4px 8px', fontWeight: 700 }} title={t('avizier.totalHint', 'Net + Curente — tot ce rămâne de plată')}>{t('avizier.total', 'Total')}</th>
                    {riskFunds ? <th style={{ padding: '4px 8px', fontWeight: 400 }} title={t('riskDetail.hint', '')}>{t('risk.title', 'Risc de expunere')}</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {(soldDetail.data.rows || []).map((r: any) => {
                    const rc = riskFunds?.[r.fundCode]
                    return (
                    <tr key={r.fundCode} style={{ borderTop: '1px solid var(--border, #eee)' }}>
                      <td style={{ padding: '6px 8px' }}>{r.fundName}</td>
                      <td style={{ padding: '6px 8px', textAlign: 'right', ...negColor(r.dueStart, 'var(--muted, #666)') }}>{money(r.dueStart)}</td>
                      <td style={{ padding: '6px 8px', textAlign: 'right' }}>{money(r.payments)}</td>
                      <td style={{ padding: '6px 8px', textAlign: 'right', ...negColor(r.amount, 'var(--muted, #666)') }}>{money(r.amount)}</td>
                      <td style={{ padding: '6px 8px', textAlign: 'right', ...negColor(r.charges) }}>{money(r.charges)}</td>
                      <td style={{ padding: '6px 8px', textAlign: 'right', fontWeight: 600, ...negColor(r.totalDue) }}>{money(r.totalDue)}</td>
                      {riskFunds ? (
                        <td style={{ padding: '6px 8px', textAlign: 'right' }}>
                          {rc && rc.liveTotal > 0.005 ? (() => {
                            const { maxAge } = tierForCell(rc)
                            const avgR = Math.round(rc.weightedAgeDays)
                            const maxR = Math.round(maxAge)
                            const parts = [avgR > 0 ? `${avgR}z` : null, maxR > 0 ? `${maxR}z` : null].filter(Boolean)
                            const title = parts.length
                              ? `${t('riskDetail.avgLabel', 'Vechime medie')}: ${fmtDaysPrecise(rc.weightedAgeDays)}z · ${t('riskDetail.maxLabel', 'Vechime maximă')}: ${fmtDaysPrecise(maxAge)}z`
                              : undefined
                            return (
                              <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end' }} title={title}>
                                {parts.join(' / ')}<RiskDot cell={rc} />
                              </span>
                            )
                          })() : ''}
                        </td>
                      ) : null}
                    </tr>
                    )
                  })}
                  <tr style={{ borderTop: '2px solid var(--border, #ccc)', fontWeight: 700 }}>
                    <td style={{ padding: '8px' }}>{t('avizier.totalRow', 'TOTAL')}</td>
                    <td style={{ padding: '8px', textAlign: 'right', ...negColor(soldDetail.data.dueStartTotal, 'var(--muted, #666)') }}>{money(soldDetail.data.dueStartTotal)}</td>
                    <td style={{ padding: '8px', textAlign: 'right' }}>{money(soldDetail.data.paymentsTotal)}</td>
                    <td style={{ padding: '8px', textAlign: 'right', ...negColor(soldDetail.data.total, 'var(--muted, #666)') }}>{money(soldDetail.data.total)}</td>
                    <td style={{ padding: '8px', textAlign: 'right', ...negColor(soldDetail.data.chargesTotal) }}>{money(soldDetail.data.chargesTotal)}</td>
                    <td style={{ padding: '8px', textAlign: 'right', ...negColor(soldDetail.data.totalDueTotal) }}>{money(soldDetail.data.totalDueTotal)}</td>
                    {riskFunds ? <td /> : null}
                  </tr>
                </tbody>
              </table>
              )
            })()}
          </div>
        </div>
      )}

      {bucketDetail && (() => {
        const cell = riskCellFor(bucketDetail.row, bucketDetail.fundCode)
        const fundName = riskData?.funds?.find((f: any) => f.fundCode === bucketDetail.fundCode)?.fundName ?? bucketDetail.fundCode
        const l = beLabel(bucketDetail.row, { publicMode })
        const slices = (cell?.slices ?? []).slice().sort((a: any, b: any) => new Date(a.firstPenalDay).getTime() - new Date(b.firstPenalDay).getTime())
        return (
          <div onClick={() => setBucketDetail(null)}
            style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)', display: 'grid', placeItems: 'center', zIndex: 1000 }}>
            <div className="card" onClick={(e) => e.stopPropagation()}
              style={{ maxWidth: 640, width: '90%', maxHeight: '80vh', overflow: 'auto', background: 'var(--bg,#fff)' }}>
              <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                <h4 style={{ margin: 0 }}>{t('avizier.bucketDetailTitle', 'Detalii restanță')}</h4>
                <button className="btn ghost small" onClick={() => setBucketDetail(null)}>✕</button>
              </div>
              <div className="muted" style={{ fontSize: 15, marginBottom: 8 }}>{l.primary} · {fundName} · {data?.period?.code}</div>
              <SliceTable rows={slices} showFundColumn={false} weightedAgeDays={cell?.weightedAgeDays ?? 0} tiers={riskData?.tiers ?? []} t={t} />
            </div>
          </div>
        )
      })()}

      {riskTotalOpen && riskData ? (
        <div onClick={() => setRiskTotalOpen(false)}
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)', display: 'grid', placeItems: 'center', zIndex: 1000 }}>
          <div className="card" onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: 480, width: '90%', maxHeight: '80vh', overflow: 'auto', background: 'var(--bg,#fff)' }}>
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <h4 style={{ margin: 0 }}>{t('avizier.riskTotalTitle', 'Risc de expunere — comunitate')}</h4>
              <button className="btn ghost small" onClick={() => setRiskTotalOpen(false)}>✕</button>
            </div>
            <div className="muted" style={{ fontSize: 15, marginBottom: 10 }}>{data?.period?.code}</div>
            {(() => {
              const tt: Record<string, number> = riskData.tierTotals || {}
              const tierAmt = (key: string) => Number(tt[key] || 0)
              const minCourt = tierAmt('court')
              const minCf = tierAmt('cf') + tierAmt('court')
              const minPenalty = tierAmt('penalty') + tierAmt('cf') + tierAmt('court')
              return (
                <>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 16, fontVariantNumeric: 'tabular-nums', marginBottom: 14 }}>
                    <thead>
                      <tr style={{ textAlign: 'right', color: 'var(--muted, #666)' }}>
                        <th style={{ textAlign: 'left', padding: '4px 8px', fontWeight: 400 }}>{t('avizier.riskLevel', 'Nivel de risc')}</th>
                        <th style={{ padding: '4px 8px', fontWeight: 700 }}>{t('avizier.total', 'Sumă')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(riskData.tiers || []).map((tr: any) => (
                        <tr key={tr.key} style={{ borderTop: '1px solid var(--border, #eee)' }}>
                          <td style={{ padding: '6px 8px', display: 'flex', alignItems: 'center', gap: 6 }}>
                            <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: RISK_TONE[tr.tone] || tr.tone, flexShrink: 0 }} />
                            {tr.label}
                          </td>
                          <td style={{ padding: '6px 8px', textAlign: 'right', fontWeight: 600 }}>{money(tierAmt(tr.key))}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <div className="muted" style={{ fontSize: 15, marginBottom: 6 }}>{t('avizier.minPayTitle', 'Minim de plată pentru a evita')}</div>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 16, fontVariantNumeric: 'tabular-nums' }}>
                    <tbody>
                      <tr style={{ borderTop: '1px solid var(--border, #eee)' }}>
                        <td style={{ padding: '6px 8px' }}>{t('avizier.minPayCourt', 'Acțiune în instanță')}</td>
                        <td style={{ padding: '6px 8px', textAlign: 'right', fontWeight: 600 }}>{money(minCourt)}</td>
                      </tr>
                      <tr style={{ borderTop: '1px solid var(--border, #eee)' }}>
                        <td style={{ padding: '6px 8px' }}>{t('avizier.minPayCf', 'Înscriere sarcină în Cartea Funciară')}</td>
                        <td style={{ padding: '6px 8px', textAlign: 'right', fontWeight: 600 }}>{money(minCf)}</td>
                      </tr>
                      <tr style={{ borderTop: '1px solid var(--border, #eee)' }}>
                        <td style={{ padding: '6px 8px' }}>{t('avizier.minPayPenalty', 'Continuarea acumulării de penalități')}</td>
                        <td style={{ padding: '6px 8px', textAlign: 'right', fontWeight: 600 }}>{money(minPenalty)}</td>
                      </tr>
                    </tbody>
                  </table>
                </>
              )
            })()}
          </div>
        </div>
      ) : null}

      {payDetail && (
        <div onClick={() => setPayDetail(null)}
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)', display: 'grid', placeItems: 'center', zIndex: 1000 }}>
          <div className="card" onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: 640, width: '92%', maxHeight: '82vh', overflow: 'auto', background: 'var(--bg,#fff)' }}>
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <h4 style={{ margin: 0 }}>{t('avizier.paymentsTitle', 'Jurnal încasări — plăți proprietar')}</h4>
              <button className="btn ghost small" onClick={() => setPayDetail(null)}>✕</button>
            </div>
            <div className="muted" style={{ fontSize: 15, marginBottom: 8 }}>{payDetail.data?.beName || payDetail.be} · {data?.period?.code}</div>
            {!payDetail.data ? (
              <div className="empty">{t('common.loading', 'Loading…')}</div>
            ) : payDetail.data.error ? (
              <div className="badge negative">{t('common.error', 'Error')}</div>
            ) : !(payDetail.data.rows || []).length ? (
              <div className="empty">{t('avizier.paymentsNone', 'Fără încasări înregistrate pentru această perioadă.')}</div>
            ) : (
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 16, fontVariantNumeric: 'tabular-nums' }}>
                <thead>
                  <tr style={{ textAlign: 'left', color: 'var(--muted, #666)' }}>
                    <th style={{ padding: '4px 8px' }}>{t('avizier.payDate', 'Data')}</th>
                    <th style={{ padding: '4px 8px' }}>{t('avizier.payAccount', 'Cont')}</th>
                    <th style={{ padding: '4px 8px' }}>{t('avizier.payDetail', 'Detalii')}</th>
                    <th style={{ padding: '4px 8px', textAlign: 'right' }}>{t('avizier.paySum', 'Sumă')}</th>
                  </tr>
                </thead>
                <tbody>
                  {(payDetail.data.rows || []).map((r: any, i: number) => (
                    <tr key={i} style={{ borderTop: '1px solid var(--border, #eee)' }}>
                      <td style={{ padding: '6px 8px', whiteSpace: 'nowrap' }}>{r.date ? new Date(r.date).toLocaleDateString('ro-RO') : ''}</td>
                      <td style={{ padding: '6px 8px' }}>{r.account}{r.cycle === 'prior' ? <span className="badge warn" style={{ marginLeft: 4 }} title={t('avizier.payPrior', 'Achitare ciclu anterior')}>{t('avizier.abbrevPrev', 'ant.')}</span> : null}</td>
                      <td style={{ padding: '6px 8px' }}>
                        <div>{r.memo || ''}</div>
                        <div className="muted" style={{ fontSize: 14 }}>
                          {r.ref ? `${r.ref} · ` : ''}{r.payer || ''}
                          {r.funds ? ' · ' + Object.entries(r.funds).map(([f, a]: any) => `${f}: ${money(a)}`).join(', ') : ''}
                        </div>
                      </td>
                      <td style={{ padding: '6px 8px', textAlign: 'right' }}>{money(r.amount)}</td>
                    </tr>
                  ))}
                  <tr style={{ borderTop: '2px solid var(--border, #ccc)', fontWeight: 700 }}>
                    <td colSpan={3} style={{ padding: '8px' }}>{t('avizier.total', 'Total')} ({(payDetail.data.rows || []).length})</td>
                    <td style={{ padding: '8px', textAlign: 'right' }}>{money(payDetail.data.total)}</td>
                  </tr>
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {adjDetail && (
        <div onClick={() => setAdjDetail(null)}
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)', display: 'grid', placeItems: 'center', zIndex: 1000 }}>
          <div className="card" onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: 480, width: '90%', maxHeight: '80vh', overflow: 'auto', background: 'var(--bg,#fff)' }}>
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <h4 style={{ margin: 0 }}>{t('avizier.adjTitle', 'Ajustări — corecții fără numerar')}</h4>
              <button className="btn ghost small" onClick={() => setAdjDetail(null)}>✕</button>
            </div>
            <div className="muted" style={{ fontSize: 15, marginBottom: 8 }}>{adjDetail.data?.beName || adjDetail.be} · {data?.period?.code}</div>
            {!adjDetail.data ? (
              <div className="empty">{t('common.loading', 'Loading…')}</div>
            ) : adjDetail.data.error ? (
              <div className="badge negative">{t('common.error', 'Error')}</div>
            ) : !(adjDetail.data.rows || []).length ? (
              <div className="empty">{t('avizier.adjNone', 'Fără ajustări.')}</div>
            ) : (
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 16, fontVariantNumeric: 'tabular-nums' }}>
                <tbody>
                  {(adjDetail.data.rows || []).map((r: any) => (
                    <tr key={r.fundCode} style={{ borderTop: '1px solid var(--border, #eee)' }}>
                      <td style={{ padding: '6px 8px' }}>
                        {r.fundName}
                        {r.reason ? <span className="muted" style={{ fontSize: 14, marginLeft: 6 }}>{r.reason === 'scutire-penalizari' ? t('avizier.adjForgive', 'scutire penalizări') : r.reason}</span> : null}
                      </td>
                      <td style={{ padding: '6px 8px', textAlign: 'right', ...negColor(r.amount) }}>{money(r.amount)}</td>
                    </tr>
                  ))}
                  <tr style={{ borderTop: '2px solid var(--border, #ccc)', fontWeight: 700 }}>
                    <td style={{ padding: '8px' }}>{t('avizier.total', 'Total')}</td>
                    <td style={{ padding: '8px', textAlign: 'right', ...negColor(adjDetail.data.total) }}>{money(adjDetail.data.total)}</td>
                  </tr>
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {explain && (
        <div onClick={() => setExplain(null)}
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)', display: 'grid', placeItems: 'center', zIndex: 1000 }}>
          <div className="card" onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: 640, width: '90%', maxHeight: '80vh', overflow: 'auto', background: 'var(--bg,#fff)' }}>
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <h4 style={{ margin: 0 }}>{t('avizier.howCalc', 'Cum s-a calculat')}: {catLabels[explain.cat] ?? explain.cat}</h4>
              <button className="btn ghost small" onClick={() => setExplain(null)}>✕</button>
            </div>
            <div className="muted" style={{ fontSize: 15, marginBottom: 8 }}>{explain.data?.beName || explain.be} · {data?.period?.code}</div>
            {!explain.data ? (
              <div className="empty">{t('common.loading', 'Loading…')}</div>
            ) : explain.data.error ? (
              <div className="badge negative">{t('common.error', 'Error')}</div>
            ) : (
              <div className="stack" style={{ gap: 12 }}>
                {(explain.data.parts || []).map((p: any, i: number) => (
                  <div key={i} className="card soft">
                    <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                      <strong>{p.label}</strong>
                      <span className="badge secondary">{p.methodLabel}</span>
                    </div>
                    <div className="muted" style={{ fontSize: 15, margin: '4px 0' }}>
                      {t('avizier.distributed', 'Total distribuit')}: {money(p.chargeTotal)}
                    </div>
                    <ul style={{ margin: '4px 0 0', paddingLeft: 18, fontSize: 16 }}>
                      {(p.lines || []).map((l: any, j: number) => (
                        <li key={j} style={{ fontVariantNumeric: 'tabular-nums' }}>
                          <span className="muted">{l.unit}:</span> {l.formula}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
                <div className="row" style={{ justifyContent: 'flex-end', fontWeight: 700 }}>
                  {t('avizier.total', 'Total')}: {money(explain.data.total)}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {penDetail && (
        <div onClick={() => setPenDetail(null)}
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)', display: 'grid', placeItems: 'center', zIndex: 1000 }}>
          <div className="card" onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: 720, width: '92%', maxHeight: '82vh', overflow: 'auto', background: 'var(--bg,#fff)' }}>
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <h4 style={{ margin: 0 }}>
                {penDetail.fund
                  ? `${t('avizier.penTitleFund', 'Penalizări')} ${catLabels[penDetail.fund] ?? penDetail.fund} — ${t('avizier.penTitleCalc', 'detaliu de calcul')}`
                  : t('avizier.penTitle', 'Penalizări — detaliu de calcul')}
              </h4>
              <button className="btn ghost small" onClick={() => setPenDetail(null)}>✕</button>
            </div>
            <div className="muted" style={{ fontSize: 15, marginBottom: 8 }}>
              {penDetail.data?.beName || penDetail.be} · {data?.period?.code}
            </div>
            {!penDetail.data ? (
              <div className="empty">{t('common.loading', 'Loading…')}</div>
            ) : penDetail.data.error ? (
              <div className="badge negative">{t('common.error', 'Error')}</div>
            ) : !(penDetail.data.buckets || []).length ? (
              <div className="empty">{t('avizier.penNone', 'Fără penalizări.')}</div>
            ) : (
              <div className="stack" style={{ gap: 12 }}>
                <div className="row" style={{ gap: 16, flexWrap: 'wrap' }}>
                  <div className="card soft" style={{ flex: 1, minWidth: 160 }}>
                    <div className="muted" style={{ fontSize: 15 }}>{t('avizier.penMonth', 'Penalizări curente')}</div>
                    <strong style={{ fontSize: 18, color: 'var(--danger, #b45309)' }}>{money(penDetail.data.monthTotal)}</strong>
                  </div>
                  <div className="card soft" style={{ flex: 1, minWidth: 160 }}>
                    <div className="muted" style={{ fontSize: 15 }}>{t('avizier.penTotal', 'Penalizări restante')}</div>
                    <strong style={{ fontSize: 18, color: 'var(--danger, #b45309)' }}>{money(penDetail.data.grandTotal)}</strong>
                  </div>
                </div>
                {penDetail.data.override ? (
                  <div className="card" style={{ background: 'var(--info-bg,#e3f2fd)', borderLeft: '3px solid var(--info,#1565c0)', padding: '8px 10px' }}>
                    <div style={{ fontWeight: 700, fontSize: 16 }}>✎ {t('avizier.penCorrTitle', 'Corecție manuală aplicată')}</div>
                    <div style={{ fontSize: 16, marginTop: 2 }}>
                      {t('avizier.penCorrCalc', 'Calculat')}: <strong style={{ textDecoration: 'line-through' }}>{money(penDetail.data.override.computed)}</strong>
                      {' → '}{t('avizier.penCorrApproved', 'aprobat')}: <strong>{money(penDetail.data.override.approved)}</strong>
                    </div>
                    {penDetail.data.override.comment ? <div className="muted" style={{ fontSize: 15, fontStyle: 'italic', marginTop: 2 }}>“{penDetail.data.override.comment}”</div> : null}
                    <div className="muted" style={{ fontSize: 14, marginTop: 2 }}>{penDetail.data.override.actor} · {new Date(penDetail.data.override.at).toLocaleString('ro-RO')}</div>
                  </div>
                ) : null}
                <div className="muted" style={{ fontSize: 15 }}>
                  {t('avizier.penIntro', 'Fiecare sumă neachitată acumulează penalizări zilnic, din ziua de după scadență + perioada de grație, plafonat la valoarea datoriei.')}
                </div>
                {(() => {
                  // Same layout as "Detalii restanță" (SliceTable): one row per overdue month, oldest first.
                  const rows = (penDetail.data.buckets || []).slice().sort((a: any, b: any) => new Date(a.firstPenalDay).getTime() - new Date(b.firstPenalDay).getTime())
                  const th = { padding: '4px 8px' } as React.CSSProperties
                  const td = { padding: '4px 8px' } as React.CSSProperties
                  const sum = (k: string) => rows.reduce((s: number, b: any) => s + (Number(b[k]) || 0), 0)
                  return (
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 15, fontVariantNumeric: 'tabular-nums' }}>
                      <thead>
                        <tr style={{ textAlign: 'right', borderBottom: '1px solid var(--border,#ddd)' }}>
                          <th style={{ ...th, textAlign: 'left' }}>{t('riskDetail.colOrigin', 'Lună origine')}</th>
                          <th style={th}>{t('riskDetail.colDue', 'Scadență')}</th>
                          <th style={th} title={t('avizier.penDaysTotalHint', 'Zile penalizate de la prima zi de penalizare până la afișare')}>{t('avizier.penDaysTotal', 'Zile [Total]')}</th>
                          <th style={th} title={t('avizier.penDaysCurrentHint', 'Zile penalizate în perioada lunii curente')}>{t('avizier.penDaysCurrent', 'Zile [Curente]')}</th>
                          <th style={th}>{t('riskDetail.colPrincipal', 'Restanță')}</th>
                          <th style={th}>{t('riskDetail.colRate', 'Procent/zi')}</th>
                          <th style={th}>{t('avizier.penPenTotal', 'Penalizări [Total]')}</th>
                          <th style={th}>{t('avizier.penPenCurrent', 'Penalizări [Curente]')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((b: any, i: number) => (
                          <tr key={i} style={{ borderTop: '1px solid var(--border,#eee)', textAlign: 'right' }}>
                            <td style={{ ...td, textAlign: 'left' }}>
                              {riskMonthLabel(b.originPeriodCode) ?? t('penledger.carriedOver', 'Restanță reportată')}
                              {b.capReached ? <span className="badge secondary" style={{ marginLeft: 6 }} title={t('avizier.penCapHint', 'Penalizarea a atins valoarea datoriei (plafon legal)')}>{t('avizier.penCap', 'plafonat')}</span> : null}
                            </td>
                            <td style={td}>{fmtRiskDate(b.dueDate)}</td>
                            <td style={td}>{b.penalDaysTotal ?? b.totalDays}</td>
                            <td style={td}>{b.penalDaysCurrent ?? b.history?.find((h: any) => h.current)?.days ?? 0}</td>
                            <td style={td}>{money(b.principalRemaining)}</td>
                            <td style={td}>{b.ratePerDayPct}%</td>
                            <td style={{ ...td, color: 'var(--danger,#b45309)' }}>{money(b.penaltyToDate)}</td>
                            <td style={{ ...td, color: 'var(--danger,#b45309)', fontWeight: 600 }}>{money(b.penaltyThisPeriod)}</td>
                          </tr>
                        ))}
                        <tr style={{ borderTop: '2px solid var(--border,#ccc)', textAlign: 'right', fontWeight: 700 }}>
                          <td style={{ ...td, textAlign: 'left' }}>{t('riskDetail.total', 'Total')}</td>
                          <td /><td /><td />
                          <td style={td}>{money(sum('principalRemaining'))}</td>
                          <td />
                          <td style={{ ...td, color: 'var(--danger,#b45309)' }}>{money(penDetail.data.grandTotal)}</td>
                          <td style={{ ...td, color: 'var(--danger,#b45309)' }}>{money(penDetail.data.monthTotal)}</td>
                        </tr>
                      </tbody>
                    </table>
                  )
                })()}
              </div>
            )}
          </div>
        </div>
      )}

      {renamingBe && (
        <div onClick={() => setRenamingBe(null)}
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)', display: 'grid', placeItems: 'center', zIndex: 1000 }}>
          <div className="card" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 380, width: '90%', background: 'var(--bg,#fff)' }}>
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
              <h4 style={{ margin: 0 }}>{t('avizier.renameFromPeriodTitle', 'Redenumește de la o perioadă')}</h4>
              <button className="btn ghost small" onClick={() => setRenamingBe(null)}>✕</button>
            </div>
            <div className="muted" style={{ fontSize: 15, marginBottom: 8 }}>
              {t('avizier.renameFromPeriodHint', 'Perioadele anterioare vor păstra numele vechi; de la perioada aleasă înainte se va afișa numele nou.')}
            </div>
            {renameError && <div className="badge negative" style={{ marginBottom: 8 }}>{renameError}</div>}
            <div className="stack" style={{ gap: 10 }}>
              <div className="stack" style={{ gap: 3 }}>
                <label className="label" style={{ fontSize: 15 }}>{t('avizier.renameNewName', 'Nume nou')}</label>
                <input className="input" autoFocus value={renamingBe.displayName}
                  onChange={(e) => setRenamingBe({ ...renamingBe, displayName: e.target.value })} />
              </div>
              <div className="stack" style={{ gap: 3 }}>
                <label className="label" style={{ fontSize: 15 }}>{t('avizier.renameEffectiveFrom', 'Valabil de la perioada')}</label>
                <select className="input" value={renameEffectiveFrom} onChange={(e) => setRenameEffectiveFrom(e.target.value)}>
                  {periods.map((p) => <option key={p.code} value={p.code}>{p.code}</option>)}
                </select>
              </div>
              <div className="row" style={{ justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
                <button type="button" className="btn ghost" onClick={() => setRenamingBe(null)}>{t('common.cancel', 'Anulează')}</button>
                <button type="button" className="btn primary" disabled={renameBusy || !renameEffectiveFrom} onClick={saveRename}>
                  {renameBusy ? t('common.loading', '…') : t('common.save', 'Salvează')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// "Asociație" view — one row per vendor-service line (Furnizor → Asociație audit trail), backed by
// GET {avizierBase}/expenses. Structurally unrelated to the payer table above (different columns
// entirely, not just a different row-grouping), so it's a standalone component with its own fetch.
type AvizierExpenseRow = {
  domain: string; associationService: string
  measuredQty: number | null; measuredQtyUnit: string | null; measuredQtyBasis: string | null
  beneficiaries: string; splitMethod: string
  vendorName: string; vendorService: string; document: string
  invoicedQty: number | null; invoicedQtyUnit: string | null
  qtyDifference: number | null
  unitCost: number | null; unitCostUnit: string | null; totalCost: number
}
function AvizierAssociationTable({ communityId, avizierBase, period }: { communityId: string; avizierBase: string; period: string }) {
  const { api } = useAuth()
  const { t: rawT } = useI18n()
  const t = (k: string, d = '') => { const v = rawT(k as any); return v && v !== k ? v : d }
  const [rows, setRows] = React.useState<AvizierExpenseRow[] | null>(null)
  const [error, setError] = React.useState(false)
  // Optional grouping (by association service or by vendor) — purely a client-side re-sort +
  // subtotal-row insertion over the same flat rows, no separate fetch.
  const [groupField, setGroupField] = React.useState<'none' | 'service' | 'domain' | 'vendor'>('none')
  // Collapsible column groups (Serviciu / Alocare / Furnizor) — declared here, not next to the
  // colGroups literal below, because that literal sits after this component's early returns and
  // hooks can't follow those.
  const [collapsedGroups, setCollapsedGroups] = React.useState<Set<string>>(new Set())

  React.useEffect(() => {
    if (!communityId || !period) return
    let alive = true
    setRows(null); setError(false)
    api.get<any>(`${avizierBase}/expenses?period=${encodeURIComponent(period)}`)
      .then((d: any) => { if (alive) setRows(d?.rows ?? []) })
      .catch(() => { if (alive) setError(true) })
    return () => { alive = false }
  }, [api, communityId, avizierBase, period])

  const qty = (v: number | null, unit: string | null) => v == null ? '—' : `${v.toLocaleString('ro-RO')}${unit ? ' ' + unit : ''}`

  if (error) return <div className="empty">{t('avizier.expLoadError', 'Datele nu au putut fi încărcate.')}</div>
  if (!rows) return <div className="empty">{t('common.loading', 'Loading…')}</div>
  if (!rows.length) return <div className="empty">{t('avizier.none', 'No data for this period.')}</div>

  const totalCost = rows.reduce((s, r) => s + r.totalCost, 0)
  const cols: Array<{ key: keyof AvizierExpenseRow | 'measured' | 'invoiced'; label: string; render: (r: AvizierExpenseRow) => React.ReactNode; num?: boolean }> = [
    { key: 'domain', label: t('avizier.expDomain', 'Domeniu'), render: (r) => r.domain },
    { key: 'associationService', label: t('avizier.expAssociationService', 'Serviciu Asociație'), render: (r) => r.associationService },
    { key: 'measured', label: t('avizier.expMeasuredQty', 'Cantitate'), render: (r) => qty(r.measuredQty, r.measuredQtyUnit), num: true },
    { key: 'measuredQtyBasis', label: t('avizier.expQtyBasis', 'Determinare'), render: (r) => r.measuredQtyBasis ?? '—' },
    { key: 'unitCost', label: t('avizier.expUnitCost', 'Cost unitar'), render: (r) => r.unitCost == null ? '—' : `${money(r.unitCost)}${r.unitCostUnit ? ' / ' + r.unitCostUnit : ''}`, num: true },
    { key: 'splitMethod', label: t('avizier.expSplitMethod', 'Împărțire'), render: (r) => r.splitMethod },
    { key: 'beneficiaries', label: t('avizier.expBeneficiaries', 'Beneficiari'), render: (r) => r.beneficiaries },
    { key: 'vendorName', label: t('avizier.expVendorName', 'Furnizor'), render: (r) => r.vendorName },
    { key: 'vendorService', label: t('avizier.expVendorService', 'Serviciu Furnizor'), render: (r) => r.vendorService },
    { key: 'document', label: t('avizier.expDocument', 'Document'), render: (r) => r.document },
    { key: 'invoiced', label: t('avizier.expInvoicedQty', 'Cantitate (facturat)'), render: (r) => qty(r.invoicedQty, r.invoicedQtyUnit), num: true },
    { key: 'qtyDifference', label: t('avizier.expQtyDifference', 'Diferență'), render: (r) => qty(r.qtyDifference, r.invoicedQtyUnit), num: true },
    { key: 'totalCost', label: t('avizier.expTotalCost', 'Cost'), render: (r) => money(r.totalCost), num: true },
  ]
  const colByKey = new Map(cols.map((c) => [c.key, c]))

  // Column groups — collapsible, spreadsheet-style: collapsing a group hides its member columns
  // behind a single 1-slot header cell. "Furnizor" ends in totalCost, so the subtotal/footer rows
  // below always put the money value in the rightmost slot, whatever group currently owns it.
  // collapsedKey — which member column's value stands in for the whole group once collapsed
  // (Serviciu → its service name, Alocare → the split method, Furnizor → the cost).
  const colGroups: Array<{ key: string; label: string; keys: Array<typeof cols[number]['key']>; collapsedKey: typeof cols[number]['key'] }> = [
    { key: 'g-service', label: t('avizier.expColGroupService', 'Serviciu'), keys: ['domain', 'associationService', 'measured', 'measuredQtyBasis', 'unitCost'], collapsedKey: 'associationService' },
    { key: 'g-alloc', label: t('avizier.expColGroupAlloc', 'Alocare'), keys: ['splitMethod', 'beneficiaries'], collapsedKey: 'splitMethod' },
    { key: 'g-vendor', label: t('avizier.expColGroupVendor', 'Furnizor'), keys: ['vendorName', 'vendorService', 'document', 'invoiced', 'qtyDifference', 'totalCost'], collapsedKey: 'totalCost' },
  ]
  const toggleColGroup = (key: string) => setCollapsedGroups((prev) => {
    const next = new Set(prev)
    next.has(key) ? next.delete(key) : next.add(key)
    return next
  })
  const totalVisibleSlots = colGroups.reduce((s, g) => s + (collapsedGroups.has(g.key) ? 1 : g.keys.length), 0)
  const renderRowCells = (r: AvizierExpenseRow) => colGroups.flatMap((g) => {
    if (collapsedGroups.has(g.key)) {
      const c = colByKey.get(g.collapsedKey)!
      return [<td key={g.key} style={{ padding: '6px 10px', textAlign: c.num ? 'right' : 'left', color: 'var(--text, #111111)' }}>{c.render(r)}</td>]
    }
    return g.keys.map((k) => {
      const c = colByKey.get(k)!
      return <td key={String(c.key)} style={{ padding: '6px 10px', textAlign: c.num ? 'right' : 'left', color: 'var(--text, #111111)' }}>{c.render(r)}</td>
    })
  })

  // groupField === 'none' → one implicit group ("") holding every row, so the render loop below
  // stays a single code path either way.
  const groupKeyOf = (r: AvizierExpenseRow) => groupField === 'service' ? r.associationService : groupField === 'domain' ? r.domain : groupField === 'vendor' ? (r.vendorName === '—' ? t('avizier.expNoVendor', 'Fără furnizor') : r.vendorName) : ''
  const groupOrder: string[] = []
  const rowsByGroup = new Map<string, AvizierExpenseRow[]>()
  for (const r of rows) {
    const key = groupKeyOf(r)
    if (!rowsByGroup.has(key)) { rowsByGroup.set(key, []); groupOrder.push(key) }
    rowsByGroup.get(key)!.push(r)
  }
  if (groupField !== 'none') groupOrder.sort((a, b) => a.localeCompare(b, 'ro'))

  return (
    <div className="stack" style={{ gap: 8 }}>
      <div className="row" style={{ gap: 4, alignItems: 'center' }}>
        <span className="muted" style={{ fontSize: 15 }}>{t('avizier.expGroupBy', 'Grupează după')}:</span>
        <button type="button" className={groupField === 'none' ? 'btn primary small' : 'btn secondary small'} onClick={() => setGroupField('none')}>{t('avizier.expGroupNone', 'Fără grupare')}</button>
        <button type="button" className={groupField === 'service' ? 'btn primary small' : 'btn secondary small'} onClick={() => setGroupField('service')}>{t('avizier.expGroupService', 'Serviciu')}</button>
        <button type="button" className={groupField === 'domain' ? 'btn primary small' : 'btn secondary small'} onClick={() => setGroupField('domain')}>{t('avizier.expGroupDomain', 'Domeniu')}</button>
        <button type="button" className={groupField === 'vendor' ? 'btn primary small' : 'btn secondary small'} onClick={() => setGroupField('vendor')}>{t('avizier.expGroupVendor', 'Furnizor')}</button>
      </div>
    <div className="card" style={{ overflowX: 'auto', overflowY: 'auto', maxHeight: '70vh', padding: 0, minWidth: 0 }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 16 }}>
        <thead style={{ position: 'sticky', top: 0, zIndex: 5, background: 'var(--bg, #fff)' }}>
          <tr>
            {colGroups.map((g) => {
              const collapsed = collapsedGroups.has(g.key)
              return (
                <th key={g.key} colSpan={collapsed ? 1 : g.keys.length} rowSpan={collapsed ? 2 : 1}
                  onClick={() => toggleColGroup(g.key)}
                  style={{ padding: '6px 10px', textAlign: 'left', fontWeight: 700, cursor: 'pointer', userSelect: 'none', whiteSpace: 'nowrap', background: 'var(--muted-bg, #f4f4f5)', borderBottom: '1px solid var(--border, #eee)' }}
                  title={collapsed ? t('avizier.expColExpand', 'Extinde') : t('avizier.expColCollapse', 'Restrânge')}
                >
                  {collapsed ? '▸' : '▾'} {g.label}
                </th>
              )
            })}
          </tr>
          <tr style={{ borderBottom: '1px solid var(--border, #eee)' }}>
            {colGroups.flatMap((g) => collapsedGroups.has(g.key) ? [] : g.keys.map((k) => {
              const c = colByKey.get(k)!
              return <th key={String(c.key)} style={{ padding: '8px 10px', textAlign: c.num ? 'right' : 'left', whiteSpace: 'nowrap', fontWeight: 600 }}>{c.label}</th>
            }))}
          </tr>
        </thead>
        <tbody>
          {groupOrder.map((groupKey) => {
            const groupRows = rowsByGroup.get(groupKey)!
            const groupTotal = groupRows.reduce((s, r) => s + r.totalCost, 0)
            return (
              <React.Fragment key={groupKey || '_all'}>
                {groupField !== 'none' && (
                  <tr style={{ borderTop: '1px solid var(--border, #e5e5e5)', background: 'var(--muted-bg, #f4f4f5)' }}>
                    <td colSpan={totalVisibleSlots} style={{ padding: '6px 10px', fontWeight: 700 }}>{groupKey}</td>
                  </tr>
                )}
                {groupRows.map((r, i) => (
                  <tr key={i} style={{ borderTop: '1px solid var(--border, #f0f0f0)', fontVariantNumeric: 'tabular-nums' }}>
                    {renderRowCells(r)}
                  </tr>
                ))}
                {groupField !== 'none' && (
                  <tr style={{ borderTop: '1px solid var(--border, #e5e5e5)', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
                    <td colSpan={totalVisibleSlots - 1} style={{ padding: '6px 10px', textAlign: 'right' }}>{t('avizier.expGroupTotal', 'Subtotal')}</td>
                    <td style={{ padding: '6px 10px', textAlign: 'right' }}>{money(groupTotal)}</td>
                  </tr>
                )}
              </React.Fragment>
            )
          })}
        </tbody>
        <tfoot>
          <tr style={{ borderTop: '2px solid var(--border, #ccc)', fontWeight: 700 }}>
            <td colSpan={totalVisibleSlots - 1} style={{ padding: '8px 10px' }}>{t('avizier.totalRow', 'TOTAL')}</td>
            <td style={{ padding: '8px 10px', textAlign: 'right' }}>{money(totalCost)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
    </div>
  )
}
