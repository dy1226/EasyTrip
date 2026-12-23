import { test, expect } from '@playwright/test'
import { mockBackend } from './fixtures'

test('注册、查看额度、限制设置、退出', async ({ page }) => {
  await mockBackend(page)
  let loggedIn = false
  await page.route('**/api/auth/me', route => route.fulfill({json:{
    enabled:true,signup:true,
    user:loggedIn ? {id:'example',username:'tester',role:'user'}:null,
    usage:loggedIn ? {used:10,held:0,remaining:990,estimatedCny:0.001}:null,
  }}))
  await page.route('**/api/auth/register', route => {
    loggedIn = true
    return route.fulfill({json:{success:true}})
  })
  await page.route('**/api/auth/logout', route => {
    loggedIn = false
    return route.fulfill({json:{success:true}})
  })
  await page.goto('/')
  await page.getByRole('button',{name:'创建账号'}).click()
  await page.getByLabel('用户名').fill('tester')
  await page.getByLabel('密码').fill('example-password')
  await page.getByRole('button',{name:'注册并登录'}).click()
  await expect(page.getByText('tester · 剩余 990 Token')).toBeVisible()
  await expect(page.getByRole('link',{name:'设置'})).toHaveCount(0)
  await page.goto('/settings')
  await expect(page.getByText('仅管理员可访问设置。')).toBeVisible()
  await page.getByRole('button',{name:'退出'}).click()
  await expect(page.getByRole('heading',{name:'登录 EasyTrip'})).toBeVisible()
})
