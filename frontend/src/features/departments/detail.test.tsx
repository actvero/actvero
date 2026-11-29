import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '@/styles/index.css'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-react'
import { page } from 'vitest/browser'
import { DepartmentDetail } from './detail'
import { AddDepartmentMembers } from './roster-dialogs'

vi.mock('@/features/auth/session', () => ({
  useOrganization: () => ({
    organization: { tenant_id: 'org' },
    user: { id: 'admin' },
    csrf: 'csrf',
  }),
}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const department = {
  id: 'a',
  name: '销售部',
  archived: false,
  version: 1,
  parent_id: null,
  sort_order: 0,
}

it('从部门标题添加成员，从行菜单移除成员时保留其他部门', async () => {
  const member = {
    id: 'm',
    name: '林晓',
    role: 'member',
    status: 'active',
    email: null,
  }
  let assigned = false
  const fetcher = vi.fn(async (url: string, request: RequestInit) => {
    if (url.includes('/departments/a/members')) {
      if (request.method === 'POST') {
        expect(JSON.parse(String(request.body))).toEqual({ member_ids: ['m'] })
        assigned = true
        return Response.json({ added: 1 })
      }
      return Response.json({
        items: assigned ? [{ member }] : [],
        total: Number(assigned),
        page: 1,
        page_size: 20,
      })
    }
    if (url.endsWith('/members/m/departments')) {
      if (request.method === 'PUT') {
        expect(JSON.parse(String(request.body))).toEqual({
          department_ids: ['b', 'c'],
          version: 4,
        })
        assigned = false
      }
      return Response.json({
        department_ids: ['a', 'b', 'c'],
        version: 4,
      })
    }
    if (url.includes('/members?'))
      return Response.json({
        items: [member],
        total: 1,
        page: 1,
        page_size: 20,
      })
    throw new Error('Unexpected request: ' + url)
  })
  vi.stubGlobal('fetch', fetcher)
  await render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <DepartmentDetail
        department={department}
        childrenCount={2}
        edit={() => {}}
        archive={() => {}}
      />
    </QueryClientProvider>
  )
  await page.getByRole('button', { name: '添加成员', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('checkbox', { name: '选择 林晓' }).click()
  await dialog.getByRole('button', { name: '添加', exact: true }).click()
  await page.getByRole('button', { name: '林晓的更多操作' }).click()
  await page.getByRole('menuitem', { name: '从部门移除' }).click()
  const confirm = page.getByRole('alertdialog')
  const remove = confirm.getByRole('button', { name: '移除', exact: true })
  await remove.click()
  await expect.element(page.getByText('暂无直属成员')).toBeVisible()
})

it('滚动追加成员，搜索和切换已选名单时保留跨批次的勾选', async () => {
  const members = Array.from({ length: 23 }, (_, index) => ({
    id: String(index),
    name: `成员${index}`,
    role: 'member',
    status: 'active',
    email: null,
  }))
  vi.stubGlobal('fetch', async (url: string, request: RequestInit) => {
    const params =
      request.method === 'POST'
        ? JSON.parse(String(request.body))
        : Object.fromEntries(new URL(url, location.origin).searchParams)
    const matches = members.filter(
      (member) =>
        member.name.includes(params.q) &&
        (!params.member_ids || params.member_ids.includes(member.id))
    )
    const pageNumber = Number(params.page)
    return Response.json({
      items: matches.slice((pageNumber - 1) * 20, pageNumber * 20),
      total: matches.length,
      page: pageNumber,
      page_size: 20,
    })
  })
  await render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <AddDepartmentMembers department={department} close={() => {}} />
    </QueryClientProvider>
  )
  const dialog = page.getByRole('dialog')
  const member = (index: number) =>
    dialog.getByRole('checkbox', { name: `选择 成员${index}`, exact: true })
  await member(0).click()
  expect(member(22).query()).toBeNull()
  expect(dialog.getByRole('button', { name: '下一页' }).query()).toBeNull()
  expect(dialog.getByText(/最多指定/).query()).toBeNull()
  const viewport = dialog
    .getByRole('region', { name: '成员列表' })
    .element()
    .querySelector('[data-slot="scroll-area-viewport"]')!
  viewport.scrollTop = viewport.scrollHeight
  await member(22).click()
  await expect.element(member(0)).toBeChecked()
  const search = dialog.getByRole('textbox', { name: '搜索成员' })
  await search.fill('成员22')
  await expect.element(member(0)).not.toBeInTheDocument()
  await expect.element(member(22)).toBeChecked()
  await dialog.getByRole('tab', { name: '已选成员' }).click()
  await search.fill('')
  await expect.element(member(0)).toBeChecked()
  await expect.element(member(22)).toBeChecked()
  expect(member(1).query()).toBeNull()
})
