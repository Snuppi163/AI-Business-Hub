import { useQuery } from '@tanstack/react-query'
import { CheckCircle2 } from 'lucide-react'
import type { z } from 'zod'
import { useCallback, useRef, useState, type FormEvent } from 'react'
import { acceptedLeadSchema, publicFormSchema, publicLeadData, publicLeadSchema, utmSchema } from '../../../packages/shared/src/intake.js'
import { ApiError, errorMessage, request } from './api'
import type { Language, MessageKey, Translate } from './i18n'
import { TurnstileChallenge } from './turnstile'
import { Failure, Notice, Pending } from './ui'
import './public-form.css'

const utmFields = ['source', 'medium', 'campaign', 'term', 'content'] as const
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i

interface Attempt { key: string; hash: string }
type PublicForm = z.infer<typeof publicFormSchema>

function readAttempt(storageKey: string): Attempt | null {
  try {
    const value = JSON.parse(window.sessionStorage.getItem(storageKey) ?? 'null') as Partial<Attempt> | null
    return typeof value?.key === 'string' && uuid.test(value.key) && typeof value.hash === 'string' && /^[a-f0-9]{64}$/.test(value.hash)
      ? { key: value.key, hash: value.hash }
      : null
  } catch {
    return null
  }
}

function writeAttempt(storageKey: string, attempt: Attempt | null) {
  try {
    if (attempt) window.sessionStorage.setItem(storageKey, JSON.stringify(attempt))
    else window.sessionStorage.removeItem(storageKey)
  } catch {
    // The mounted form still retains its latest attempt in memory.
  }
}

async function payloadHash(payload: unknown) {
  const encoded = new TextEncoder().encode(JSON.stringify(payload))
  const digest = await crypto.subtle.digest('SHA-256', encoded)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function publicError(error: unknown, fallback: MessageKey): MessageKey {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'SOURCE_INACTIVE': return 'formInactive'
      case 'FORM_CHANGED': return 'formChanged'
      case 'CHALLENGE_REQUIRED': return 'formChallengeNeeded'
      case 'INTAKE_LIMIT': return 'formQuota'
      case 'PUBLIC_INTAKE_UNAVAILABLE': return 'formUnavailable'
      case 'IDEMPOTENCY_CONFLICT': return 'formDuplicateKey'
    }
  }
  return errorMessage(error, fallback)
}

function LeadForm({ form, endpoint, t, language, reload }: {
  form: PublicForm
  endpoint: string
  t: Translate
  language: Language
  reload: () => void
}) {
  const storageKey = `hub-lead-attempt:${form.id}`
  const [previous, setPrevious] = useState(() => readAttempt(storageKey))
  const [failure, setFailure] = useState<MessageKey | null>(null)
  const [sent, setSent] = useState(false)
  const [sending, setSending] = useState(false)
  const [token, setToken] = useState<string | null>(null)
  const [challengeFailed, setChallengeFailed] = useState(false)
  const [challengeRevision, setChallengeRevision] = useState(0)
  const submission = useRef(false)

  const challengeChanged = useCallback((value: string | null) => {
    setToken(value)
    if (value) setChallengeFailed(false)
  }, [])

  const challengeError = useCallback(() => {
    setToken(null)
    setChallengeFailed(true)
  }, [])

  function resetChallenge() {
    setToken(null)
    setChallengeFailed(false)
    setChallengeRevision((value) => value + 1)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submission.current) return
    const fields = new FormData(event.currentTarget)
    const text = (name: string) => String(fields.get(name) ?? '').trim()
    const url = new URL(window.location.href)
    const utm = Object.fromEntries(utmFields.flatMap((field) => {
      const value = url.searchParams.get(`utm_${field}`)?.trim()
      return value && utmSchema.safeParse({ [field]: value }).success ? [[field, value]] : []
    }))
    const input = publicLeadSchema.safeParse({
      name: text('name'),
      email: text('email') || undefined,
      phone: text('phone') || undefined,
      company: form.companyEnabled ? text('company') || undefined : undefined,
      subject: text('subject'),
      message: text('message'),
      utm: form.utmEnabled ? utm : undefined,
      consent: fields.get('consent') === 'on',
      formVersion: form.formVersion,
      turnstileToken: token ?? undefined,
      website: text('website') || undefined,
    })
    if (!input.success) {
      const contactMissing = !text('email') && !text('phone')
      setFailure(contactMissing ? 'formContactRequired' : 'formInvalid')
      return
    }

    submission.current = true
    setSending(true)
    setFailure(null)
    try {
      const hash = await payloadHash(publicLeadData(input.data))
      const earlier = readAttempt(storageKey) ?? previous
      if (earlier && earlier.hash !== hash) {
        setFailure('formAttemptChanged')
        return
      }
      // An existing attempt may already have been stored by the server. It can be replayed
      // before a fresh challenge is ready.
      if (form.siteKey && !token && !earlier) {
        setFailure('formChallengeNeeded')
        return
      }
      const attempt = earlier ?? { hash, key: crypto.randomUUID() }
      setPrevious(attempt)
      writeAttempt(storageKey, attempt)
      await request(endpoint, acceptedLeadSchema, { method: 'POST', body: input.data, idempotencyKey: attempt.key, credentials: 'omit' })
      writeAttempt(storageKey, null)
      setPrevious(null)
      setSent(true)
    } catch (error) {
      setFailure(publicError(error, 'formRetryUnknown'))
      if (form.siteKey) resetChallenge()
    } finally {
      setSending(false)
      submission.current = false
    }
  }

  return <section className="login-panel public-lead-panel">
    <h1>{form.name}</h1>
    {sent
      ? <div className="form-done">
        <CheckCircle2 size={34} aria-hidden="true" />
        <h2>{t('formAccepted')}</h2>
        <p>{t('formAcceptedDescription')}</p>
        <button className="button secondary" type="button" onClick={() => { setSent(false); resetChallenge() }}>{t('formNew')}</button>
      </div>
      : <>
        <p>{t('formDescription')}</p>
        {failure && <Notice t={t}>{t(failure)}</Notice>}
        {failure === 'formChanged' && <button type="button" className="button secondary" onClick={reload}>{t('formReload')}</button>}
        {previous && <p className="form-replay" role="status">{t('formPriorAttempt')}</p>}
        <form className="editor public-lead-fields" onSubmit={(event) => void submit(event)}>
          <label>{t('clientName')} *<input name="name" required maxLength={160} autoComplete="name" /></label>
          <fieldset className="public-contact">
            <legend>{t('formContactRequired')}</legend>
            <div className="form-row">
              <label>{t('email')}<input name="email" type="email" maxLength={254} autoComplete="email" /></label>
              <label>{t('phone')}<input name="phone" type="tel" maxLength={40} autoComplete="tel" /></label>
            </div>
          </fieldset>
          {form.companyEnabled && <label>{t('company')}<input name="company" maxLength={160} autoComplete="organization" /></label>}
          <label>{t('leadSubject')} *<input name="subject" required maxLength={180} /></label>
          <label>{t('leadMessage')} *<textarea name="message" required maxLength={2000} rows={5} /></label>
          <div className="public-trap" aria-hidden="true"><input name="website" tabIndex={-1} autoComplete="off" /></div>
          <label className="public-consent"><input name="consent" type="checkbox" required />{form.consentText}</label>
          {form.siteKey && <TurnstileChallenge key={challengeRevision} siteKey={form.siteKey} sourceId={form.id} language={language} onChange={challengeChanged} onError={challengeError} />}
          {challengeFailed && <Failure t={t} retry={resetChallenge}>{t('formChallengeFailed')}</Failure>}
          <div className="public-form-actions">
            <button className="button primary" type="submit" disabled={sending}>{t(sending ? 'formSending' : 'formSend')}</button>
            {(failure === 'formAttemptChanged' || failure === 'formChanged' || failure === 'formDuplicateKey') && <button className="button secondary" type="button" onClick={() => {
              if (window.confirm(t('formConfirmNew'))) {
                writeAttempt(storageKey, null)
                setPrevious(null)
                setFailure(null)
              }
            }}>{t('formUseNew')}</button>}
          </div>
        </form>
      </>}
  </section>
}

export default function PublicLeadPage({ sourceId, header, language, t }: { sourceId: string; header: React.ReactNode; language: Language; t: Translate }) {
  const endpoint = `/api/public/leads/${encodeURIComponent(sourceId)}`
  const form = useQuery({
    queryKey: ['public-lead-form', sourceId],
    queryFn: ({ signal }) => request(endpoint, publicFormSchema, { signal, credentials: 'omit' }),
    staleTime: 0,
    gcTime: 0,
  })
  return <div className="public-shell login-shell">
    <header className="public-header">{header}</header>
    <main className="login-main public-lead-main">
      {form.isPending && <Pending t={t} />}
      {form.isError && <section className="login-panel"><h1>{t('formUnavailableTitle')}</h1><Failure t={t} retry={() => void form.refetch()}>{t(publicError(form.error, 'formUnavailable'))}</Failure></section>}
      {form.data && !form.isError && <LeadForm key={form.data.formVersion} form={form.data} endpoint={endpoint} t={t} language={language} reload={() => void form.refetch()} />}
    </main>
  </div>
}
