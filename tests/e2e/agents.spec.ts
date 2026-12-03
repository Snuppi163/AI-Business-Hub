import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { agentRunDetailSchema, agentSettingsSchema } from '../../packages/shared/src/agents'
import { leadListSchema, sourceSchema } from '../../packages/shared/src/intake'
import { sessionSchema } from '../../packages/shared/src/index'
import { startFixtureRuntime } from '../support/runtime'

const widths = [320, 360, 390, 430, 768, 1024, 1440]

function setting(name: 'ABH_E2E_ORIGIN' | 'ABH_E2E_ACCESS_KEY') {
  const value = process.env[name]
  if (!value) throw new Error(`Missing Playwright fixture setting ${name}`)
  return value
}

test('configures Agent Studio and keeps live execution unavailable without Workers AI', async ({ page }) => {
  const origin = setting('ABH_E2E_ORIGIN')
  const agent = 'Lead Assistant QA'
  await page.setViewportSize({ width: 320, height: 690 })
  await page.goto(`${origin}/app/agents`)
  await page.getByLabel('Ключ доступа').fill(setting('ABH_E2E_ACCESS_KEY'))
  await page.getByRole('button', { name: 'Войти', exact: true }).tap()
  await expect(page.getByRole('heading', { name: 'AI-агенты', exact: true })).toBeVisible()
  await expect(page.getByText('Workers AI недоступен.', { exact: false })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Запустить агента' })).toBeDisabled()

  for (const width of widths) {
    await page.setViewportSize({ width, height: 820 })
    const dimensions = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      viewport: document.documentElement.clientWidth,
    }))
    expect(dimensions.scroll, `Agent Studio at ${width}px`).toBeLessThanOrEqual(dimensions.viewport + 1)
  }
  await page.setViewportSize({ width: 320, height: 690 })
  await page.getByRole('button', { name: 'Настроить агента' }).tap()
  const editor = page.getByRole('dialog', { name: 'Настройки агента' })
  await expect(editor).toBeVisible()
  const bounds = await editor.boundingBox()
  if (!bounds) throw new Error('Agent settings dialog was unavailable')
  expect(bounds.x).toBeGreaterThanOrEqual(0)
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(321)
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(691)
  await editor.getByLabel('Имя агента').fill(agent)
  await editor.getByLabel('Описание').fill('Обрабатывает сохранённые заявки.')
  await editor.getByLabel('Системные инструкции').fill('Используй только сохранённые сведения.')
  await expect(editor.getByRole('checkbox', { name: 'Включить агента' })).toBeDisabled()
  await editor.getByRole('button', { name: 'Сохранить' }).tap()
  await expect(editor).toBeHidden()
  await expect(page.getByRole('heading', { name: agent })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('heading', { name: agent })).toBeVisible()
  const settingsResponse = await page.request.get(`${origin}/api/agents`)
  expect(settingsResponse.ok()).toBe(true)
  expect(agentSettingsSchema.parse(await settingsResponse.json())).toMatchObject({
    available: false,
    config: { name: agent, enabled: false, autoEnabled: false, version: 1 },
  })

  const smokeResponse = page.waitForResponse((response) => response.url() === `${origin}/api/agents/smoke` && response.request().method() === 'POST')
  await page.getByRole('button', { name: 'Проверить Workers AI' }).tap()
  const smoke = await smokeResponse
  expect(smoke.status()).toBe(503)
  expect(await smoke.json()).toMatchObject({ error: { code: 'AI_UNAVAILABLE' } })
  await expect(page.getByRole('alert').filter({ hasText: 'Workers AI недоступен' })).toHaveCount(2)

  const sessionResponse = await page.request.get(`${origin}/api/auth/session`)
  const session = sessionSchema.parse(await sessionResponse.json())
  const start = await page.request.post(`${origin}/api/agents/runs`, {
    data: { leadId: randomUUID() },
    headers: {
      Origin: origin,
      'X-Workspace-Id': session.organization.id,
      'X-Workspace-User': session.user.id,
      'Idempotency-Key': randomUUID(),
    },
  })
  expect(start.status()).toBe(503)
  expect(await start.json()).toMatchObject({ error: { code: 'AI_UNAVAILABLE' } })
  await expect(page.getByText('Запусков пока нет', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'EN', exact: true }).tap()
  await expect(page.getByRole('heading', { name: 'AI agents', exact: true })).toBeVisible()
  const runPath = await page.goto(`${origin}/app/agents/${randomUUID()}`)
  expect(runPath?.status()).toBe(200)
  await expect(page.getByRole('alert')).toContainText('The record was not found.')
})

test('drives a persisted lead through confirmation with the isolated test provider', async ({ page }) => {
  test.setTimeout(65_000)
  const local = await startFixtureRuntime({ entry: 'tests/support/agent-worker.ts' })
  const { origin } = local
  try {
    await page.setViewportSize({ width: 390, height: 820 })
    await page.goto(`${origin}/app/agents`)
    await page.getByLabel('Ключ доступа').fill(local.fixtures.owner.accessKey)
    await page.getByRole('button', { name: 'Войти', exact: true }).tap()
    await expect(page.getByRole('heading', { name: 'AI-агенты', exact: true })).toBeVisible()

    const workspaceHeaders = {
      Origin: origin,
      'X-Workspace-Id': local.fixtures.owner.organizationId,
      'X-Workspace-User': local.fixtures.owner.userId,
    }
    const created = await page.request.post(`${origin}/api/intake/sources`, {
      data: { name: 'Форма для сценария агента', active: true, consentText: 'Согласие на обработку заявки.' },
      headers: { ...workspaceHeaders, 'Idempotency-Key': randomUUID() },
    })
    expect(created.status()).toBe(201)
    const source = sourceSchema.parse(await created.json())
    const received = await page.request.post(`${origin}/api/public/leads/${source.id}`, {
      data: {
        name: 'Клиент из теста', email: 'browser-agent@example.test', subject: 'Проверка Lead Assistant',
        message: 'Нужна консультация по сопровождению.', consent: true, formVersion: source.version,
      },
      headers: { Origin: origin, 'Idempotency-Key': randomUUID() },
    })
    expect(received.status()).toBe(201)
    expect((await page.request.post(`${origin}/api/intake/events/process`, { headers: workspaceHeaders })).status()).toBe(200)
    const leads = await page.request.get(`${origin}/api/intake/leads`, { headers: workspaceHeaders })
    const [lead] = leadListSchema.parse(await leads.json()).items
    expect(lead?.status).toBe('processed')

    await page.getByRole('button', { name: 'Проверить Workers AI' }).tap()
    await expect(page.getByText('Workers AI ответил на контрольный запрос.', { exact: false })).toBeVisible()
    await expect(page.getByText('15 / 500 · Оценочные единицы', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Настроить агента' }).tap()
    const editor = page.getByRole('dialog', { name: 'Настройки агента' })
    const enabled = editor.getByRole('checkbox', { name: 'Включить агента' })
    await expect(enabled).toBeEnabled()
    await enabled.check()
    await editor.getByRole('button', { name: 'Сохранить' }).tap()
    await expect(editor).toBeHidden()
    await page.getByRole('combobox', { name: 'Заявка', exact: true }).selectOption(lead!.id)
    await page.getByRole('button', { name: 'Запустить агента' }).tap()
    await expect(page.getByRole('heading', { name: 'Запуск агента', exact: true })).toBeVisible()

    const runId = new URL(page.url()).pathname.split('/').at(-1)
    const runPath = `${origin}/api/agents/runs/${runId}`
    let approvals = 0
    for (let index = 0; index < 15; index++) {
      const current = agentRunDetailSchema.parse(await (await page.request.get(runPath, { headers: workspaceHeaders })).json())
      if (current.run.status === 'completed') break
      if (current.run.status === 'waiting_approval') {
        const approval = page.getByRole('button', { name: 'Подтвердить действие' })
        const result = page.waitForResponse((response) => response.url() === `${runPath}/approve`)
        await approval.tap()
        expect((await result).status()).toBe(200)
        approvals++
      } else {
        expect(current.run.status).toBe('pending')
        const result = page.waitForResponse((response) => response.url() === `${runPath}/advance`)
        await page.getByRole('button', { name: 'Выполнить следующий шаг' }).tap()
        expect((await result).status()).toBe(200)
      }
    }
    expect(approvals).toBe(3)
    await page.reload()
    await expect(page.getByText('Здравствуйте. Уточните необходимые услуги.', { exact: true })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'История выполнения' })).toBeVisible()
    const saved = agentRunDetailSchema.parse(await (await page.request.get(runPath, { headers: workspaceHeaders })).json())
    expect(saved.run).toMatchObject({ status: 'completed', leadId: lead!.id, toolsUsed: 4, step: 5 })
    expect(saved.calls).toHaveLength(5)

    for (const width of widths) {
      await page.setViewportSize({ width, height: 820 })
      const fullWidth = await page.evaluate(() => document.documentElement.scrollWidth)
      expect(fullWidth, `Run trace at ${width}px`).toBeLessThanOrEqual(width + 1)
    }
  } finally {
    await local.dispose()
  }
})
