import { expect, test, type Page } from '@playwright/test'
import { summarySchema } from '../../packages/shared/src/index'
import { eventListSchema, intakeMetricsSchema, taskListSchema } from '../../packages/shared/src/intake'

const widths = [320, 360, 390, 430, 768, 1024, 1440]
const sourceTitle = 'Тестовая форма заявок'
const leadTitle = 'Нужна консультация'
const leadEmail = 'intake-e2e@example.test'
const consent = 'Согласен на обработку обращения'
const manualTask = 'Назначить звонок'

function setting(name: 'ABH_E2E_ORIGIN' | 'ABH_E2E_INTAKE_KEY') {
  const value = process.env[name]
  if (!value) throw new Error(`Missing Playwright fixture setting ${name}`)
  return value
}

async function checkWidth(page: Page, heading: string) {
  await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible()
  for (const width of widths) {
    await page.setViewportSize({ width, height: 820 })
    const { pageWidth, viewport } = await page.evaluate(() => ({
      pageWidth: document.documentElement.scrollWidth,
      viewport: document.documentElement.clientWidth,
    }))
    expect(pageWidth, `${heading} at ${width}px`).toBeLessThanOrEqual(viewport + 1)
  }
  await page.setViewportSize({ width: 390, height: 820 })
}

async function completeLead(page: Page) {
  await page.getByLabel('Имя клиента').fill('Иван Тестовый')
  await page.getByLabel('Email').fill(leadEmail)
  await page.getByLabel('Тема обращения').fill(leadTitle)
  await page.getByLabel('Текст обращения').fill('Хотим обсудить условия сотрудничества')
  await page.getByRole('checkbox', { name: consent }).check()
}

test('accepts a public lead once after a lost response, then persists processing and CRM tasks', async ({ page, browser }) => {
  const origin = setting('ABH_E2E_ORIGIN')
  await page.setViewportSize({ width: 320, height: 690 })
  await page.goto(`${origin}/app/sources`)
  await page.getByLabel('Ключ доступа').fill(setting('ABH_E2E_INTAKE_KEY'))
  await page.getByRole('button', { name: 'Войти', exact: true }).tap()
  await checkWidth(page, 'Источники')
  await page.getByRole('button', { name: 'Добавить источник' }).tap()
  const sourceEditor = page.getByRole('dialog', { name: 'Добавить источник' })
  await sourceEditor.getByLabel('Название источника').fill(sourceTitle)
  await sourceEditor.getByLabel('Текст согласия').fill(consent)
  await sourceEditor.getByLabel('Сохранять UTM-метки').check()
  await sourceEditor.getByLabel('Принимать заявки').check()
  await sourceEditor.getByRole('button', { name: 'Сохранить' }).tap()
  await expect(sourceEditor).toBeHidden()
  const sourcePath = await page.getByRole('link', { name: 'Открыть форму' }).getAttribute('href')
  if (!sourcePath) throw new Error('Source did not expose the public form path')

  const visitor = await browser.newPage({ hasTouch: true, viewport: { width: 320, height: 700 } })
  try {
    const publicPath = `${origin}${sourcePath}?utm_source=browser-e2e`
    await visitor.goto(publicPath)
    await checkWidth(visitor, sourceTitle)
    await visitor.setViewportSize({ width: 320, height: 690 })
    const publicEndpoint = `${origin}/api/public/leads/${sourcePath.split('/').at(-1)}`
    let firstKey: string | undefined
    await visitor.route(publicEndpoint, async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      firstKey = route.request().headers()['idempotency-key']
      const committed = await route.fetch()
      expect(committed.status()).toBe(201)
      await route.abort('failed')
    })
    await completeLead(visitor)
    await visitor.getByRole('button', { name: 'Отправить заявку' }).tap()
    await expect(visitor.getByRole('alert')).toContainText('Подтверждение не получено')
    expect(firstKey).toBeTruthy()
    const stored = await visitor.evaluate(() => Object.values(sessionStorage))
    expect(stored).toHaveLength(1)
    expect(JSON.parse(stored[0])).toEqual({
      key: firstKey,
      hash: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    expect(stored[0]).not.toContain(leadEmail)

    await visitor.unroute(publicEndpoint)
    await visitor.reload()
    await completeLead(visitor)
    const replayResponse = visitor.waitForResponse((response) => response.url() === publicEndpoint && response.request().method() === 'POST')
    await visitor.getByRole('button', { name: 'Отправить заявку' }).tap()
    const replay = await replayResponse
    expect(replay.status()).toBe(200)
    expect(replay.request().headers()['idempotency-key']).toBe(firstKey)
    await expect(replay.json()).resolves.toEqual({ accepted: true })
    await expect(visitor.getByRole('heading', { name: 'Заявка принята' })).toBeVisible()
    await visitor.getByRole('button', { name: 'EN', exact: true }).tap()
    await expect(visitor.getByRole('heading', { name: 'Request accepted' })).toBeVisible()
  } finally {
    await visitor.close()
  }

  await page.getByRole('link', { name: 'Обработка', exact: true }).tap()
  await checkWidth(page, 'Обработка')
  await page.getByRole('button', { name: 'Обработать очередь' }).tap()
  await expect(page.getByRole('status').filter({ hasText: 'Событий взято в обработку — 1' })).toBeVisible()
  const events = await page.request.get(`${origin}/api/intake/events`)
  expect(eventListSchema.parse(await events.json()).items).toHaveLength(1)

  await page.getByRole('link', { name: 'Заявки', exact: true }).tap()
  await checkWidth(page, 'Заявки')
  await page.getByRole('link', { name: leadTitle, exact: true }).tap()
  await checkWidth(page, leadTitle)
  await page.reload()
  await expect(page.getByText(leadEmail)).toBeVisible()
  await expect(page.getByText('browser-e2e')).toBeVisible()
  await expect(page.getByText('Обработана', { exact: true })).toBeVisible()

  await page.getByRole('link', { name: 'Задачи', exact: true }).tap()
  await checkWidth(page, 'Задачи')
  await expect(page.getByText('Создана по заявке', { exact: true })).toHaveCount(1)
  await page.setViewportSize({ width: 320, height: 690 })
  await page.getByRole('button', { name: 'Добавить задачу' }).tap()
  const taskEditor = page.getByRole('dialog', { name: 'Добавить задачу' })
  await expect(taskEditor).toBeVisible()
  const bounds = await taskEditor.boundingBox()
  if (!bounds) throw new Error('Task editor is not visible')
  expect(bounds.x).toBeGreaterThanOrEqual(0)
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(321)
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(691)
  await taskEditor.getByLabel('Название задачи').fill(manualTask)
  await taskEditor.getByLabel('Приоритет').selectOption('high')
  const assignee = taskEditor.getByLabel('Ответственный')
  await expect(assignee.getByRole('option', { name: 'Второй владелец' })).toHaveCount(1)
  await assignee.selectOption({ label: 'Второй владелец' })
  await taskEditor.getByRole('button', { name: 'Сохранить' }).tap()
  await expect(taskEditor).toBeHidden()
  const taskCard = page.getByRole('listitem').filter({ hasText: manualTask })
  await taskCard.getByRole('button', { name: 'Изменить' }).tap()
  const editTask = page.getByRole('dialog', { name: 'Редактировать задачу' })
  await editTask.getByLabel('Статус').selectOption('completed')
  await editTask.getByRole('button', { name: 'Сохранить' }).tap()
  await page.reload()
  await expect(taskCard.getByText('Завершена', { exact: true })).toBeVisible()

  const tasks = await page.request.get(`${origin}/api/intake/tasks`)
  expect(taskListSchema.parse(await tasks.json()).items.filter(({ origin }) => origin === 'lead')).toHaveLength(1)
  const summary = await page.request.get(`${origin}/api/crm/summary`)
  expect(summarySchema.parse(await summary.json())).toMatchObject({ clients: 1, deals: 1 })
  const metrics = await page.request.get(`${origin}/api/intake/metrics`)
  expect(intakeMetricsSchema.parse(await metrics.json())).toEqual({
    accepted: 1, processed: 1, pending: 0, failed: 0, review: 0, createdDeals: 1, openTasks: 1, completedTasks: 1,
  })
})
