import React from 'react'

// One look for every chart in the app — App Store Connect (Apple) in VICUSIA colours:
//  - the main series is petrol: bars with a vertical gradient (lighter top → deeper base), lines
//    2px with a soft gradient area underneath; secondary series are cool greys, never other hues;
//  - status hues (good / warning / serious / critical) only where the data IS a status, with a legend;
//  - dashed hairline grid, value labels on the left in muted ink, 13px; rounded bar tops;
//  - hover = a faint column wash + a white floating tooltip.
export const CHART = {
  accent: '#0e4d6b',
  accentLight: '#3f86a8',
  accentArea: 'rgba(14, 77, 107, 0.12)',
  greys: ['#d5dde2', '#9aa7b0', '#5f6b73'] as const,
  grid: 'rgba(17, 17, 17, 0.14)',
  gridDash: '3 4',
  baseline: 'rgba(17, 17, 17, 0.28)',
  axis: 'var(--muted)',
  hover: 'rgba(14, 77, 107, 0.06)',
  font: 13,
  line: 2,
  dot: 4.5,
  radius: 4,
  barFill: 'url(#vx-bar)',
  areaFill: 'url(#vx-area)',
  status: { good: '#22a06b', warning: '#f5b400', serious: '#f28c28', critical: '#e53935', none: '#a7b0b6' },
}

// Gradients referenced by CHART.barFill / CHART.areaFill — render once inside each <svg>.
export function ChartDefs() {
  return React.createElement('defs', null,
    React.createElement('linearGradient', { id: 'vx-bar', x1: 0, x2: 0, y1: 0, y2: 1 },
      React.createElement('stop', { offset: '0%', stopColor: CHART.accentLight }),
      React.createElement('stop', { offset: '100%', stopColor: CHART.accent })),
    React.createElement('linearGradient', { id: 'vx-area', x1: 0, x2: 0, y1: 0, y2: 1 },
      React.createElement('stop', { offset: '0%', stopColor: CHART.accent, stopOpacity: 0.22 }),
      React.createElement('stop', { offset: '100%', stopColor: CHART.accent, stopOpacity: 0.02 })))
}

// Floating tooltip box (HTML overlay next to an SVG chart).
export const chartTip: Record<string, string | number> = {
  background: '#fff',
  border: '1px solid rgba(17, 17, 17, 0.08)',
  borderRadius: 12,
  boxShadow: '0 1px 2px rgba(17,17,17,0.04), 0 12px 32px rgba(17,17,17,0.12)',
  padding: '8px 12px',
  fontSize: 14,
  lineHeight: 1.45,
  pointerEvents: 'none',
}

// Bar with a rounded top (data end) and a square foot on the baseline.
export function barUp(x: number, w: number, top: number, base: number, r = CHART.radius) {
  const h = base - top
  if (h <= 0.5) return ''
  const rr = Math.min(r, w / 2, h)
  return `M${x},${base}V${top + rr}Q${x},${top} ${x + rr},${top}H${x + w - rr}Q${x + w},${top} ${x + w},${top + rr}V${base}Z`
}
