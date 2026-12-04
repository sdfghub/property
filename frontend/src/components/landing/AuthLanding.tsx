// Signed-out surface, in the look of the public site's landing page
// (site/pages/lista-de-asteptare.html): wordmark bar with the RO/EN switch, the headline and the
// auth form on the left, the Activitate phone on the right. AuthCard supplies the form that
// applies (sign in / invitation / forgot password / reset) as `children`.
import React from 'react'
import { useI18n } from '../../i18n/useI18n'
import '../../styles/landing.css'

// The phone is ~20 kB of markup + its styles; load it apart from the console bundle.
const PhonePreview = React.lazy(() => import('./PhonePreview'))

// The public waitlist page (served by the site next to the app).
const WAITLIST_URL = '/lista-de-asteptare/'

export function AuthLanding({ children, version }: { children: React.ReactNode; version?: string }) {
  const { t, lang, setLang } = useI18n()
  return (
    <div className="vic-landing">
      <header className="vic-bar">
        <div className="vic-wrap vic-bar-in">
          <a className="vic-brand" href="/" aria-label="VICUSIA" title={version || undefined}>
            <img src="/brand/vicusia-wordmark.png" alt="VICUSIA" width={119} height={14} />
          </a>
          <div className="vic-lang" role="group" aria-label="Limba / Language">
            {(['ro', 'en'] as const).map((l) => (
              <button key={l} type="button" aria-pressed={lang === l} onClick={() => setLang(l)}>
                {l.toUpperCase()}
              </button>
            ))}
          </div>
          <a className="vic-btn vic-btn-sm" href={WAITLIST_URL}>
            {t('landing.join')}
          </a>
        </div>
      </header>

      <main className="vic-hero">
        <div className="vic-wrap vic-hero-in">
          <div>
            <span className="vic-pill">{t('landing.pill')}</span>
            <h1>
              {lang === 'en' ? (
                <>
                  <em>Smart</em> property management
                </>
              ) : (
                <>
                  Administrarea <em>inteligentă</em> a proprietăților
                </>
              )}
            </h1>
            <p className="vic-motto">
              <b>{t('landing.mottoAccent')}</b> {t('landing.motto')}
            </p>
            <p className="vic-lead">
              {t('landing.leadPre')} <b>{t('landing.leadAccent')}</b> {t('landing.leadPost')}
            </p>
            <p className="vic-lead">
              {t('landing.sub1')}
              <br />
              {t('landing.sub2')}
            </p>
            <p className="vic-tagline" lang="en">
              Better buildings. Better living. Stronger communities.
            </p>
            <div className="vic-auth">{children}</div>
          </div>
          <div className="vic-phones">
            <React.Suspense fallback={<div className="vic-phone-placeholder" />}>
              <PhonePreview />
            </React.Suspense>
          </div>
        </div>
      </main>
    </div>
  )
}
