import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-react'
import { page } from 'vitest/browser'
import { EnterpriseLoginPage } from './enterprise-login-page'

vi.mock('@/features/auth/session', () => ({
  useSession: () => ({ data: { csrf: 'test' } }),
}))
vi.mock('@/components/layout/page-shell', () => ({
  PageShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}))
afterEach(async () => {
  await cleanup()
  vi.unstubAllGlobals()
})

it('测试连接与保存分开，组织映射及按钮名称随配置提交，密钥不回显', async () => {
  const org = '1bbff749-4747-4d95-b21b-603750980536'
  const initial = {
    config: null,
    redirect_uri:
      'https://console.example.test/api/v1/auth/enterprise/callback',
    tenants: [{ id: org, name: '测试组织' }],
  }
  const requests: { path: string; body: Record<string, unknown> }[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (!init.body) return Response.json(initial)
    const body = JSON.parse(String(init.body))
    requests.push({ path: String(url), body })
    return Response.json(
      url.endsWith('/test')
        ? { message: '已验证签名公钥' }
        : {
            ...initial,
            config: {
              name: body.name,
              mappings: body.mappings,
              default_login: body.default_login,
              preset: 'casdoor',
              organization_claim: 'owner',
            },
            directory_enabled: body.directory_enabled,
            directory_schedule: body.directory_schedule,
            directory_client_id: body.directory_client_id,
          }
    )
  })
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  await render(
    <QueryClientProvider client={client}>
      <EnterpriseLoginPage />
    </QueryClientProvider>
  )
  await page
    .getByLabelText('签发地址（Issuer）')
    .fill('https://identity.example.test')
  await page.getByLabelText('客户端 ID', { exact: true }).fill('console')
  await page.getByLabelText('客户端密钥', { exact: true }).fill('test-only')
  await page.getByLabelText('外部组织标识').fill('engineering')
  await page.getByRole('switch', { name: '接入通讯录' }).click()
  const automatic = page.getByRole('switch', { name: '定时同步' })
  await expect.element(automatic).not.toBeChecked()
  await expect.element(page.getByLabelText('同步频率')).not.toBeInTheDocument()
  await page.getByLabelText('通讯录客户端 ID').fill('directory')
  await page.getByLabelText('通讯录客户端密钥').fill('directory-test-only')
  await page.getByRole('button', { name: '测试连接' }).click()
  await vi.waitFor(() => expect(requests).toHaveLength(1))
  expect(requests[0].path).toMatch(/\/test$/)
  expect(requests[0].body).not.toHaveProperty('client_secret')
  expect(requests[0].body).not.toHaveProperty('directory_client_secret')
  await page.getByRole('switch', { name: '启用企业登录' }).click()
  const method = page.getByRole('combobox', { name: '默认登录方式' })
  await expect.element(method).toHaveTextContent('本地账号')
  await method.click()
  await page.getByRole('option', { name: 'Casdoor' }).click()
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await vi.waitFor(() => expect(requests).toHaveLength(2))
  expect(requests[1].body).toMatchObject({
    name: 'Casdoor',
    enabled: true,
    default_login: 'enterprise',
    mappings: { engineering: org },
    enrollment_modes: { engineering: 'selected' },
    client_secret: 'test-only',
    directory_enabled: true,
    directory_schedule: { enabled: false },
    directory_client_id: 'directory',
    directory_client_secret: 'directory-test-only',
  })
  await expect
    .element(page.getByLabelText('客户端密钥', { exact: true }))
    .toHaveValue('')
  await expect.element(page.getByLabelText('通讯录客户端密钥')).toHaveValue('')
  await automatic.click()
  await page.getByLabelText('同步间隔（分钟）').fill('45')
  const save = page.getByRole('button', { name: '保存', exact: true })
  await save.click()
  await vi.waitFor(() => expect(requests).toHaveLength(3))
  expect(requests[2].body.directory_schedule).toMatchObject({
    enabled: true,
    frequency: 'interval',
    interval_minutes: 45,
  })
  await page.getByRole('combobox', { name: '同步频率' }).click()
  await page.getByRole('option', { name: '每天定时' }).click()
  await page.getByLabelText('执行时间（北京时间）').fill('22:45')
  await save.click()
  await vi.waitFor(() => expect(requests).toHaveLength(4))
  expect(requests[3].body.directory_schedule).toMatchObject({
    enabled: true,
    frequency: 'daily',
    daily_at: '22:45',
  })
  await automatic.click()
  await save.click()
  await vi.waitFor(() => expect(requests).toHaveLength(5))
  expect(requests[4].body).toMatchObject({
    directory_enabled: true,
    directory_schedule: { enabled: false, daily_at: '22:45' },
  })
  client.clear()
})
