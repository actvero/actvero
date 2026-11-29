import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  RouterProvider,
  useSearch,
} from '@tanstack/react-router'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-react'
import { page } from 'vitest/browser'
import {
  AccessGate,
  HomeRedirect,
  SessionBoundary,
  SystemAccessGate,
} from './gate'
import { LoginPage } from './login'
import { loginReturnTo } from './return-to'
import { loginUrl } from './session'
import { SetupPage } from './setup'

const clients: QueryClient[] = []
const session = {
  authenticated: true,
  setup_complete: true,
  setup_account_created: true,
  user: { id: 'admin' },
  organization: {
    tenant_id: 'org',
    role: 'administrator',
    status: 'active',
    needs_login: false,
  },
}
function LoginCapture() {
  const search = useSearch({ strict: false })
  return <h1>{String(search.next)}</h1>
}
async function show(initial: string, capture = false, cached = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  clients.push(client)
  if (cached) client.setQueryData(['session'], session)
  const root = createRootRoute({
    component: () => (
      <SessionBoundary>
        <Outlet />
      </SessionBoundary>
    ),
  })
  const guarded = createRoute({
    getParentRoute: () => root,
    id: '_authenticated',
    component: () => (
      <AccessGate>
        <Outlet />
      </AccessGate>
    ),
  })
  const channels = createRoute({
    getParentRoute: () => guarded,
    path: '/model-channels',
    validateSearch: (value) => value,
    component: () => (
      <>
        <h1>渠道管理</h1>
        <Link to='/my-models' search={{ q: '', operation: '', page: 1 }}>
          我的模型
        </Link>
      </>
    ),
  })
  const models = createRoute({
    getParentRoute: () => guarded,
    path: '/my-models',
    component: () => <h1>可用模型</h1>,
  })
  const users = createRoute({
    getParentRoute: () => guarded,
    path: '/users',
    component: () => <h1>成员管理</h1>,
  })
  const overview = createRoute({
    getParentRoute: () => guarded,
    path: '/overview',
    component: () => <h1>概览</h1>,
  })
  const systemSettings = createRoute({
    getParentRoute: () => guarded,
    path: '/system/general',
    component: () => (
      <SystemAccessGate>
        <h1>品牌形象</h1>
      </SystemAccessGate>
    ),
  })
  const home = createRoute({
    getParentRoute: () => root,
    path: '/console',
    component: HomeRedirect,
  })
  const login = createRoute({
    getParentRoute: () => root,
    path: '/login',
    validateSearch: (value) => ({
      error: typeof value.error === 'string' ? value.error : undefined,
      next: loginReturnTo(value.next),
    }),
    component: capture ? LoginCapture : LoginPage,
  })
  const setup = createRoute({
    getParentRoute: () => root,
    path: '/setup',
    component: SetupPage,
  })
  const platform = createRoute({
    getParentRoute: () => root,
    path: '/platform/organizations',
    component: () => <h1>平台组织管理</h1>,
  })
  const router = createRouter({
    routeTree: root.addChildren([
      guarded.addChildren([channels, models, users, overview, systemSettings]),
      home,
      login,
      setup,
      platform,
    ]),
    history: createMemoryHistory({ initialEntries: [initial] }),
  })
  await render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
  return { router, client }
}
afterEach(async () => {
  await cleanup()
  await Promise.all(clients.map((client) => client.cancelQueries()))
  clients.forEach((client) => client.clear())
  clients.length = 0
  vi.unstubAllGlobals()
})
function respond(body: unknown) {
  return new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json' },
  })
}
function captureLoginRequests() {
  const attempts: string[] = []
  const intercept = (event: NavigateEvent) => {
    const url = new URL(event.destination.url)
    if (url.pathname === '/api/v1/auth/login') {
      event.preventDefault()
      attempts.push(url.pathname + url.search)
    }
  }
  window.navigation.addEventListener('navigate', intercept)
  onTestFinished(() =>
    window.navigation.removeEventListener('navigate', intercept)
  )
  return attempts
}
it('未选组织的平台账号打开组织页面时只跳转一次', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      respond({
        ...session,
        organization: null,
        platform_operator: true,
      })
    )
  )
  const { router } = await show('/model-channels')
  await expect
    .element(page.getByRole('heading', { name: '平台组织管理' }))
    .toBeVisible()
  expect(router.state.location.pathname).toBe('/platform/organizations')
})
it.each([
  ['community', true, '品牌形象'],
  ['community', false, '概览'],
  ['saas', true, '概览'],
] as const)(
  '系统设置深链接按 %s 的实例权限 %s 校验',
  async (edition, administrator, heading) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        respond({
          ...session,
          platform_edition: edition,
          instance_administrator: administrator,
        })
      )
    )
    await show('/system/general')
    await expect
      .element(page.getByRole('heading', { name: heading, exact: true }))
      .toBeVisible()
  }
)
it('冷启动等待会话后保持目标地址，侧栏切换和重新加载仍留在目标页面', async () => {
  let resolve!: (response: Response) => void
  const delayed = new Promise<Response>((done) => {
    resolve = done
  })
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockReturnValueOnce(delayed)
      .mockImplementation(async () => respond(session))
  )
  const target = '/model-channels?page=2&q=test#results'
  const { router } = await show(target)
  expect(router.state.location.href).toBe(target)
  expect(page.getByRole('heading', { name: '初始化' }).query()).toBeNull()
  resolve(respond(session))
  await expect
    .element(page.getByRole('heading', { name: '渠道管理' }))
    .toBeVisible()
  expect(router.state.location.href).toBe(target)
  await page.getByRole('link', { name: '我的模型' }).click()
  await expect
    .element(page.getByRole('heading', { name: '可用模型' }))
    .toBeVisible()
  const next = router.state.location.href
  await cleanup()
  const refreshed = await show(next)
  await expect
    .element(page.getByRole('heading', { name: '可用模型' }))
    .toBeVisible()
  expect(refreshed.router.state.location.href).toBe(next)
})
it('定时会话检查失效时保留当前路径、筛选和锚点供登录返回', async () => {
  let current = session
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => respond(current))
  )
  const target = '/model-channels?page=2&q=test#results'
  const { router, client } = await show(target, true)
  await expect
    .element(page.getByRole('heading', { name: '渠道管理' }))
    .toBeVisible()
  current = { ...session, authenticated: false }
  await client.invalidateQueries({ queryKey: ['session'] })
  await expect
    .element(page.getByRole('heading', { name: target }))
    .toBeVisible()
  expect(router.state.location.pathname).toBe('/login')
  expect(router.state.location.search.next).toBe(target)
})
it('管理页面开着直到会话到期，等用户回来点登录才发起新的认证', async () => {
  let authenticated = true
  vi.stubGlobal('fetch', async () =>
    respond({ ...session, authenticated, registration_mode: 'invite' })
  )
  const attempts = captureLoginRequests()
  const target = '/model-channels?page=2#results'
  const { client } = await show(target)
  await expect
    .element(page.getByRole('heading', { name: '渠道管理' }))
    .toBeVisible()
  authenticated = false
  await client.invalidateQueries({ queryKey: ['session'] })
  await expect
    .element(page.getByRole('link', { name: '重新登录' }))
    .toBeVisible()
  await client.invalidateQueries({ queryKey: ['session'] })
  expect(attempts).toEqual([])
  await page.getByRole('link', { name: '重新登录' }).click()
  expect(attempts).toEqual([loginUrl(target)])
})
it('已登录进入登录页时返回原页面而不是成员管理', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => respond(session))
  )
  const target = '/model-channels?page=2&q=test#results'
  const { router } = await show('/login?next=' + encodeURIComponent(target))
  await expect
    .element(page.getByRole('heading', { name: '渠道管理' }))
    .toBeVisible()
  expect(router.state.location.href).toBe(target)
})
it.each([true, false])(
  '后台标签页等待回到前台后的会话检查，再按登录状态 %s 继续',
  async (signedInElsewhere) => {
    const target = '/model-channels?page=2#results'
    const anonymous = {
      ...session,
      authenticated: false,
      registration_mode: 'invite',
    }
    const visibility = vi
      .spyOn(document, 'visibilityState', 'get')
      .mockReturnValue('hidden')
    onTestFinished(() => visibility.mockRestore())
    const attempts = captureLoginRequests()
    let finishRefresh!: (response: Response) => void
    const refresh = new Promise<Response>((resolve) => {
      finishRefresh = resolve
    })
    const readSession = vi.fn(async () => respond(anonymous))
    vi.stubGlobal('fetch', (url: string) =>
      url.endsWith('/auth/session')
        ? readSession()
        : Promise.resolve(respond({}))
    )
    const { client, router } = await show(
      '/login?next=' + encodeURIComponent(target)
    )
    await vi.waitFor(() =>
      expect(client.getQueryState(['session'])?.status).toBe('success')
    )
    await expect
      .element(page.getByRole('status', { name: '正在加载' }))
      .toBeVisible()
    expect(attempts).toEqual([])

    readSession.mockImplementationOnce(() => refresh)
    visibility.mockReturnValue('visible')
    window.dispatchEvent(new Event('visibilitychange'))
    await vi.waitFor(() =>
      expect(client.isFetching({ queryKey: ['session'] })).toBe(1)
    )
    expect(attempts).toEqual([])
    const current = signedInElsewhere ? session : anonymous
    readSession.mockImplementation(async () => respond(current))
    finishRefresh(respond(current))
    if (signedInElsewhere) {
      await expect
        .element(page.getByRole('heading', { name: '渠道管理' }))
        .toBeVisible()
      expect(router.state.location.href).toBe(target)
      expect(attempts).toEqual([])
    } else {
      await vi.waitFor(() => expect(attempts).toEqual([loginUrl(target)]))
    }
  }
)
it('登录失败后的重试按钮继续携带原目标', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => respond({ ...session, authenticated: false }))
  )
  const target = '/model-channels?page=2#results'
  await show('/login?error=callback&next=' + encodeURIComponent(target))
  await expect
    .element(page.getByRole('link', { name: '重新登录' }))
    .toHaveAttribute('href', loginUrl(target, true))
})
it.each([
  'https://evil.test',
  '//evil.test',
  '/\\evil.test',
  '/%2f%2fevil.test',
  '/a/../api/logout',
  '/api/v1/auth/login',
  '/login?next=/models',
  '/models\r\nLocation:evil',
  '/models\t',
])('拒绝危险登录返回地址 %s', (target) => {
  expect(loginReturnTo(target)).toBe('/console')
  expect(loginUrl(target)).toBe('/api/v1/auth/login?next=%2Fconsole')
})
it('正常控制台仍保留管理员默认入口', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => respond(session))
  )
  const { router } = await show('/console')
  await expect
    .element(page.getByRole('heading', { name: '概览' }))
    .toBeVisible()
  expect(router.state.location.pathname).toBe('/overview')
})

it.each([undefined, '/', '/#product'])(
  '默认登录目标%s进入后台而不进入门户',
  (target) => {
    expect(loginReturnTo(target)).toBe('/console')
    expect(loginUrl(target)).toBe('/api/v1/auth/login?next=%2Fconsole')
  }
)

it('有效会话恢复旧回调错误页，返回原业务页面', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => respond(session))
  )
  const target = '/model-channels?page=2&q=test#results'
  const { router } = await show(
    '/login?error=callback&next=' + encodeURIComponent(target)
  )
  await expect
    .element(page.getByRole('heading', { name: '渠道管理' }))
    .toBeVisible()
  expect(router.state.location.href).toBe(target)
})

it('旧回调错误页默认恢复后台概览', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => respond(session))
  )
  const { router } = await show('/login?error=callback&next=%2F')
  await expect
    .element(page.getByRole('heading', { name: '概览' }))
    .toBeVisible()
  expect(router.state.location.pathname).toBe('/overview')
})

it('缓存中的旧登录身份须等本次会话验证，已失效时保留重试入口', async () => {
  let resolve!: (value: Response) => void
  vi.stubGlobal(
    'fetch',
    vi.fn(
      () =>
        new Promise<Response>((done) => {
          resolve = done
        })
    )
  )
  const { router } = await show('/login?error=callback&next=%2F', false, true)
  expect(router.state.location.pathname).toBe('/login')
  expect(page.getByRole('heading', { name: '概览' }).query()).toBeNull()
  resolve(respond({ ...session, authenticated: false }))
  await expect
    .element(page.getByRole('link', { name: '重新登录' }))
    .toBeVisible()
  expect(router.state.location.pathname).toBe('/login')
})

it('取消切换账号仍解释取消，不使用原身份静默进入后台', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => respond(session))
  )
  const { router } = await show('/login?error=cancelled')
  await expect.element(page.getByText('登录已取消。')).toBeVisible()
  expect(router.state.location.pathname).toBe('/login')
})

it.each([
  { local: true, shown: '用户名', hidden: /^邮箱/ },
  { local: false, shown: '邮箱', hidden: /^用户名/ },
])(
  '初始化表单只收集当前登录方式需要的$shown',
  async ({ local, shown, hidden }) => {
    vi.stubGlobal('fetch', async () =>
      respond({
        authenticated: false,
        setup_complete: false,
        setup_account_created: false,
        local_login: local,
      })
    )
    await show('/setup')
    await expect
      .element(page.getByRole('textbox', { name: shown }))
      .toBeVisible()
    expect(page.getByRole('textbox', { name: hidden }).query()).toBeNull()
  }
)

it('已完成初始化后直接进入后台概览', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => respond(session))
  )
  const { router } = await show('/setup')
  await expect
    .element(page.getByRole('heading', { name: '概览' }))
    .toBeVisible()
  expect(router.state.location.pathname).toBe('/overview')
})
