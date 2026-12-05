import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const root = process.cwd()
const wrangler = resolve(root, 'node_modules/wrangler/bin/wrangler.js')
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1' }

export const digest = (token: string) => createHash('sha256').update(token).digest('hex')

function identity(organizationId: string) {
  return {
    userId: randomUUID(),
    organizationId,
    accessKey: randomBytes(32).toString('base64url'),
  }
}

function createFixtures() {
  const owner = identity(randomUUID())
  const secondOwner = identity(randomUUID())
  const viewer = identity(owner.organizationId)
  const expiredToken = randomBytes(32).toString('base64url')
  return { owner, secondOwner, viewer, expiredToken }
}

export type Fixtures = ReturnType<typeof createFixtures>

function seedSql({ owner, secondOwner, viewer, expiredToken }: Fixtures) {
  const members = [owner, secondOwner, viewer]
  const names = ['Тестовый владелец', 'Второй владелец', 'Наблюдатель']
  const roles = ['owner', 'owner', 'viewer']
  return [
    `INSERT INTO organizations (id, name) VALUES ('${owner.organizationId}', 'Тестовая организация'), ('${secondOwner.organizationId}', 'Вторая организация');`,
    ...members.flatMap((member, index) => [
      `INSERT INTO users (id, display_name) VALUES ('${member.userId}', '${names[index]}');`,
      `INSERT INTO organization_members (organization_id, user_id, role) VALUES ('${member.organizationId}', '${member.userId}', '${roles[index]}');`,
      `INSERT INTO access_keys (key_hash, organization_id, user_id) VALUES ('${digest(member.accessKey)}', '${member.organizationId}', '${member.userId}');`,
    ]),
    `INSERT INTO sessions (token_hash, access_key_hash, organization_id, user_id, created_at, expires_at)
     VALUES ('${digest(expiredToken)}', '${digest(owner.accessKey)}', '${owner.organizationId}', '${owner.userId}', unixepoch() - 7200, unixepoch() - 3600);`,
  ].join('\n')
}

export async function createLocalD1() {
  const folder = await mkdtemp(join(tmpdir(), 'abh-tests-'))
  const persist = join(folder, 'state')
  const fixtures = createFixtures()

  async function cli(args: string[], config?: string) {
    const flags = ['--local', '--persist-to', persist]
    if (config) flags.push('--config', config)
    try {
      const { stdout } = await execute(process.execPath, [wrangler, ...args, ...flags], {
        cwd: root,
        env,
        timeout: 30_000,
      })
      return stdout
    } catch (error) {
      if (error instanceof Error && 'stdout' in error && typeof error.stdout === 'string' && error.stdout.trim()) {
        throw new Error(error.stdout.trim(), { cause: error })
      }
      throw error
    }
  }

  return {
    folder,
    persist,
    fixtures,
    async migrate(config?: string) {
      await cli(['d1', 'migrations', 'apply', 'DB'], config)
    },
    async seed(config?: string) {
      const sqlPath = join(folder, 'fixtures.sql')
      await writeFile(sqlPath, seedSql(fixtures), { mode: 0o600 })
      await cli(['d1', 'execute', 'DB', '--file', sqlPath], config)
    },
    async query<T>(sql: string, config?: string) {
      const stdout = await cli(['d1', 'execute', 'DB', '--json', '--command', sql], config)
      const response: { results: T[] }[] = JSON.parse(stdout)
      return response.flatMap((statement) => statement.results)
    },
    async dispose() {
      await rm(folder, { recursive: true, force: true })
    },
  }
}

async function findOpenPort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((ready, failed) => {
    probe.once('error', failed)
    probe.listen(0, '127.0.0.1', ready)
  })
  const address = probe.address()
  await new Promise<void>((closed, failed) => {
    probe.close((error) => {
      if (error) failed(error)
      else closed()
    })
  })
  if (!address || typeof address === 'string') throw new Error('Could not allocate a Worker port')
  return address.port
}

interface FixtureOptions {
  entry?: string;
  scheduled?: boolean;
}

async function startWorker(persist: string, options: FixtureOptions) {
  const port = await findOpenPort()
  const origin = `http://127.0.0.1:${port}`
  const worker = spawn(process.execPath, [
    wrangler, 'dev', ...(options.entry ? [options.entry] : []),
    ...(options.scheduled ? ['--test-scheduled'] : []), '--local', '--persist-to', persist, '--ip', '127.0.0.1',
    '--port', String(port), '--inspector-port', '0', '--var', 'APP_ENV:test',
  ], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })

  let logs = ''
  function recordLogs(output: Buffer) {
    logs = (logs + output.toString()).slice(-8_000)
  }
  worker.stdout.on('data', recordLogs)
  worker.stderr.on('data', recordLogs)
  worker.once('error', (error) => recordLogs(Buffer.from(error.message)))

  const exited = new Promise<void>((done) => {
    worker.once('close', () => done())
  })
  async function dispose() {
    if (worker.exitCode !== null || worker.signalCode !== null) return
    worker.kill('SIGTERM')
    const timer = setTimeout(() => worker.kill('SIGKILL'), 3_000)
    try {
      await exited
    } finally {
      clearTimeout(timer)
    }
  }

  const deadline = Date.now() + 30_000
  while (Date.now() < deadline && worker.exitCode === null && worker.signalCode === null) {
    try {
      const ready = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(1_000) })
      if (ready.ok) return { origin, dispose, getLogs: () => logs }
    } catch {
      // Wrangler is still starting.
    }
    await delay(150)
  }
  await dispose()
  throw new Error(`Local Worker failed to start. Build the web assets with npm run build.\n${logs}`)
}

export async function startFixtureRuntime(options: FixtureOptions = {}) {
  const d1 = await createLocalD1()
  try {
    await d1.migrate()
    await d1.seed()
    let worker = await startWorker(d1.persist, options)
    return {
      get origin() { return worker.origin },
      getLogs: () => worker.getLogs(),
      fixtures: d1.fixtures,
      query: d1.query,
      async restart() {
        await worker.dispose()
        worker = await startWorker(d1.persist, options)
      },
      async dispose() {
        try {
          await worker.dispose()
        } finally {
          await d1.dispose()
        }
      },
    }
  } catch (error) {
    await d1.dispose()
    throw error
  }
}
