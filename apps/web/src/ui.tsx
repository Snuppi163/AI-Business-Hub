import { AlertCircle, CheckCircle2, LoaderCircle, Search, X } from 'lucide-react'
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import type { Translate } from './i18n'

export function go(path: string) {
  if (window.location.pathname === path) return
  if (!window.dispatchEvent(new Event('app:navigate', { cancelable: true }))) return
  window.history.pushState(null, '', path)
  window.dispatchEvent(new PopStateEvent('popstate'))
  window.scrollTo(0, 0)
}

export function Link({ path, children, className, active }: { path: string; children: ReactNode; className?: string; active?: boolean }) {
  function navigate(event: MouseEvent<HTMLAnchorElement>) {
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    go(path)
  }
  return <a href={path} className={className} aria-current={active ? 'page' : undefined} onClick={navigate}>{children}</a>
}

export function useDebounce(value: string, delay = 250) {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delay)
    return () => window.clearTimeout(timer)
  }, [delay, value])
  return debounced
}

export function useCreateKey() {
  const last = useRef<{ payload: string; key: string }>(null)
  return (payload: unknown) => {
    const encoded = JSON.stringify(payload)
    if (last.current?.payload !== encoded) last.current = { payload: encoded, key: crypto.randomUUID() }
    return last.current.key
  }
}

export function Pending({ t }: { t: Translate }) {
  return <div className="pending" role="status"><LoaderCircle aria-hidden="true" />{t('loading')}</div>
}

export function Notice({ children, success = false, onDismiss, t }: { children: ReactNode; success?: boolean; onDismiss?: () => void; t: Translate }) {
  return <div className={`notice ${success ? 'notice-success' : 'notice-error'}`} role={success ? 'status' : 'alert'}>
    {success ? <CheckCircle2 aria-hidden="true" size={19} /> : <AlertCircle aria-hidden="true" size={19} />}
    <span>{children}</span>
    {onDismiss && <button className="icon-button" type="button" onClick={onDismiss} title={t('close')} aria-label={t('close')}><X size={16} /></button>}
  </div>
}

export function Failure({ children, retry, t }: { children: ReactNode; retry: () => void; t: Translate }) {
  return <div className="failure"><Notice t={t}>{children}</Notice><button type="button" className="button secondary" onClick={retry}>{t('retry')}</button></div>
}

export function Empty({ icon, title, children, action }: { icon: ReactNode; title: string; children: ReactNode; action?: ReactNode }) {
  return <div className="empty"><div className="empty-icon">{icon}</div><h2>{title}</h2><p>{children}</p>{action}</div>
}

export function SearchField({ value, setValue, label, placeholder, t }: { value: string; setValue: (value: string) => void; label: string; placeholder: string; t: Translate }) {
  return <div className="search-field">
    <Search size={18} aria-hidden="true" />
    <input type="search" aria-label={label} placeholder={placeholder} maxLength={100} value={value} onChange={(event) => setValue(event.target.value)} />
    {value && <button type="button" className="icon-button" onClick={() => setValue('')} title={t('reset')} aria-label={t('reset')}><X size={17} /></button>}
  </div>
}

export function Dialog({ title, t, onClose, children }: { title: string; t: Translate; onClose: () => void; children: ReactNode }) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = dialogRef.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])
  return <dialog ref={dialogRef} aria-labelledby="editor-title" onCancel={(event) => { event.preventDefault(); onClose() }}>
    <header className="dialog-header"><h2 id="editor-title">{title}</h2><button type="button" className="icon-button" aria-label={t('close')} title={t('close')} onClick={onClose}><X size={22} /></button></header>
    {children}
  </dialog>
}

export function PageHeading({ title, description, children }: { title: string; description: string; children?: ReactNode }) {
  return <header className="page-heading"><div><h1>{title}</h1><p>{description}</p></div>{children}</header>
}

export function Pagination({ position, previous, next, t }: { position: number; previous?: () => void; next?: () => void; t: Translate }) {
  if (!previous && !next) return null
  return <nav className="pagination" aria-label={t('page')}>
    <span>{t('page')} {position + 1}</span>
    <div><button type="button" className="button secondary" onClick={previous} disabled={!previous}>{t('previous')}</button>
      <button type="button" className="button secondary" onClick={next} disabled={!next}>{t('next')}</button></div>
  </nav>
}
