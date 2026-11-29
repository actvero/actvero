import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
import { OrganizationApplications } from './page'

vi.mock('@/features/auth/session', () => ({
  useOrganization: () => ({
    organization: { tenant_id: 'tenant' },
    user: { id: 'member' },
    csrf: 'csrf',
  }),
}))
vi.mock('@/components/layout/page-shell', () => ({
  PageShell: ({
    title,
    action,
    children,
  }: {
    title: string
    action: ReactNode
    children: ReactNode
  }) => (
    <main>
      <h1>{title}</h1>
      {action}
      {children}
    </main>
  ),
}))
afterEach(() => vi.unstubAllGlobals())

it('登记应用时绑定工作台和 MCP，密钥仅在接入信息中显示', async () => {
  const item = {
    name: '协作后端',
    origin: 'https://business.example.com',
    id: 'app',
    enabled: true,
    version: 1,
    workbenches: ['board'],
    mcp_services: ['service'],
  }
  let saved = false
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe('/api/v1/applications')
      if (init.method === 'POST') {
        expect(JSON.parse(String(init.body))).toEqual({
          name: item.name,
          origin: item.origin,
          enabled: true,
          workbenches: ['board'],
          mcp_services: ['service'],
        })
        saved = true
        return Response.json({
          application: item,
          secret: 'one-time-test-value',
        })
      }
      return Response.json({
        items: saved ? [item] : [],
        workbenches: [
          { id: 'board', name: '协作工作台', application_id: null },
        ],
        mcp_services: [
          { id: 'service', name: '协作工具', application_id: null },
        ],
      })
    })
  )
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const page = await render(
    <QueryClientProvider client={client}>
      <OrganizationApplications />
    </QueryClientProvider>
  )
  await expect.element(page.getByText('暂无应用')).toBeVisible()
  await userEvent.click(page.getByRole('button', { name: '登记应用' }))
  await userEvent.fill(
    page.getByRole('textbox', { name: '应用名称' }),
    item.name
  )
  await userEvent.fill(
    page.getByRole('textbox', { name: '后端源地址' }),
    item.origin
  )
  await userEvent.click(page.getByRole('checkbox', { name: '协作工作台' }))
  await userEvent.click(page.getByRole('checkbox', { name: '协作工具' }))
  await userEvent.click(page.getByRole('button', { name: '保存', exact: true }))
  await expect
    .element(page.getByRole('textbox', { name: '服务端密钥' }))
    .toHaveValue('one-time-test-value')
  await userEvent.click(page.getByRole('button', { name: '完成', exact: true }))
  await expect
    .element(page.getByRole('cell', { name: item.name }))
    .toBeVisible()
  await expect
    .element(page.getByRole('textbox', { name: '服务端密钥' }))
    .not.toBeInTheDocument()
})
