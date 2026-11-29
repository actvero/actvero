import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { api, type Schema } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { PasswordInput } from '@/components/password-input'
import { RequestError } from '@/components/request-state'
import { useSession } from './session'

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
      api<Schema['PasswordAction']>(
        '/auth/enterprise/start',
        'POST',
        ticket ? { ticket } : { password },
        session?.csrf
      ),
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
