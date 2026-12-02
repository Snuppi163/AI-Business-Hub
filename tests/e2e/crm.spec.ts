import { expect, test, type Page } from '@playwright/test'
import { dealSchema } from '../../packages/shared/src/index'

const widths = [320, 360, 390, 430, 768, 1024, 1440]

function requiredSetting(name: 'ABH_E2E_ORIGIN' | 'ABH_E2E_ACCESS_KEY' | 'ABH_E2E_ORGANIZATION_ID') {
  const value = process.env[name]
  if (!value) throw new Error(`Missing Playwright fixture setting ${name}`)
  return value
}

async function verifyPageFits(page: Page, title: string) {
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible()
  for (const width of widths) {
    await page.setViewportSize({ width, height: 820 })
    const dimensions = await page.evaluate(() => ({
      full: document.documentElement.scrollWidth,
      viewport: document.documentElement.clientWidth,
    }))
    expect(dimensions.full, `${title} at ${width}px`).toBeLessThanOrEqual(dimensions.viewport + 1)
  }
}

test('signs in, works with CRM on mobile, and persists the pipeline across reloads', async ({ page }) => {
  const origin = requiredSetting('ABH_E2E_ORIGIN')
  const accessKey = requiredSetting('ABH_E2E_ACCESS_KEY')
  const company = '<em data-abh-test="escaped">Проверка</em>'

  await page.goto(origin)
  await verifyPageFits(page, 'Клиенты и сделки в одном пространстве')
  await page.setViewportSize({ width: 390, height: 820 })
  await page.getByRole('button', { name: 'EN', exact: true }).tap()
  await expect(page.getByRole('heading', { name: 'Clients and deals in one workspace' })).toBeVisible()
  await page.getByRole('button', { name: 'Dark theme' }).tap()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await page.getByRole('button', { name: 'RU', exact: true }).tap()
  await page.getByRole('link', { name: 'Войти', exact: true }).tap()

  await verifyPageFits(page, 'Вход в рабочее пространство')
  await page.setViewportSize({ width: 320, height: 690 })
  await page.getByLabel('Ключ доступа').fill(accessKey)
  await page.getByRole('button', { name: 'Войти', exact: true }).tap()
  await verifyPageFits(page, 'Обзор CRM')
  await expect(page.getByText('Всего клиентов', { exact: true })).toBeVisible()

  await page.setViewportSize({ width: 320, height: 690 })
  await page.getByRole('link', { name: 'Клиенты', exact: true }).tap()
  await expect(page.getByRole('heading', { name: 'Клиентов пока нет' })).toBeVisible()
  await page.getByRole('button', { name: 'Добавить клиента' }).tap()
  const contactEditor = page.getByRole('dialog', { name: 'Добавить клиента' })
  await expect(contactEditor).toBeVisible()
  const bounds = await contactEditor.boundingBox()
  expect(bounds).not.toBeNull()
  expect(bounds!.x).toBeGreaterThanOrEqual(0)
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(321)
  expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(691)
  await contactEditor.getByLabel(/^Имя клиента/).fill('Мария Соколова')
  await contactEditor.getByLabel('Email').fill('maria@example.com')
  await contactEditor.getByRole('button', { name: 'Сохранить' }).tap()
  await expect(contactEditor).toBeHidden()
  await expect(page.getByText('Мария Соколова', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'Редактировать клиента Мария Соколова' }).tap()
  const editContact = page.getByRole('dialog', { name: 'Редактировать клиента' })
  await editContact.getByLabel('Компания').fill(company)
  await editContact.getByRole('button', { name: 'Сохранить' }).tap()
  await expect(page.getByText(company, { exact: true })).toBeVisible()
  await expect(page.locator('[data-abh-test="escaped"]')).toHaveCount(0)

  const search = page.getByRole('searchbox', { name: 'Поиск клиентов' })
  await search.fill('отсутствующая запись')
  await expect(page.getByRole('heading', { name: 'Ничего не найдено' })).toBeVisible()
  await search.fill('МАРИЯ')
  await expect(page.getByText('Мария Соколова', { exact: true })).toBeVisible()
  await verifyPageFits(page, 'Клиенты')
  await page.reload()
  await expect(page.getByText('maria@example.com', { exact: true })).toBeVisible()

  await page.getByRole('link', { name: 'Сделки', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Сделок пока нет' })).toBeVisible()
  await page.getByRole('button', { name: 'Добавить сделку' }).click()
  const dealEditor = page.getByRole('dialog', { name: 'Добавить сделку' })
  const dealTitle = 'Контракт на поддержку'
  await dealEditor.getByLabel(/^Название сделки/).fill(dealTitle)
  await dealEditor.getByLabel(/^Клиент/).selectOption({ label: 'Мария Соколова (maria@example.com)' })
  await dealEditor.getByLabel(/^Сумма/).fill('1499')
  await dealEditor.getByRole('button', { name: 'Сохранить' }).click()
  await expect(dealEditor).toBeHidden()

  const selectStage = page.getByLabel(`Переместить сделку ${dealTitle}`)
  await expect(selectStage).toHaveValue('new')
  const listed = await page.request.get(`${origin}/api/crm/deals`)
  expect(listed.ok()).toBe(true)
  const { items } = await listed.json()
  const deal = dealSchema.parse(items[0])
  expect(deal.amount).toBe(149_900)

  const concurrent = await page.request.patch(`${origin}/api/crm/deals/${deal.id}`, {
    headers: { Origin: origin, 'X-Workspace-Id': requiredSetting('ABH_E2E_ORGANIZATION_ID') },
    data: { version: deal.version, stage: 'proposal' },
  })
  expect(concurrent.ok()).toBe(true)
  await page.setViewportSize({ width: 390, height: 820 })
  await selectStage.selectOption('won')
  await expect(page.getByRole('alert').filter({ hasText: 'Запись была изменена' })).toBeVisible()
  await expect(selectStage).not.toHaveValue('won')

  await page.reload()
  await expect(selectStage).toHaveValue('proposal')
  await selectStage.selectOption('won')
  await expect(page.getByText('Этап сделки изменён.', { exact: true })).toBeVisible()
  await page.reload()
  await expect(selectStage).toHaveValue('won')
  await verifyPageFits(page, 'Сделки')

  const card = page.getByRole('article').filter({ has: page.getByRole('heading', { name: dealTitle }) })
  await card.dragTo(page.getByRole('region', { name: 'Квалификация' }), { sourcePosition: { x: 12, y: 12 } })
  await expect(page.getByText('Этап сделки изменён.', { exact: true })).toBeVisible()
  await page.reload()
  await expect(selectStage).toHaveValue('qualified')
  await selectStage.selectOption('won')
  await expect(page.getByText('Этап сделки изменён.', { exact: true })).toBeVisible()

  await page.setViewportSize({ width: 390, height: 820 })
  await page.getByRole('link', { name: 'Обзор', exact: true }).tap()
  const wonMetric = page.getByRole('article').filter({ hasText: 'Выигранные сделки' })
  await expect(wonMetric.locator('strong')).toHaveText('1')

  const secondTab = await page.context().newPage()
  await secondTab.goto(`${origin}/app/clients`)
  await expect(secondTab.getByText('Мария Соколова', { exact: true })).toBeVisible()

  await page.locator('summary[aria-label="Тестовый владелец"]').tap()
  await page.getByRole('button', { name: 'Выйти', exact: true }).tap()
  await expect(page.getByRole('heading', { name: 'Вход в рабочее пространство' })).toBeVisible()
  await expect(secondTab.getByRole('heading', { name: 'Вход в рабочее пространство' })).toBeVisible()
  await expect(secondTab.getByText('Мария Соколова', { exact: true })).toHaveCount(0)
  await secondTab.close()

  await page.goto(`${origin}/app/clients`)
  await expect(page.getByRole('heading', { name: 'Вход в рабочее пространство' })).toBeVisible()
  await expect(page.getByText('Мария Соколова', { exact: true })).toHaveCount(0)
  const missing = await page.goto(`${origin}/api/no-such-endpoint`)
  expect(missing?.status()).toBe(404)
  expect(missing?.headers()['content-type']).toContain('application/json')
})
