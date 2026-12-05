import { QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, BriefcaseBusiness, ChevronRight, ClipboardList, Eye, EyeOff, FormInput, Inbox, LayoutDashboard, ListTodo, LogOut, Moon, Sparkles, Sun, Users, Workflow } from 'lucide-react'
import { StrictMode, Suspense, lazy, useEffect, useState, useSyncExternalStore, type FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { accessKeySchema, sessionSchema, type Session } from '../../../packages/shared/src/index.js'
import { ApiError, errorMessage, request } from './api'
import { messages, type Language, type Translate } from './i18n'
import { Empty, Failure, Link, Notice, Pending, go } from './ui'
import './style.css'

const Overview = lazy(() => import('./overview'))
const Clients = lazy(() => import('./clients'))
const Deals = lazy(() => import('./deals'))
const PublicLeadPage = lazy(() => import('./public-form'))
const Leads = lazy(() => import('./lead-inbox'))
const Tasks = lazy(() => import('./tasks'))
const Sources = lazy(() => import('./sources'))
const Events = lazy(() => import('./intake-events'))
const Agents = lazy(() => import('./agent-studio'))
const Workflows = lazy(() => import('./workflow-studio'))

const navigation = [
  { path: '/app', label: 'overview', Icon: LayoutDashboard },
  { path: '/app/clients', label: 'clients', Icon: Users },
  { path: '/app/deals', label: 'deals', Icon: BriefcaseBusiness },
  { path: '/app/leads', label: 'leads', Icon: Inbox },
  { path: '/app/tasks', label: 'tasks', Icon: ListTodo },
  { path: '/app/sources', label: 'sources', Icon: FormInput },
  { path: '/app/events', label: 'events', Icon: ClipboardList },
  { path: '/app/agents', label: 'agents', Icon: Sparkles },
  { path: '/app/workflows', label: 'workflows', Icon: Workflow },
] as const

const sessionKey = ['session'] as const
const sessionEvents = typeof BroadcastChannel === 'function' ? new BroadcastChannel('hub-session') : null
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })
type Theme = 'light' | 'dark'

function preference(key: string) {
  try { return window.localStorage.getItem(`hub-${key}`) } catch { return null }
}

function savePreference(key: string, value: string) {
  try { window.localStorage.setItem(`hub-${key}`, value) } catch { /* Browser settings may block preferences. */ }
}

function subscribePath(callback: () => void) {
  window.addEventListener('popstate', callback)
  return () => window.removeEventListener('popstate', callback)
}

const pathname = () => window.location.pathname.replace(/\/$/, '') || '/'

function subscribeOnline(callback: () => void) {
  window.addEventListener('online', callback)
  window.addEventListener('offline', callback)
  return () => {
    window.removeEventListener('online', callback)
    window.removeEventListener('offline', callback)
  }
}

function Brand() {
  return <span className="brand"><span className="brand-mark"><Workflow size={21} strokeWidth={2.4} aria-hidden="true" /></span><span>AI Business Hub</span></span>
}

function Initials({ name }: { name: string }) {
  return <span className="avatar" aria-hidden="true">{name.trim().split(/\s+/).slice(0, 2).map((part) => part.charAt(0)).join('').toUpperCase()}</span>
}

function Landing({ controls, t }: { controls: React.ReactNode; t: Translate }) {
  return <div className="public-shell">
    <header className="public-header"><Link path="/"><Brand /></Link>{controls}</header>
    <main className="landing-main">
      <div className="landing-hero">
        <h1>{t('landingTitle')}</h1>
        <p>{t('landingDescription')}</p>
        <Link path="/app" className="button primary">{t('signIn')}</Link>
      </div>
      <section className="landing-features" aria-label={t('crm')}>
        <article><span className="feature-icon"><Users size={24} aria-hidden="true" /></span><h2>{t('landingClients')}</h2><p>{t('landingClientsDescription')}</p></article>
        <article><span className="feature-icon purple"><BriefcaseBusiness size={24} aria-hidden="true" /></span><h2>{t('landingDeals')}</h2><p>{t('landingDealsDescription')}</p></article>
      </section>
    </main>
  </div>
}

function Login({ controls, t, expired, onLogin }: { controls: React.ReactNode; t: Translate; expired: boolean; onLogin: (session: Session) => void }) {
  const [key, setKey] = useState('')
  const [show, setShow] = useState(false)
  const [invalid, setInvalid] = useState(false)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<unknown>(null)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    const value = accessKeySchema.safeParse(key.trim())
    if (!value.success) {
      setInvalid(true)
      return
    }
    setInvalid(false)
    setFailure(null)
    setPending(true)
    try {
      const session = await request('/api/auth/login', sessionSchema, { method: 'POST', body: { accessKey: value.data } })
      setKey('')
      onLogin(session)
    } catch (error) {
      setFailure(error)
    } finally {
      setPending(false)
    }
  }

  const failed = failure instanceof ApiError && failure.status === 401 ? 'invalidKey' : errorMessage(failure)
  return <div className="public-shell login-shell">
    <header className="public-header"><Link path="/"><Brand /></Link>{controls}</header>
    <main className="login-main"><section className="login-panel">
      <Link path="/" className="back-link"><ArrowLeft size={17} aria-hidden="true" />{t('home')}</Link>
      <h1>{t('login')}</h1>
      <p>{t('accessHint')}</p>
      {expired && !failure && <Notice t={t}>{t('sessionExpired')}</Notice>}
      {Boolean(failure) && <Notice t={t}>{t(failed)}</Notice>}
      <form onSubmit={(event) => void submit(event)} className="login-form">
        <label htmlFor="access-key">{t('accessKey')}</label>
        <div className="input-with-button"><input id="access-key" type={show ? 'text' : 'password'} autoComplete="current-password" required maxLength={100}
          autoCapitalize="none" spellCheck="false" value={key} aria-invalid={invalid ? true : undefined}
          aria-describedby={invalid ? 'key-error' : undefined} onChange={(event) => { setKey(event.target.value); setInvalid(false); setFailure(null) }} />
          <button type="button" className="icon-button" aria-label={t(show ? 'hideKey' : 'showKey')} onClick={() => setShow((value) => !value)}>{show ? <EyeOff size={19} /> : <Eye size={19} />}</button></div>
        {invalid && <p id="key-error" className="field-error" role="alert">{t('accessKeyFormat')}</p>}
        <button className="button primary" type="submit" disabled={pending}>{t(pending ? 'signingIn' : 'signIn')}</button>
      </form>
    </section></main>
  </div>
}

function Shell({ path, session, language, t, controls, onSignOut }: { path: string; session: Session; language: Language; t: Translate; controls: React.ReactNode; onSignOut: () => void }) {
  const leadId = /^\/app\/leads\/([^/]+)$/.exec(path)?.[1]
  const runId = /^\/app\/agents\/([^/]+)$/.exec(path)?.[1]
  const workflowId = /^\/app\/workflows\/([^/]+)$/.exec(path)?.[1]
  const workflowRunId = /^\/app\/workflows\/runs\/([^/]+)$/.exec(path)?.[1]
  const activePath = workflowId || workflowRunId ? '/app/workflows' : leadId ? '/app/leads' : runId ? '/app/agents' : path
  const pages = navigation.filter(({ label }) => label !== 'sources' || session.role === 'owner')
  const page = pages.find(({ path: target }) => target === activePath)
  const intake = { t, language, workspace: session }
  const canWrite = ['owner', 'admin', 'manager'].includes(session.role)
  const signOut = useMutation({ mutationFn: () => request('/api/auth/logout', null, { method: 'POST', workspace: session }), onSuccess: onSignOut })
  const revoke = useMutation({ mutationFn: () => request('/api/auth/revoke-sessions', null, { method: 'POST', workspace: session }), onSuccess: onSignOut })
  const failure = signOut.error ?? revoke.error
  const offline = !useSyncExternalStore(subscribeOnline, () => navigator.onLine)

  return <div className="app-shell">
    <a className="skip-link" href="#main-content">{t('skipToContent')}</a>
    <aside className="sidebar">
      <Link path="/app" className="sidebar-brand"><Brand /></Link>
      <div className="sidebar-main">
        <div className="side-group">{t('workspace')}</div>
        <nav className="side-nav" aria-label={t('navigation')}>
          {pages.map(({ path: target, label, Icon }) => <Link key={target} path={target} active={activePath === target} className="nav-link"><Icon size={20} aria-hidden="true" /><span>{t(label)}</span></Link>)}
        </nav>
      </div>
      <div className="sidebar-bottom"><span title={t('activeOrganization')}>{session.organization.name}</span></div>
    </aside>
    <div className="workspace">
      <header className="topbar">
        <div className="breadcrumbs"><span>{t('crm')}</span><ChevronRight size={15} aria-hidden="true" /><strong>{t(page?.label ?? 'overview')}</strong></div>
        <div className="topbar-actions">{controls}
          <details className="account"><summary aria-label={session.user.displayName}><Initials name={session.user.displayName} /><span className="account-name">{session.user.displayName}</span></summary>
            <div className="account-menu">
              <strong>{session.user.displayName}</strong><small>{session.organization.name}</small>
              <button type="button" onClick={() => { revoke.reset(); signOut.mutate() }} disabled={signOut.isPending || revoke.isPending}><LogOut size={17} aria-hidden="true" />{t('logout')}</button>
              <button type="button" onClick={() => { if (window.confirm(t('confirmRevoke'))) { signOut.reset(); revoke.mutate() } }} disabled={signOut.isPending || revoke.isPending}>{t('revokeSessions')}</button>
            </div>
          </details>
        </div>
      </header>
      <main className="workspace-main" id="main-content" tabIndex={-1}>
        {offline && <Notice t={t}>{t('offline')}</Notice>}
        {failure && <Notice t={t} onDismiss={() => { signOut.reset(); revoke.reset() }}>{t(errorMessage(failure))}</Notice>}
        <Suspense fallback={<Pending t={t} />}>
          {path === '/app' && <Overview t={t} language={language} workspace={session} />}
          {path === '/app/clients' && <Clients t={t} language={language} canWrite={canWrite} workspace={session} />}
          {path === '/app/deals' && <Deals t={t} language={language} canWrite={canWrite} workspace={session} />}
          {activePath === '/app/leads' && <Leads {...intake} leadId={leadId} />}
          {path === '/app/tasks' && <Tasks {...intake} />}
          {path === '/app/events' && <Events {...intake} />}
          {activePath === '/app/agents' && <Agents {...intake} runId={runId} />}
          {activePath === '/app/workflows' && <Workflows {...intake} workflowId={workflowId} runId={workflowRunId} />}
          {path === '/app/sources' && (session.role === 'owner'
            ? <Sources {...intake} />
            : <Empty icon={<FormInput aria-hidden="true" />} title={t('sources')}>{t('sourceOwnerOnly')}</Empty>)}
          {!page && path !== '/app/sources' && <Empty icon={<LayoutDashboard aria-hidden="true" />} title={t('pageNotFound')} action={<Link path="/app" className="button primary">{t('goOverview')}</Link>}>{null}</Empty>}
        </Suspense>
      </main>
    </div>
  </div>
}

function Protected({ path, language, controls, t }: { path: string; language: Language; controls: React.ReactNode; t: Translate }) {
  const client = useQueryClient()
  const [expired, setExpired] = useState(false)
  const [revalidating, setRevalidating] = useState(false)
  const { data: session, isPending, isError, isFetching, isFetchedAfterMount, error, refetch } = useQuery({
    queryKey: sessionKey,
    queryFn: async ({ signal }): Promise<Session | null> => {
      try { return await request('/api/auth/session', sessionSchema, { signal }) } catch (error) {
        if (error instanceof ApiError && error.status === 401) return null
        throw error
      }
    },
    refetchOnMount: 'always',
  })

  useEffect(() => {
    function clearExpiredSession() {
      setExpired(true)
      client.setQueryData(sessionKey, null)
      client.removeQueries({ queryKey: ['crm'] })
      client.getMutationCache().clear()
    }
    async function refreshWorkspace() {
      setRevalidating(true)
      setExpired(false)
      client.removeQueries({ queryKey: ['crm'] })
      client.getMutationCache().clear()
      await refetch({ cancelRefetch: false })
      setRevalidating(false)
    }
    function handleWorkspaceChange() { void refreshWorkspace() }
    window.addEventListener('session-expired', clearExpiredSession)
    window.addEventListener('workspace-changed', handleWorkspaceChange)
    sessionEvents?.addEventListener('message', handleWorkspaceChange)
    return () => {
      window.removeEventListener('session-expired', clearExpiredSession)
      window.removeEventListener('workspace-changed', handleWorkspaceChange)
      sessionEvents?.removeEventListener('message', handleWorkspaceChange)
    }
  }, [client, refetch])

  function signedOut() {
    setExpired(false)
    client.setQueryData(sessionKey, null)
    client.removeQueries({ queryKey: ['crm'] })
    client.getMutationCache().clear()
    sessionEvents?.postMessage('changed')
    go('/app')
  }

  if (isPending || isError || revalidating || (isFetching && !isFetchedAfterMount)) return <div className="public-shell login-shell">
    <header className="public-header"><Link path="/"><Brand /></Link>{controls}</header>
    <main className="login-main">
      {isError ? <Failure t={t} retry={() => void refetch()}>{t(errorMessage(error, 'sessionError'))}</Failure> : <Pending t={t} />}
      {revalidating && <p role="status">{t('workspaceChanged')}</p>}
    </main>
  </div>
  if (!session) return <Login controls={controls} t={t} expired={expired} onLogin={(data) => {
    setExpired(false)
    client.setQueryData(sessionKey, data)
    sessionEvents?.postMessage('changed')
  }} />
  return <Shell key={JSON.stringify([session.organization.id, session.user.id, session.role])} path={path} session={session} language={language} t={t} controls={controls} onSignOut={signedOut} />
}

function App() {
  const path = useSyncExternalStore(subscribePath, pathname)
  const [language, setLanguage] = useState<Language>(() => preference('language') === 'en' ? 'en' : 'ru')
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = preference('theme')
    return saved === 'dark' || saved === 'light' ? saved : window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  })
  useEffect(() => { document.documentElement.lang = language; savePreference('language', language) }, [language])
  useEffect(() => { document.documentElement.dataset.theme = theme; savePreference('theme', theme) }, [theme])
  const t: Translate = (key) => messages[language][key]
  const newTheme = theme === 'dark' ? 'light' : 'dark'

  const controls = <div className="preferences">
    <div className="language-control" role="group" aria-label={t('language')}>
      <button type="button" aria-pressed={language === 'ru'} onClick={() => setLanguage('ru')} lang="ru">RU</button>
      <button type="button" aria-pressed={language === 'en'} onClick={() => setLanguage('en')} lang="en">EN</button>
    </div>
    <button className="icon-button theme-button" type="button" title={t(newTheme)} aria-label={t(newTheme)} onClick={() => setTheme(newTheme)}>{theme === 'dark' ? <Sun size={19} /> : <Moon size={18} />}</button>
  </div>

  if (path === '/') return <Landing controls={controls} t={t} />
  const publicSource = /^\/p\/([^/]+)$/.exec(path)?.[1]
  if (publicSource) return <Suspense fallback={<Pending t={t} />}><PublicLeadPage sourceId={publicSource} language={language} t={t}
    header={<><Link path="/"><Brand /></Link>{controls}</>} /></Suspense>
  if (!path.startsWith('/app/') && path !== '/app') return <div className="public-shell">
    <header className="public-header"><Link path="/"><Brand /></Link>{controls}</header>
    <main className="login-main"><Empty icon={<LayoutDashboard aria-hidden="true" />} title={t('pageNotFound')} action={<Link path="/" className="button primary">{t('home')}</Link>}>{null}</Empty></main>
  </div>
  return <Protected path={path} language={language} controls={controls} t={t} />
}

createRoot(document.getElementById('root')!).render(<StrictMode><QueryClientProvider client={queryClient}><App /></QueryClientProvider></StrictMode>)
