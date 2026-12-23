import { expect, test } from '@playwright/test'
import { mockBackend, plan } from './fixtures'

test.describe('规划主流程', () => {
  test('填写行程 → 提交流 → 结果时间轴完整展示', async ({ page }) => {
    const { submitted } = await mockBackend(page)
    await page.goto('/')

    await expect(page.getByRole('heading', { level: 1 })).toContainText('排成一张可以走过的地图')

    // 多城市停留编辑器：默认杭州 3 天，再加一段苏州 2 天。
    await page.getByRole('button', { name: '+ 添加城市' }).click()
    const stays = page.locator('.stay')
    await expect(stays).toHaveCount(2)
    await stays.nth(1).locator('input.city').fill('苏州')
    await expect(page.locator('.form-head')).toContainText('共 5 天')

    await page.getByLabel('总预算上限').fill('2000')
    await page.getByLabel('每日游玩及交通').fill('8')
    // 偏好与补充要求。
    await page.getByRole('button', { name: '美食' }).click()
    await page.locator('textarea').fill('想多吃本地小吃')

    await page.getByRole('button', { name: '生成旅行计划 →' }).click()

    // 实时活动流：先收到快照，再收到完成事件。
    const live = page.locator('.live')
    await expect(live).toContainText('规划完成')
    await expect(live).toContainText('搜集景点')
    await expect(live).toContainText('1.5s')

    // 结果区：行程时间轴、景点、餐食、预算、对话坞。
    const result = page.locator('.result')
    await expect(result).toBeVisible()
    await expect(result).toContainText('D1')
    await expect(result).toContainText('断桥残雪')
    await expect(result).toContainText('片儿川')
    await expect(result).toContainText('湖畔民宿')
    await expect(result).toContainText('¥1210')
    await expect(result).toContainText('转场')
    await expect(page.locator('.dock')).toBeVisible()

    // 提交的请求体字段与编辑器状态一致。
    expect(submitted).toHaveLength(1)
    const payload = submitted[0] as Record<string, any>
    expect(payload.cities).toEqual([
      { city: '杭州', days: 3 },
      { city: '苏州', days: 2 },
    ])
    expect(payload.travel_days).toBe(5)
    expect(payload.budget_limit).toBe(2000)
    expect(payload.daily_minutes).toBe(480)
    await expect(result).toContainText('高德已核实')
    await expect(result).toContainText('待确认 · 存在同名景点')
    await expect(result).toContainText('步行时间待确认')
    expect(payload.preferences).toEqual(['美食'])
    expect(payload.free_text_input).toBe('想多吃本地小吃')
    expect(payload.user_id).toBeTruthy()
  })

  test('任务失败时展示可读错误并可重新填写', async ({ page }) => {
    await mockBackend(page, { outcome: 'failed' })
    await page.goto('/')
    await page.getByRole('button', { name: '生成旅行计划 →' }).click()

    await expect(page.locator('.fail')).toContainText('这次没有生成成功')
    await expect(page.locator('.fail')).toContainText('模型未能提交合法的行程计划')
    await expect(page.locator('.result')).toHaveCount(0)

    await page.getByRole('button', { name: '重新填写' }).click()
    await expect(page.locator('.live')).toHaveCount(0)
    await expect(page.getByRole('button', { name: '生成旅行计划 →' })).toBeEnabled()
  })

  test('历史计划一键回放', async ({ page }) => {
    await mockBackend(page, {
      history: [
        {
          plan_id: 'plan-e2e',
          task_id: 'task-e2e',
          city: '杭州',
          cities: ['杭州', '苏州'],
          start_date: '2026-03-01',
          end_date: '2026-03-02',
          travel_days: 2,
          updated_at: '2026-03-03T08:00:00Z',
          overall_suggestions: '',
        },
      ],
    })
    await page.goto('/')

    const item = page.locator('.history li').first()
    await expect(item).toContainText('杭州 · 苏州')
    await item.click()

    await expect(page.locator('.result')).toContainText('断桥残雪')
    await expect(page.locator('.result')).toContainText('拙政园')
  })

  test('行程管家：围绕当前行程对话', async ({ page }) => {
    await mockBackend(page, { history: [] })
    await page.goto('/')
    await page.getByRole('button', { name: '生成旅行计划 →' }).click()

    const dock = page.locator('.dock')
    await expect(dock).toBeVisible()
    await dock.getByPlaceholder('向行程管家提问…').fill('第三天晚上吃什么？')
    await dock.getByRole('button', { name: '发送' }).click()

    await expect(dock.locator('.msg.user')).toContainText('第三天晚上吃什么？')
    await expect(dock.locator('.msg.assistant')).toContainText('河坊街')
  })
})

test.describe('偏好记忆', () => {
  test('展示记忆条目、删除单条并清空', async ({ page }) => {
    const memory = [
      { memoryId: 'm1', content: '喜欢自然风光', source: 'trip', weight: 6, createTime: 1, lastAccessTime: 1 },
      { memoryId: 'm2', content: '偏好经济型酒店', source: 'trip', weight: 3, createTime: 1, lastAccessTime: 1 },
    ]
    await page.route("**/api/auth/me", route => route.fulfill({ json: { enabled: false } }))
    await page.route(/\/api\/memory(\/.*)?(\?.*)?$/, async (route) => {
      if (route.request().method() === 'DELETE') {
        const url = route.request().url()
        if (/\/api\/memory\/m1/.test(url)) memory.splice(0, 1)
        if (url.endsWith('/api/memory') || /\/api\/memory\?/.test(url)) memory.length = 0
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: [] }) })
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: [...memory] }) })
    })
    await page.route(/\/api\/trip\/history(\/.*)?$/, (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: [] }) }),
    )

    await page.goto('/')
    const center = page.locator('.memory')
    await expect(center.locator('.mem-list li')).toHaveCount(2)
    await expect(center).toContainText('喜欢自然风光')

    await center.locator('.mem-list li').first().getByRole('button', { name: '删除' }).click()
    await expect(center.locator('.mem-list li')).toHaveCount(1)

    await center.getByRole('button', { name: '清空' }).click()
    await expect(center.locator('.mem-list')).toHaveCount(0)
    await expect(center).toContainText('暂无记忆')
  })
})

test.describe('设置', () => {
  test('读取运行时配置并保存', async ({ page }) => {
    await mockBackend(page)
    await page.goto('/settings')

    const modelInput = page.locator('input.mono').nth(5)
    await expect(modelInput).toHaveValue('gpt-test')
    await modelInput.fill('gpt-next')
    await page.locator('input.mono').nth(1).fill('js-key-e2e')

    await page.getByRole('button', { name: '保存' }).click()
    await expect(page.locator('.status')).toContainText('已保存')

    const saved = await page.evaluate(() => ({
      api: localStorage.getItem('easytrip.runtime.api_base_url'),
      mapKey: localStorage.getItem('easytrip.runtime.amap_web_js_key'),
    }))
    expect(saved.api).toBeTruthy()
    expect(saved.mapKey).toBe('js-key-e2e')
  })
})

test.describe('响应式布局', () => {
  test.use({ viewport: { width: 600, height: 900 } })

  test('窄屏下表单与侧栏堆叠', async ({ page }) => {
    await mockBackend(page)
    await page.goto('/')
    const grid = page.locator('.grid')
    const columns = await grid.evaluate((el) => getComputedStyle(el).gridTemplateColumns)
    expect(columns.split(' ')).toHaveLength(1)
    await expect(page.locator('.memory')).toBeVisible()
  })
})

test('计划夹具自洽：每天都有城市与 D 序号', async () => {
  expect(plan.days.map((day) => day.day_index)).toEqual([0, 1])
  expect(plan.days.every((day) => day.city)).toBe(true)
})

test('部分交付仅重试失败日，成功后恢复行程对话', async ({ page }) => {
  await mockBackend(page, { outcome: 'partial' })
  const calls: unknown[] = []
  await page.route('**/api/trip/retry-day/plan-e2e', route => {
    calls.push(route.request().postDataJSON())
    return route.fulfill({ json: { success: true, data: plan } })
  })
  await page.goto('/')
  await page.getByRole('button', { name: '生成旅行计划 →' }).click()
  await expect(page.locator('.result')).toContainText('断桥残雪')
  await expect(page.locator('.result')).toContainText('时间冲突')
  await expect(page.locator('.result')).not.toContainText('拙政园')
  await expect(page.locator('.dock')).toHaveCount(0)
  await page.getByRole('button', { name: '重新规划第 2 天' }).click()
  await expect(page.locator('.result')).toContainText('拙政园')
  await expect(page.locator('.result')).toContainText('断桥残雪')
  await expect(page.locator('.dock')).toBeVisible()
  expect(calls).toEqual([expect.objectContaining({ day_index: 1, version: 1 })])
})
