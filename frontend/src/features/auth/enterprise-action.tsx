import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { api, type Schema } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { PasswordInput } from '@/components/password-input'
import { RequestError } from '@/components/request-state'
import { useSession } from './session'

function startEnterprise(
  payload: { ticket: string } | { password: string },
  csrf?: string
) {
  return api<Schema['PasswordAction']>(
    '/auth/enterprise/start',
    'POST',
    payload,
    csrf
  )
}

export function DefaultEnterpriseLogin({
  ticket,
  csrf,
  onLocal,
}: {
  ticket: string
  csrf: string
  onLocal: () => void
}) {
  const request = useRef<Promise<Schema['PasswordAction']> | null>(null)
  const [error, setError] = useState<Error | null>(null)
  useEffect(() => {
    let active = true
    request.current ??= startEnterprise({ ticket }, csrf)
    void request.current.then(
      ({ url }) => {
        if (active) window.location.replace(url)
      },
      (reason: Error) => {
        if (active) setError(reason)
      }
    )
    return () => {
      active = false
    }
  }, [ticket, csrf])
  return (
    <div className='grid gap-3'>
      {error ? (
        <RequestError error={error} />
      ) : (
        <p role='status'>正在前往企业登录…</p>
      )}
      <Button variant='outline' onClick={onLocal}>
        使用本地账号登录
      </Button>
    </div>
  )
}

export function EnterpriseAction({ ticket }: { ticket?: string }) {
  const { data: session } = useSession()
  const [binding, setBinding] = useState(false)
  const [password, setPassword] = useState('')
  const option = useQuery({
    queryKey: ['enterprise-login', session?.user?.id ?? 'anonymous'],
    queryFn: () => api<Schema['EnterpriseOption']>('/auth/enterprise/option'),
  })
  const start = useMutation({
    mutationFn: () =>
      startEnterprise(ticket ? { ticket } : { password }, session?.csrf),
    onSuccess: (result) => window.location.assign(result.url),
  })
  if (!option.data?.name) return null
  if (!ticket && option.data.linked)
    return <p className='text-sm'>已绑定 {option.data.name}</p>
  if (!ticket && session?.has_login_password === false) return null
  return (
    <div className='grid gap-3'>
      {binding && (
        <>
          <Label htmlFor='enterprise-password'>验证本地密码</Label>
          <PasswordInput
            id='enterprise-password'
            autoComplete='current-password'
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </>
      )}
      <Button
        type='button'
        variant='outline'
        disabled={start.isPending || (binding && !password)}
        onClick={() => (ticket || binding ? start.mutate() : setBinding(true))}
      >
        {ticket ? `使用 ${option.data.name} 登录` : `绑定 ${option.data.name}`}
      </Button>
      {start.isError && <RequestError error={start.error} />}
    </div>
  )
}
