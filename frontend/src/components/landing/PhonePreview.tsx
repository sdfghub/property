// The "Activitate" phone from the public waitlist page, shown next to the login form.
// Markup, styles and English strings are generated from site/pages/lista-de-asteptare.html
// (npm run sync:landing-phone); this component only adds what that page's script does:
// the language switch and the Lift detail screen.
import React from 'react'
import { useI18n } from '../../i18n/useI18n'
import { PHONE_EN, PHONE_HTML } from './phone.generated'
import '../../styles/landing-phone.generated.css'

// data-t = text, data-h = markup, data-ta = aria-label (same convention as the site page).
const BINDINGS = [
  ['t', 'textContent'],
  ['h', 'innerHTML'],
  ['ta', 'aria-label'],
] as const

export default function PhonePreview() {
  const { lang } = useI18n()
  const hostRef = React.useRef<HTMLDivElement | null>(null)
  // Romanian is the markup itself; remember it so switching back from English restores it.
  const roRef = React.useRef<Map<Element, Record<string, string>> | null>(null)
  const markup = React.useMemo(() => ({ __html: PHONE_HTML }), [])

  React.useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const read = (el: Element, prop: string) => (prop === 'aria-label' ? el.getAttribute(prop) || '' : (el as any)[prop])
    const write = (el: Element, prop: string, value: string) => {
      if (prop === 'aria-label') el.setAttribute(prop, value)
      else (el as any)[prop] = value
    }
    if (!roRef.current) {
      const originals = new Map<Element, Record<string, string>>()
      BINDINGS.forEach(([attr, prop]) =>
        host.querySelectorAll(`[data-${attr}]`).forEach((el) => {
          originals.set(el, { ...(originals.get(el) || {}), [prop]: read(el, prop) })
        }),
      )
      roRef.current = originals
    }
    const originals = roRef.current
    BINDINGS.forEach(([attr, prop]) =>
      host.querySelectorAll<HTMLElement>(`[data-${attr}]`).forEach((el) => {
        const ro = originals.get(el)?.[prop]
        if (ro == null) return
        write(el, prop, lang === 'en' ? PHONE_EN[el.dataset[attr] || ''] ?? ro : ro)
      }),
    )
  }, [lang])

  React.useEffect(() => {
    const host = hostRef.current
    const detail = host?.querySelector<HTMLElement>('.ac-det')
    if (!host || !detail) return
    const open = (viaKeyboard: boolean) => {
      detail.hidden = false
      detail.scrollTop = 0
      if (viaKeyboard) detail.querySelector<HTMLElement>('.ac-back')?.focus({ preventScroll: true })
    }
    const close = () => {
      detail.hidden = true
    }
    const onClick = (e: MouseEvent) => {
      const target = e.target as Element
      if (target.closest('.ac-back')) close()
      else if (target.closest('[data-open-svc]')) open(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as Element
      if (e.key === 'Escape' && !detail.hidden) close()
      else if ((e.key === 'Enter' || e.key === ' ') && target.matches('[data-open-svc]')) {
        e.preventDefault()
        open(true)
      }
    }
    host.addEventListener('click', onClick)
    host.addEventListener('keydown', onKeyDown)
    return () => {
      host.removeEventListener('click', onClick)
      host.removeEventListener('keydown', onKeyDown)
    }
  }, [])

  // Static, repo-owned markup (generated at dev time from our own site page) — not user input.
  return <div className="vic-phone" ref={hostRef} dangerouslySetInnerHTML={markup} />
}
