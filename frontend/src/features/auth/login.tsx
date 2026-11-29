import { useEffect, useRef } from 'react'
import { Navigate, useSearch } from '@tanstack/react-router'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { LoadingState, RequestError } from '@/components/request-state'
import { useBranding } from '@/features/branding/data'
import { AuthLayout } from './auth-layout'
import { loginUrl, useSession } from './session'

export function LoginPage() {
  const brand = useBranding()
  const query = useSession()
  const { data, dataUpdatedAt, fetchStatus, isSuccess } = query
  const { error, next, method } = useSearch({ from: '/login' })
  const localUrl = loginUrl(next) + '&method=local'
  const startUrl = method === 'local' ? localUrl : loginUrl(next)
  const started = useRef(false)
  const ready = data && (data.setup_complete || data.setup_account_created)
  // A fast focus check can update only dataUpdatedAt before React renders.
  useEffect(() => {
    if (
      ready &&
      (data.registration_mode === 'invite' || method === 'local') &&
      !data.authenticated &&
      !data.sessionEnded &&
      !error &&
      isSuccess &&
      fetchStatus === 'idle' &&
      document.visibilityState === 'visible' &&
      !started.current
    ) {
      started.current = true
      window.location.replace(startUrl)
    }
  }, [
    ready,
    data,
    dataUpdatedAt,
    error,
    method,
    startUrl,
    isSuccess,
    fetchStatus,
  ])
  if (query.isError)
    return (
      <RequestError error={query.error} retry={() => void query.refetch()} />
    )
  if (!data) return <LoadingState />
  if (!ready) return <Navigate to='/setup' replace />
  // A revisited/duplicate callback can show an old error after login has
  // succeeded. Only the validated session API can authorize this recovery.
  const ended = error === 'session_ended'
  if (
    data.authenticated &&
    (error === 'callback' || ended) &&
    fetchStatus !== 'idle'
  )
    return <LoadingState />
  if (data.authenticated && (!error || error === 'callback' || ended))
    return <Navigate to={next} href={next} replace />
  if (ended || (!error && data.sessionEnded))
    return (
      <AuthLayout title='登录已结束' description='重新登录后会返回刚才的页面。'>
        <Button asChild>
          <a href={startUrl}>重新登录</a>
        </Button>
      </AuthLayout>
    )
  if (!error && method !== 'local' && data.registration_mode !== 'invite')
    return (
      <AuthLayout title={`登录 ${data.platform_name}`} description=''>
        <Button asChild>
          <a href={startUrl}>登录</a>
        </Button>
        <Button asChild variant='outline'>
          <a href='/organization-onboarding'>
            {data.registration_mode === 'approval'
              ? '申请开通组织'
              : '创建组织'}
          </a>
        </Button>
      </AuthLayout>
    )
  if (!error) return <LoadingState />
  return (
    <AuthLayout
      title='登录未完成'
      description={`请重新登录，继续使用 ${brand.name}。`}
    >
      <Alert variant='destructive'>
        <AlertDescription>
          {error === 'cancelled'
            ? '登录已取消。'
            : error === 'enterprise_access'
              ? '企业账号未获得组织访问权限，请联系组织管理员确认账号已开通且成员状态正常。'
              : '登录验证未完成或已过期。'}
        </AlertDescription>
      </Alert>
      <Button asChild>
        <a href={loginUrl(next, true)}>重新登录</a>
      </Button>
      {data.local_login && (
        <Button asChild variant='link'>
          <a href={localUrl}>使用本地账号登录</a>
        </Button>
      )}
    </AuthLayout>
  )
}
