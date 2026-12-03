import { useEffect, useRef } from 'react'
import type { Language } from './i18n'

interface TurnstileApi {
  render(element: HTMLElement, options: {
    sitekey: string
    action: string
    cData: string
    language: string
    size: 'compact'
    callback: (token: string) => void
    'expired-callback': () => void
    'timeout-callback': () => void
    'error-callback': () => void
  }): string
  remove(widget: string): void
}

interface TurnstileWindow extends Window { turnstile?: TurnstileApi }

let scriptLoad: Promise<TurnstileApi> | undefined

function loadTurnstile() {
  const configured = (window as TurnstileWindow).turnstile
  if (configured) return Promise.resolve(configured)
  if (!scriptLoad) {
    scriptLoad = new Promise<TurnstileApi>((resolve, reject) => {
      const script = document.createElement('script')
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
      script.async = true
      const timeout = window.setTimeout(fail, 15_000)
      function fail() {
        window.clearTimeout(timeout)
        script.remove()
        reject(new Error('Turnstile could not be loaded'))
      }
      script.addEventListener('load', () => {
        const api = (window as TurnstileWindow).turnstile
        if (api) {
          window.clearTimeout(timeout)
          resolve(api)
        } else {
          fail()
        }
      }, { once: true })
      script.addEventListener('error', fail, { once: true })
      document.head.appendChild(script)
    }).catch((error: unknown) => {
      scriptLoad = undefined
      throw error
    })
  }
  return scriptLoad
}

export function TurnstileChallenge({ siteKey, sourceId, language, onChange, onError }: {
  siteKey: string
  sourceId: string
  language: Language
  onChange: (token: string | null) => void
  onError: () => void
}) {
  const container = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let active = true
    let widget: string | undefined
    let registered: TurnstileApi | undefined
    onChange(null)
    void loadTurnstile().then((api) => {
      if (!active || !container.current) return
      registered = api
      widget = api.render(container.current, {
        sitekey: siteKey,
        action: 'lead_submit',
        cData: sourceId,
        language,
        size: 'compact',
        callback: (token) => { if (active) onChange(token) },
        'expired-callback': () => { if (active) onChange(null) },
        'timeout-callback': () => { if (active) onError() },
        'error-callback': () => { if (active) onError() },
      })
    }).catch(() => { if (active) onError() })
    return () => {
      active = false
      if (widget !== undefined) registered?.remove(widget)
    }
  }, [siteKey, sourceId, language, onChange, onError])

  return <div ref={container} className="public-challenge" />
}
