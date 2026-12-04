import type React from 'react'

// Shared look of the cards on the association dashboard (Acasă → Today): the big collapsible
// section cards, their small inner cards and the round +/− toggle. TodayHome's money cards and the
// services card both use these, so the page stays visually consistent.

export const outerCardStyle: React.CSSProperties = {
  background: 'var(--surface)', border: 0, borderRadius: 14,
  padding: '20px 24px', boxShadow: 'none',
}
export const sectionLabelStyle: React.CSSProperties = {
  fontSize: 14, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--text)', fontWeight: 600,
}
export const bigNumberStyle: React.CSSProperties = { fontSize: 28, fontWeight: 700, letterSpacing: '-0.01em', marginTop: 6 }
export const collapseBtnStyle: React.CSSProperties = {
  width: 32, height: 32, borderRadius: 999, border: '1px solid var(--border, #e5e5e5)', background: '#fff',
  color: 'var(--text, #111111)', cursor: 'pointer', fontSize: 17, lineHeight: 1, flexShrink: 0,
}
export const innerCardStyle: React.CSSProperties = {
  background: '#fff', border: 0, borderRadius: 12, padding: 14,
}
