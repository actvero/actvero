import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-react'
import { page } from 'vitest/browser'
import { DirectorySyncDialog } from './directory-dialog'

vi.mock('@/features/auth/session', () => ({
  useOrganization: () => ({
    user: { id: 'admin' },
    organization: { tenant_id: 'team', name: '研发' },
    session: { local_login: true, csrf: 'test' },
  }),
}))

afterEach(async () => {
  await cleanup()
  vi.unstubAllGlobals()
})

it.each(['all', 'selected'])(
  '从固定组织按 %s 模式预览后再应用',
  async (mode) => {
    const writes: { path: string; body: Record<string, unknown> }[] = []
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      if (path.endsWith('/binding'))
        return Response.json({ owner: 'north', mode })
      if (path.endsWith('/candidates'))
        return Response.json({
          departments: { sales: '销售部', ops: '运营部' },
          people: [
            {
              subject: 'a',
              name: '新成员',
              username: 'employee.a',
              departments: ['sales'],
            },
            {
              subject: 'b',
              name: '成员乙',
              username: 'employee.b',
              departments: ['ops'],
            },
          ],
        })
      const body = JSON.parse(String(init.body))
      writes.push({ path: path.split('/').pop()!, body })
      if (path.endsWith('/apply')) return Response.json({ applied: 1 })
      return Response.json({
        ticket: 'ticket-' + body.owner,
        people: 2,
        departments: 1,
        department_names: { sales: '销售部' },
        changes: [
          { kind: 'member_add', key: 'a', name: '新成员', add: ['sales'] },
          { kind: 'review', key: 'b', name: '待核对成员' },
        ],
      })
    })
    const client = new QueryClient()
    await render(
      <QueryClientProvider client={client}>
        <DirectorySyncDialog />
      </QueryClientProvider>
    )
    const add = page.getByRole('button', { name: '从通讯录选人' })
    if (mode === 'all') {
      await page.getByRole('button', { name: '检查通讯录变更' }).click()
      await expect.element(add).not.toBeInTheDocument()
    } else {
      await add.click()
      await expect
        .element(page.getByRole('button', { name: '预览变更' }))
        .toBeDisabled()
      await page.getByRole('combobox', { name: '筛选部门' }).click()
      await page.getByRole('option', { name: '销售部' }).click()
      await expect
        .element(page.getByRole('checkbox', { name: '成员乙 employee.b' }))
        .not.toBeInTheDocument()
      await page.getByLabelText('搜索姓名或账号').fill('employee.a')
      await page.getByRole('checkbox', { name: '新成员 employee.a' }).click()
    }
    const preview = page.getByRole('button', { name: '预览变更' })
    const apply = page.getByRole('button', { name: '应用 1 项变更' })
    if (mode === 'selected') {
      await expect.element(apply).not.toBeInTheDocument()
      await preview.click()
    }
    await expect
      .element(page.getByText('新成员', { exact: true }))
      .toBeVisible()
    await expect.element(page.getByText(/加入部门.*销售部/)).toBeVisible()
    await expect
      .element(page.getByRole('status'))
      .toHaveTextContent('另有 1 项待核对')
    await expect
      .element(page.getByRole('combobox', { name: 'Casdoor 组织' }))
      .not.toBeInTheDocument()
    await apply.click()
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument()
    const selection =
      mode === 'all' ? { owner: 'north' } : { owner: 'north', subjects: ['a'] }
    expect(writes).toEqual([
      { path: 'preview', body: selection },
      { path: 'apply', body: { ...selection, ticket: 'ticket-north' } },
    ])
    client.clear()
  }
)
