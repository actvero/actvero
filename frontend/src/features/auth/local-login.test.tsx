import { StrictMode, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-react'
import { page } from 'vitest/browser'
import { LocalLoginPage } from './local-login'

vi.mock('./session', () => ({
  useSession: () => ({ data: { local_login: true, csrf: 'csrf' } }),
}))
vi.mock('./auth-layout', () => ({
  AuthLayout: ({ children }: { children: ReactNode }) => (
    <main>{children}</main>
  ),
}))

const originalUrl = window.location.href
afterEach(async () => {
  await cleanup()
  window.history.replaceState(null, '', originalUrl)
  vi.unstubAllGlobals()
})

async function openLogin(fragment: string, response: Response) {
  window.history.replaceState(null, '', '#' + fragment)
  const start = vi.fn(() => response)
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/enterprise/option'))
      return Response.json({ name: 'Casdoor' })
    expect(url).toBe('/api/v1/auth/enterprise/start')
    expect(init.headers).toMatchObject({ 'X-CSRF-Token': 'csrf' })
    expect(JSON.parse(String(init.body))).toEqual({ ticket: 'test-ticket' })
    return start()
  })
  await render(
    <StrictMode>
      <QueryClientProvider client={new QueryClient()}>
        <LocalLoginPage />
      </QueryClientProvider>
    </StrictMode>
  )
  return start
}

it('企业登录作为默认时自动跳转且只启动一次', async () => {
  const start = await openLogin(
    'request=test-ticket&method=enterprise',
    Response.json({ url: '#enterprise-provider' })
  )
  await vi.waitFor(() =>
    expect(window.location.hash).toBe('#enterprise-provider')
  )
  expect(start).toHaveBeenCalledTimes(1)
})

it('企业登录不可用时可使用同一登录请求切回本地账号', async () => {
  const start = await openLogin(
    'request=test-ticket&method=enterprise',
    Response.json(
      { error: { message: '企业登录服务暂不可用' } },
      { status: 502 }
    )
  )
  await expect.element(page.getByText('企业登录服务暂不可用')).toBeVisible()
  await page.getByRole('button', { name: '使用本地账号登录' }).click()
  await expect.element(page.getByLabelText('用户名或邮箱')).toBeVisible()
  expect(start).toHaveBeenCalledTimes(1)
})

it('本地直达请求直接显示密码表单', async () => {
  const start = await openLogin('request=test-ticket', Response.json({}))
  await expect.element(page.getByLabelText('用户名或邮箱')).toBeVisible()
  expect(start).not.toHaveBeenCalled()
})
