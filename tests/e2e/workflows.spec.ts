import { expect, test, type Page } from '@playwright/test'
import { sessionSchema } from '../../packages/shared/src/index'
import { workflowDetail, workflowRunDetail, workflowRunList } from '../../packages/shared/src/workflows'
import { taskListSchema } from '../../packages/shared/src/intake'

const widths = [320, 360, 390, 430, 768, 1024, 1440]
const origin = () => process.env.ABH_E2E_ORIGIN!
const action = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

async function openStudio(page: Page) {
  await page.setViewportSize({ width: 320, height: 530 })
  await page.goto(`${origin()}/app/workflows`)
  await page.getByLabel('Ключ доступа').fill(process.env.ABH_E2E_ACCESS_KEY!)
  await action(page, 'Войти').tap()
  await expect(page.getByRole('heading', { name: 'Автоматизации', exact: true })).toBeVisible()
}

async function widthsFit(page: Page) {
  for (const width of widths) {
    await page.setViewportSize({ width, height: 620 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `overflow at ${width}`).toBeLessThanOrEqual(1)
  }
  await page.setViewportSize({ width: 320, height: 530 })
}

async function create(page: Page, name: string, template = 'blank') {
  await action(page, 'Создать автоматизацию').tap()
  const dialog = page.getByRole('dialog', { name: 'Создать автоматизацию' })
  await dialog.getByLabel('Название автоматизации').fill(name)
  await dialog.getByLabel('Шаблон').selectOption(template)
  await dialog.getByRole('button', { name: 'Создать автоматизацию', exact: true }).tap()
  await expect(page.getByRole('heading', { name: 'Редактор автоматизации', exact: true })).toBeVisible()
  return new URL(page.url()).pathname.split('/').at(-1)!
}

async function connect(page: Page, from: string, to: string) {
  await page.getByRole('group', { name: 'Выбрать блок' }).getByRole('button', { name: from, exact: true }).tap()
  await page.getByLabel('Назначение связи').selectOption({ label: to })
  await action(page, 'Создать связь').tap()
}

test('creates and connects a workflow by touch, then confirms and persists its business effect', async ({ page }) => {
  const name = 'Обработка с телефона'
  const title = 'Проверить расчёт'
  await openStudio(page)
  await widthsFit(page)
  const id = await create(page, name)
  await action(page, 'Опубликовать').tap()
  await expect(page.getByText('Для каждого выхода укажите одну допустимую связь.', { exact: true })).toBeVisible()
  await expect(page.getByText('Опубликовано —', { exact: true })).toBeVisible()

  await action(page, 'Добавить блок').tap()
  const settings = page.getByRole('dialog', { name: 'Параметры блока' })
  await expect(settings).toBeVisible()
  const bounds = (await settings.boundingBox())!
  expect(bounds.x).toBeGreaterThanOrEqual(0)
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(321)
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(531)
  await settings.getByLabel('Название задачи').fill(title)
  await settings.getByLabel('Приоритет').selectOption('high')
  await settings.getByRole('button', { name: 'Сохранить', exact: true }).tap()
  await action(page, 'Копировать блок').tap()
  await action(page, 'Удалить блок').tap()
  await action(page, 'Отменить правку').tap()
  const blockList = page.getByRole('group', { name: 'Выбрать блок' })
  await expect(blockList.getByRole('button', { name: title, exact: true })).toHaveCount(2)
  await action(page, 'Вернуть правку').tap()
  await expect(blockList.getByRole('button', { name: title, exact: true })).toHaveCount(1)

  await page.getByLabel('Тип блока').selectOption('approval')
  await action(page, 'Добавить блок').tap()
  await settings.getByRole('button', { name: 'Сохранить', exact: true }).tap()
  await connect(page, 'Начало', 'Подтверждение')
  await connect(page, 'Подтверждение', title)
  await connect(page, title, 'Завершение')
  await widthsFit(page)
  await action(page, 'Сохранить черновик').tap()
  await expect(page.getByRole('status').filter({ hasText: 'Черновик сохранён' })).toBeVisible()
  await page.reload()
  await expect(blockList.getByRole('button', { name: title, exact: true })).toBeVisible()
  const canvas = page.getByRole('region', { name: 'Граф', exact: true })
  await expect(canvas.locator('.react-flow__node-workflow')).toHaveCount(4)
  await expect(canvas.locator('.react-flow__edge')).toHaveCount(3)
  await action(page, 'На весь экран').tap()
  await action(page, 'Закрыть полный экран').tap()
  await action(page, 'Опубликовать').tap()
  await action(page, 'Активировать версию').tap()
  await expect(page.getByText('Активная версия v1', { exact: true })).toBeVisible()

  const endpoint = `${origin()}/api/workflows/${id}/runs`
  let firstKey: string | undefined
  await page.route(endpoint, async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    firstKey = route.request().headers()['idempotency-key']
    expect((await route.fetch()).status()).toBe(201)
    await route.abort('failed')
  })
  await action(page, 'Реальный запуск').tap()
  await action(page, 'Запустить сценарий').tap()
  await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible()
  expect(firstKey).toBeTruthy()
  await page.unroute(endpoint)
  await page.reload()
  await action(page, 'Реальный запуск').tap()
  const response = page.waitForResponse((res) => res.url() === endpoint && res.request().method() === 'POST')
  await action(page, 'Запустить сценарий').tap()
  const replay = await response
  expect(replay.status()).toBe(200)
  expect(replay.request().headers()['idempotency-key']).toBe(firstKey)
  await expect(page.getByRole('heading', { name: 'Запуск автоматизации', exact: true })).toBeVisible()

  await action(page, 'Выполнить готовый шаг').tap()
  await expect(page.getByRole('heading', { name: 'Начало', exact: true })).toBeVisible()
  await action(page, 'Выполнить готовый шаг').tap()
  await expect(action(page, 'Подтвердить действие')).toBeVisible()
  await action(page, 'Подтвердить действие').tap()
  await expect(action(page, 'Подтвердить действие')).toHaveCount(0)
  for (let index = 0; index < 3; index++) await action(page, 'Выполнить готовый шаг').tap()
  await expect(action(page, 'Выполнить готовый шаг')).toHaveCount(0)
  await page.reload()
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible()
  const runId = new URL(page.url()).pathname.split('/').at(-1)!
  const run = workflowRunDetail.parse(await (await page.request.get(`${origin()}/api/workflows/runs/${runId}`)).json())
  expect(run.run).toMatchObject({ workflowName: name, status: 'completed' })
  expect(run.steps.map(({ type }) => type)).toEqual(['start', 'approval', 'task', 'end'])
  const tasks = taskListSchema.parse(await (await page.request.get(`${origin()}/api/intake/tasks`)).json())
  expect(tasks.items.filter((item) => item.title === title)).toMatchObject([{ priority: 'high' }])
  const history = workflowRunList.parse(await (await page.request.get(`${origin()}/api/workflows/runs?workflowId=${id}`)).json())
  expect(history.items.map((item) => item.id)).toEqual([runId])
  await widthsFit(page)
  await action(page, 'Тёмная тема').tap()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await action(page, 'EN').tap()
  await expect(page.getByRole('heading', { name: 'Automation run', exact: true })).toBeVisible()
  await widthsFit(page)
  await action(page, 'Light theme').tap()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
})

test('keeps a dirty draft on declined navigation and loads the actual server revision after conflict', async ({ page }) => {
  await openStudio(page)
  const id = await create(page, 'Конкурентный черновик', 'task')
  await action(page, 'Проверить граф').tap()
  await expect(page.getByText('Граф прошёл проверку', { exact: true })).toBeVisible()
  const field = page.getByLabel('Название автоматизации', { exact: true })
  await field.fill('Локальная правка')
  await page.getByRole('group', { name: 'Выбрать блок' }).getByRole('button', { name: 'Ручное создание задачи' }).tap()
  await action(page, 'Удалить блок').tap()
  await expect(page.getByText('Граф прошёл проверку', { exact: true })).toHaveCount(0)
  await action(page, 'Отменить правку').tap()
  page.once('dialog', (dialog) => dialog.dismiss())
  await page.getByRole('link', { name: 'Автоматизации', exact: true }).last().tap()
  await expect(field).toHaveValue('Локальная правка')

  const endpoint = `${origin()}/api/workflows/${id}`
  const data = workflowDetail.parse(await (await page.request.get(endpoint)).json())
  const session = sessionSchema.parse(await (await page.request.get(`${origin()}/api/auth/session`)).json())
  expect((await page.request.patch(`${endpoint}/draft`, {
    headers: { Origin: origin(), 'X-Workspace-Id': session.organization.id, 'X-Workspace-User': session.user.id },
    data: { revision: data.automation.revision, name: 'Правка другого окна', graph: data.draft },
  })).status()).toBe(200)
  await action(page, 'Сохранить черновик').tap()
  await expect(page.getByRole('alert')).toContainText('Запись была изменена')
  page.once('dialog', (dialog) => dialog.accept())
  await action(page, 'Загрузить серверную версию').tap()
  await expect(field).toHaveValue('Правка другого окна')
  await expect(page.getByText('Есть несохранённые изменения', { exact: true })).toHaveCount(0)
})
