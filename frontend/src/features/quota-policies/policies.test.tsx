import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '@/styles/index.css'
import { waitForAnimations } from '@/test-utils/animations'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { page } from 'vitest/browser'
import { QuotaPoliciesPage } from './page'
import { PolicyEditor } from './policy-editor'
import { policyInput, policySchema, values, type Policy } from './policy-form'

vi.mock('@/features/auth/session', () => ({
  useOrganization: () => ({
    organization: { tenant_id: 'org' },
    user: { id: 'admin' },
    csrf: 'csrf-test',
  }),
}))
vi.mock('@/components/layout/page-shell', () => ({
  PageShell: ({
    title,
    description,
    action,
    children,
  }: {
    title: string
    description: string
    action: ReactNode
    children: ReactNode
  }) => (
    <main className='flex min-w-0 flex-col gap-6 p-6'>
      <div className='flex flex-wrap items-center justify-between gap-4'>
        <h1>{title}</h1>
        {action}
      </div>
      <p>{description}</p>
      {children}
    </main>
  ),
}))
const base: Policy = {
  id: 'default',
  name: '标准额度',
  is_default: true,
  mode: 'limited',
  scope: { audience: 'organization', member_ids: [], department_grants: [] },
  rules: [{ kind: 'fixed_hours', name: '', hours: 5, points: '1000' }],
  archived: false,
  version: 1,
  created_at: '2026-09-25T00:00:00Z',
  updated_at: '2026-09-25T00:00:00Z',
}
const unlimited: Policy = {
  ...base,
  id: 'unlimited',
  name: '团队不限额',
  scope: { audience: 'manual', member_ids: [], department_grants: [] },
  is_default: false,
  mode: 'unlimited',
  rules: [],
}
const clients: QueryClient[] = []
async function show(component: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  clients.push(client)
  const view = await render(
    <QueryClientProvider client={client}>{component}</QueryClientProvider>
  )
  await waitForAnimations()
  return view
}
beforeEach(async () => {
  await page.viewport(1280, 900)
})
afterEach(async () => {
  clients.forEach((client) => client.clear())
  clients.length = 0
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await page.viewport(1280, 800)
})

it('keeps decimal and zero limits explicit and discards hidden limits in unlimited mode', () => {
  const draft = values(base)
  draft.rules[0].points = '0.000000000001'
  expect(policyInput(draft).rules?.[0].points).toBe('0.000000000001')
  draft.rules[0].points = '0'
  expect(policySchema.safeParse(draft).success).toBe(true)
  expect(policyInput(draft).mode).toBe('limited')
  draft.rules.push({ ...draft.rules[0] })
  expect(policySchema.safeParse(draft).success).toBe(false)
  const fresh = values()
  fresh.name = '不限额'
  fresh.mode = 'unlimited'
  expect(policySchema.safeParse(fresh).success).toBe(true)
  expect(policyInput(fresh)).toEqual({
    name: '不限额',
    scope: { audience: 'manual', member_ids: [], department_grants: [] },
    mode: 'unlimited',
    is_default: false,
    rules: [],
  })
})

it('creates a reusable unlimited policy without member selection or priority fields', async () => {
  const sent: unknown[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)))
      return Response.json(unlimited)
    })
  )
  const saved = vi.fn()
  await show(<PolicyEditor isDefault={false} close={vi.fn()} saved={saved} />)
  await page
    .getByRole('textbox', { name: '策略名称', exact: true })
    .fill('团队不限额')
  await page.getByRole('combobox', { name: '额度方式' }).click()
  await page.getByRole('option', { name: '不限额度', exact: true }).click()
  await expect
    .element(page.getByRole('textbox', { name: '积分上限' }))
    .not.toBeInTheDocument()
  await expect
    .element(page.getByText('优先级', { exact: true }))
    .not.toBeInTheDocument()
  await expect
    .element(page.getByText('适用成员', { exact: true }))
    .not.toBeInTheDocument()
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await expect.poll(() => saved.mock.calls.length).toBe(1)
  expect(sent).toEqual([
    {
      name: '团队不限额',
      is_default: false,
      mode: 'unlimited',
      rules: [],
      scope: { audience: 'manual', member_ids: [], department_grants: [] },
    },
  ])
})

it('两个周期可以使用不同名称，并在同一次保存中共用一个策略范围', async () => {
  const sent: unknown[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)))
      return Response.json(base)
    })
  )
  await show(
    <PolicyEditor policy={base} isDefault close={vi.fn()} saved={vi.fn()} />
  )
  await page.getByRole('textbox', { name: '额度名称' }).fill('短时体验')
  await page.getByRole('button', { name: '7 天额度' }).click()
  await page.getByRole('textbox', { name: '额度名称' }).nth(1).fill('每周研发')
  await page.getByRole('textbox', { name: '积分上限' }).nth(1).fill('1200')
  await expect
    .element(page.getByRole('combobox', { name: '适用范围' }))
    .toBeVisible()
  await page.getByRole('combobox', { name: '适用范围' }).click()
  await page.getByRole('option', { name: '仅管理员' }).click()
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await expect.poll(() => sent.length).toBe(1)
  expect(sent[0]).toMatchObject({
    scope: {
      audience: 'administrators',
      member_ids: [],
      department_grants: [],
    },
    rules: [
      { name: '短时体验', hours: 5, points: '1000' },
      { name: '每周研发', hours: 168, points: '1200' },
    ],
  })
})

it('shows inherited and assigned policies and saves a versioned member assignment', async () => {
  let assigned = false
  const sent: unknown[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/assignment')) {
        sent.push(JSON.parse(String(init?.body)))
        assigned = true
        return Response.json({})
      }
      if (url.includes('/quota/matches')) {
        if (url.includes('assigned_only=true') && !assigned)
          return Response.json({ items: [], total: 0, enforcement: 'active' })
        return Response.json({
          items: [
            {
              member_id: 'member-one',
              name: '测试成员',
              email: 'member@example.com',
              role: 'administrator',
              status: 'active',
              avatar_url: null,
              assigned: assigned ? unlimited : null,
              source: assigned ? 'assigned' : 'default',
              assignment_version: assigned ? 4 : 3,
              selected: assigned ? unlimited : base,
              rules: assigned ? [] : base.rules,
            },
            {
              member_id: 'member-two',
              name: '跨部门成员',
              role: 'member',
              status: 'active',
              source: 'scope',
              selected: null,
              assigned: null,
              matched_policies: [
                { ...base, id: 'team', name: '研发额度', is_default: false },
                unlimited,
              ],
              assignment_version: 0,
              rules: [],
            },
          ],
          total: 2,
          enforcement: 'active',
        })
      }
      if (url.includes('/quota/policies'))
        return Response.json({
          items: [
            { ...base, active_member_count: assigned ? 0 : 1 },
            { ...unlimited, active_member_count: assigned ? 1 : 0 },
          ],
          total: 2,
          has_default: true,
        })
      if (url.endsWith('/llm/point-conversion'))
        return Response.json({ conversion: null })
      if (url.endsWith('/quota') && url.includes('/members/'))
        return Response.json({
          status: 'unlimited',
          policy: { name: unlimited.name },
          windows: [],
        })
      throw new Error('Unexpected request ' + url)
    })
  )
  await show(<QuotaPoliciesPage />)
  await expect
    .element(page.getByRole('row').filter({ hasText: '标准额度' }))
    .toHaveTextContent(/5 小时 1000 积分.*1 人/)
  await expect
    .element(page.getByRole('columnheader', { name: '重置规则' }))
    .not.toBeInTheDocument()
  await page.getByRole('button', { name: '更多额度操作' }).click()
  await page.getByRole('menuitem', { name: '积分换算' }).click()
  await expect
    .element(page.getByRole('dialog', { name: '模型积分换算' }))
    .toBeVisible()
  await page
    .getByRole('dialog', { name: '模型积分换算' })
    .getByRole('button', { name: 'Close', exact: true })
    .click()
  await page.getByRole('tab', { name: '成员分配' }).click()
  const overlap = page.getByRole('row').filter({ hasText: '跨部门成员' })
  await expect.element(overlap).toHaveTextContent('研发额度、团队不限额')
  await expect.element(overlap).toHaveTextContent('当前按「团队不限额」计算')
  await expect
    .element(page.getByText('继承组织默认', { exact: true }))
    .toBeVisible()
  await page.getByRole('combobox', { name: '成员范围' }).click()
  await page.getByRole('option', { name: '仅看单独分配', exact: true }).click()
  await expect.element(page.getByText('没有匹配的单独分配成员')).toBeVisible()
  await page.getByRole('combobox', { name: '成员范围' }).click()
  await page.getByRole('option', { name: '全部成员', exact: true }).click()
  await page
    .getByRole('row')
    .filter({ hasText: '测试成员' })
    .getByRole('button', { name: '分配策略', exact: true })
    .click()
  await page.getByRole('radio', { name: /团队不限额/ }).click()
  await page.getByRole('button', { name: '保存分配', exact: true }).click()
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument()
  expect(sent).toEqual([{ policy_id: 'unlimited', version: 3 }])
  await expect
    .element(
      page
        .getByRole('row')
        .filter({ hasText: '测试成员' })
        .getByText('团队不限额', { exact: true })
    )
    .toBeVisible()
  await expect
    .element(page.getByText('其他命中', { exact: true }))
    .not.toBeInTheDocument()
})

it('keeps the member assignment dialog open when a concurrent change is rejected', async () => {
  const { AssignmentButton } = await import('./assignment-dialog')
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === 'PUT'
        ? Response.json(
            { error: { message: '成员额度策略已被修改，请刷新后重试' } },
            { status: 409 }
          )
        : Response.json({
            items: [base, unlimited],
            total: 2,
            has_default: true,
          })
    )
  )
  await show(
    <AssignmentButton
      member={{
        member_id: 'm',
        name: '成员',
        email: null,
        role: 'member',
        status: 'active',
        avatar_url: null,
        assigned: null,
        source: 'default',
        selected: base,
        matched_policies: [base],
        assignment_version: 2,
        rules: base.rules,
      }}
    />
  )
  await page.getByRole('button', { name: '分配策略', exact: true }).click()
  await page.getByRole('radio', { name: /团队不限额/ }).click()
  await page.getByRole('button', { name: '保存分配', exact: true }).click()
  await expect
    .element(
      page.getByText('成员额度策略已被修改，请刷新后重试', { exact: true })
    )
    .toBeVisible()
  await expect.element(page.getByRole('dialog')).toBeVisible()
})

it('lets a paused member return to inheritance without granting another policy', async () => {
  const { AssignmentButton } = await import('./assignment-dialog')
  const sent: unknown[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        sent.push(JSON.parse(String(init.body)))
        return Response.json({})
      }
      return Response.json({
        items: [base, unlimited],
        total: 2,
        has_default: true,
      })
    })
  )
  await show(
    <AssignmentButton
      member={{
        member_id: 'paused',
        name: '暂停成员',
        email: null,
        role: 'member',
        status: 'paused',
        avatar_url: null,
        assigned: unlimited,
        source: 'assigned',
        selected: unlimited,
        matched_policies: [unlimited],
        assignment_version: 5,
        rules: [],
      }}
    />
  )
  await page.getByRole('button', { name: '分配策略', exact: true }).click()
  await expect
    .element(page.getByRole('radio', { name: /团队不限额/ }))
    .toBeDisabled()
  await expect
    .element(page.getByRole('button', { name: '保存分配' }))
    .toBeDisabled()
  await page.getByRole('radio', { name: '按范围自动匹配' }).click()
  await page.getByRole('button', { name: '保存分配' }).click()
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument()
  expect(sent).toEqual([{ policy_id: null, version: 5 }])
})
