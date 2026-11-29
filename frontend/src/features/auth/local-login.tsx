import { useState, type FormEvent } from 'react'
import { useMutation } from '@tanstack/react-query'
import { api, ApiError, type Schema } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { PasswordInput } from '@/components/password-input'
import { LoadingState, RequestError } from '@/components/request-state'
import { AuthLayout } from './auth-layout'
import { DefaultEnterpriseLogin, EnterpriseAction } from './enterprise-action'
import { useSession } from './session'

export function LocalLoginPage() {
  const [params] = useState(
    () => new URLSearchParams(window.location.hash.slice(1))
  )
  const ticket = params.get('request') ?? ''
  const action = params.get('action') ?? 'login'
  const [change, setChange] = useState(action === 'password')
  const [recover, setRecover] = useState(false)
  const [notice, setNotice] = useState('')
  const mail = ['verify', 'reset', 'activate'].includes(action)
  const session = useSession()
  const title = recover
    ? '找回密码'
    : action === 'verify'
      ? '验证邮箱'
      : mail || change
        ? '设置新密码'
        : '登录'
  const [useLocal, setUseLocal] = useState(false)
  const [otherAccount, setOtherAccount] = useState(false)
  const resume = useMutation({
    mutationFn: () =>
      api<Schema['LoginResult']>(
        '/auth/local/continue',
        'POST',
        { ticket },
        session.data?.csrf
      ),
    onSuccess: (result) => {
      if (result.url) window.location.replace(result.url)
    },
    onError: (error) => {
      if (error instanceof ApiError && error.status === 401)
        setOtherAccount(true)
    },
  })
  const submit = useMutation({
    mutationFn: async (form: FormData) => {
      const input = (key: string) => String(form.get(key) ?? '')
      const csrf = session.data?.csrf
      if (recover) {
        const result = await api<Schema['Message']>(
          '/auth/local/recover',
          'POST',
          { username: input('username') },
          csrf
        )
        setNotice(result.message)
      } else if (mail) {
        const result = await api<Schema['PasswordAction']>(
          '/auth/local/mail-action',
          'POST',
          { action, ticket, password: input('new_password') || undefined },
          csrf
        )
        window.location.replace(result.url)
      } else {
        const result = await api<Schema['LoginResult']>(
          '/auth/local/login',
          'POST',
          {
            ticket,
            username: input('username'),
            password: input('password'),
            new_password: input('new_password') || undefined,
          },
          csrf
        )
        if (result.change_password) setChange(true)
        else if (result.url) window.location.replace(result.url)
      }
    },
  })
  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setNotice('')
    submit.mutate(new FormData(event.currentTarget))
  }
  if (session.isError)
    return (
      <RequestError
        error={session.error}
        retry={() => void session.refetch()}
      />
    )
  if (!session.data) return <LoadingState />
  if (!session.data.local_login || !ticket)
    return (
      <AuthLayout title='请重新开始登录'>
        <Button asChild>
          <a href='/login'>前往登录</a>
        </Button>
      </AuthLayout>
    )
  if (
    params.get('continue') === '1' &&
    session.data.authenticated &&
    !otherAccount
  )
    return (
      <AuthLayout title='确认登录账号' variant='setup'>
        <Button disabled={resume.isPending} onClick={() => resume.mutate()}>
          使用 {session.data.user?.name} 继续
        </Button>
        <Button
          variant='outline'
          disabled={resume.isPending}
          onClick={() => setOtherAccount(true)}
        >
          使用其他账号
        </Button>
        {resume.isError && <RequestError error={resume.error} />}
      </AuthLayout>
    )
  if (action === 'login' && params.get('method') === 'enterprise' && !useLocal)
    return (
      <AuthLayout title='企业登录' variant='setup'>
        <DefaultEnterpriseLogin
          ticket={ticket}
          csrf={session.data.csrf}
          onLocal={() => setUseLocal(true)}
        />
      </AuthLayout>
    )
  return (
    <AuthLayout title={title} variant='setup'>
      <form onSubmit={onSubmit} className='flex flex-col gap-4'>
        <FieldGroup>
          {!mail && (
            <Field>
              <FieldLabel htmlFor='username'>用户名或邮箱</FieldLabel>
              <Input
                id='username'
                name='username'
                autoComplete='username'
                required
                maxLength={320}
              />
            </Field>
          )}
          {!mail && !recover && (
            <Field>
              <FieldLabel htmlFor='password'>
                {change ? '当前密码' : '密码'}
              </FieldLabel>
              <PasswordInput
                id='password'
                name='password'
                autoComplete='current-password'
                required
                maxLength={128}
              />
            </Field>
          )}
          {!recover && (change || (mail && action !== 'verify')) && (
            <Field>
              <FieldLabel htmlFor='new-password'>新密码</FieldLabel>
              <PasswordInput
                id='new-password'
                name='new_password'
                autoComplete='new-password'
                minLength={6}
                maxLength={128}
                required
              />
            </Field>
          )}
        </FieldGroup>
        {submit.isError && <RequestError error={submit.error} />}
        {notice && <p role='status'>{notice}</p>}
        <Button disabled={submit.isPending}>
          {recover ? '发送找回邮件' : title}
        </Button>
        {!mail && !change && (
          <Button
            type='button'
            variant='link'
            onClick={() => {
              setRecover(!recover)
              setNotice('')
              submit.reset()
            }}
          >
            {recover ? '返回登录' : '忘记密码'}
          </Button>
        )}
      </form>
      {!mail && !recover && !change && <EnterpriseAction ticket={ticket} />}
    </AuthLayout>
  )
}
