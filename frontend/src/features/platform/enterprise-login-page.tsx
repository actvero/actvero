import { useForm, useFieldArray, Controller, useWatch } from 'react-hook-form'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Plus, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { api, type Schema } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Field, FieldLabel, FieldGroup } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { PageShell } from '@/components/layout/page-shell'
import { PasswordInput } from '@/components/password-input'
import { LoadingState, RequestError } from '@/components/request-state'
import { useSession } from '@/features/auth/session'

type Settings = Schema['EnterpriseSettings']
type Mode = 'selected' | 'all'
const path = '/platform/enterprise-login'
const key = ['platform', 'enterprise-login'] as const
const defaultSchedule: Schema['DirectorySchedule'] = {
  enabled: false,
  frequency: 'interval',
  interval_minutes: 15,
  daily_at: '02:00',
}

export function EnterpriseLoginPage() {
  const settings = useQuery({
    queryKey: key,
    queryFn: () => api<Settings>(path),
  })
  return (
    <PageShell title='身份与登录'>
      {settings.isPending ? (
        <LoadingState />
      ) : settings.isError ? (
        <RequestError
          error={settings.error}
          retry={() => void settings.refetch()}
        />
      ) : (
        <ConnectionForm saved={settings.data} />
      )}
    </PageShell>
  )
}

function ConnectionForm({ saved }: { saved: Settings }) {
  const { data: session } = useSession()
  const client = useQueryClient()
  const current = saved.config
  const form = useForm({
    defaultValues: {
      preset: current?.preset ?? ('casdoor' as 'casdoor' | 'oidc'),
      name: current?.name ?? 'Casdoor',
      issuer: current?.issuer ?? '',
      client_id: current?.client_id ?? '',
      client_secret: '',
      directory_enabled: saved.directory_enabled ?? false,
      directory_schedule: saved.directory_schedule ?? defaultSchedule,
      directory_client_id: saved.directory_client_id ?? '',
      directory_client_secret: '',
      organization_claim: current?.organization_claim ?? 'owner',
      enabled: current?.enabled ?? false,
      default_login:
        current?.default_login ?? ('local' as 'local' | 'enterprise'),
      rows: current
        ? Object.entries(current.mappings).map(([group, tenant]) => ({
            group,
            tenant,
            mode: current.enrollment_modes?.[group] ?? ('selected' as Mode),
          }))
        : [
            {
              group: '',
              tenant: saved.tenants[0]?.id ?? '',
              mode: 'selected' as Mode,
            },
          ],
    },
  })
  const { fields, append, remove } = useFieldArray({
    control: form.control,
    name: 'rows',
  })
  const [preset, organizationClaim, directoryEnabled, automatic, frequency] =
    useWatch({
      control: form.control,
      name: [
        'preset',
        'organization_claim',
        'directory_enabled',
        'directory_schedule.enabled',
        'directory_schedule.frequency',
      ],
    })
  const [enabled, name] = useWatch({
    control: form.control,
    name: ['enabled', 'name'],
  })
  const supportsDirectory =
    preset === 'casdoor' && organizationClaim === 'owner'
  const action = useMutation({
    mutationFn: async (mode: 'save' | 'test') => {
      const {
        rows,
        client_secret,
        directory_enabled,
        directory_schedule,
        directory_client_id,
        directory_client_secret,
        ...values
      } = form.getValues()
      const mappings: Record<string, string> = Object.create(null)
      const enrollment_modes: Record<string, Mode> = Object.create(null)
      for (const row of rows) {
        const name = row.group.trim()
        if (!name || !row.tenant)
          throw Error('请填写外部组织并选择对应的 Actvero 组织')
        if (Object.hasOwn(mappings, name))
          throw Error('同一个外部组织只能映射一次')
        if (values.preset === 'casdoor') {
          if (Object.values(mappings).includes(row.tenant))
            throw Error('每个 Actvero 组织只能绑定一个 Casdoor 组织')
          enrollment_modes[name] = row.mode
        }
        mappings[name] = row.tenant
      }
      const payload = {
        ...values,
        default_login: values.enabled ? values.default_login : 'local',
        issuer: values.issuer.trim(),
        client_id: values.client_id.trim(),
        mappings,
        enrollment_modes,
      }
      if (mode === 'test') {
        const result = await api<Schema['Message']>(
          path + '/test',
          'POST',
          payload,
          session?.csrf
        )
        toast.success(result.message)
      } else {
        const result = await api<Settings>(
          path,
          'PUT',
          {
            ...payload,
            client_secret: client_secret || undefined,
            directory_enabled: supportsDirectory && directory_enabled,
            directory_schedule:
              supportsDirectory && directory_enabled
                ? {
                    ...directory_schedule,
                    interval_minutes:
                      directory_schedule.enabled &&
                      directory_schedule.frequency === 'interval'
                        ? directory_schedule.interval_minutes
                        : (saved.directory_schedule?.interval_minutes ??
                          defaultSchedule.interval_minutes),
                    daily_at:
                      directory_schedule.enabled &&
                      directory_schedule.frequency === 'daily'
                        ? directory_schedule.daily_at
                        : (saved.directory_schedule?.daily_at ??
                          defaultSchedule.daily_at),
                  }
                : undefined,
            directory_client_id:
              supportsDirectory && directory_enabled
                ? directory_client_id.trim() || null
                : null,
            directory_client_secret:
              supportsDirectory && directory_enabled
                ? directory_client_secret || null
                : null,
          },
          session?.csrf
        )
        client.setQueryData(key, result)
        await client.invalidateQueries({ queryKey: ['enterprise-login'] })
        form.reset({
          ...form.getValues(),
          default_login: result.config?.default_login ?? 'local',
          client_secret: '',
          directory_client_secret: '',
          directory_enabled: result.directory_enabled ?? false,
          directory_schedule: result.directory_schedule ?? defaultSchedule,
          directory_client_id: result.directory_client_id ?? '',
        })
        await client.invalidateQueries({ queryKey: ['organization'] })
        toast.success('企业登录设置已保存')
      }
    },
  })
  return (
    <form
      className='max-w-2xl space-y-6'
      onSubmit={form.handleSubmit(() => action.mutate('save'))}
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor='enterprise-preset'>身份服务</FieldLabel>
          <Controller
            control={form.control}
            name='preset'
            render={({ field }) => (
              <Select
                value={field.value}
                onValueChange={(value) => {
                  field.onChange(value)
                  form.setValue(
                    'name',
                    value === 'casdoor' ? 'Casdoor' : '企业登录'
                  )
                }}
              >
                <SelectTrigger id='enterprise-preset'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value='casdoor'>Casdoor</SelectItem>
                  <SelectItem value='oidc'>通用 OIDC</SelectItem>
                </SelectContent>
              </Select>
            )}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor='enterprise-name'>登录按钮名称</FieldLabel>
          <Input
            id='enterprise-name'
            required
            maxLength={60}
            {...form.register('name')}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor='enterprise-issuer'>
            签发地址（Issuer）
          </FieldLabel>
          <Input
            id='enterprise-issuer'
            type='url'
            required
            placeholder='https://sso.example.com'
            {...form.register('issuer')}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor='enterprise-client'>客户端 ID</FieldLabel>
          <Input
            id='enterprise-client'
            required
            {...form.register('client_id')}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor='enterprise-secret'>客户端密钥</FieldLabel>
          <PasswordInput
            id='enterprise-secret'
            autoComplete='new-password'
            placeholder={current ? '留空沿用已保存的密钥' : undefined}
            {...form.register('client_secret')}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor='enterprise-callback'>回调地址</FieldLabel>
          <Input
            id='enterprise-callback'
            value={saved.redirect_uri}
            readOnly
            onFocus={(e) => e.target.select()}
          />
        </Field>
      </FieldGroup>
      <section className='space-y-4'>
        <h2 className='text-lg font-semibold'>组织映射</h2>
        <Field>
          <FieldLabel htmlFor='enterprise-claim'>
            ID Token 中的组织字段
          </FieldLabel>
          <Input
            id='enterprise-claim'
            required
            {...form.register('organization_claim')}
          />
        </Field>
        {fields.map((row, index) => (
          <div key={row.id} className='flex flex-wrap items-end gap-2'>
            <Field className='min-w-40 flex-1'>
              <FieldLabel htmlFor={'external-group-' + row.id}>
                外部组织标识
              </FieldLabel>
              <Input
                id={'external-group-' + row.id}
                required
                {...form.register(`rows.${index}.group`)}
              />
            </Field>
            <Field className='min-w-40 flex-1'>
              <FieldLabel htmlFor={'local-group-' + row.id}>
                Actvero 组织
              </FieldLabel>
              <Controller
                name={`rows.${index}.tenant`}
                control={form.control}
                render={({ field }) => (
                  <Select value={field.value} onValueChange={field.onChange}>
                    <SelectTrigger id={'local-group-' + row.id}>
                      <SelectValue placeholder='选择组织' />
                    </SelectTrigger>
                    <SelectContent>
                      {saved.tenants.map((t) => (
                        <SelectItem key={t.id} value={t.id}>
                          {t.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              />
            </Field>
            {preset === 'casdoor' && (
              <Field className='min-w-32 flex-1'>
                <FieldLabel htmlFor={'enrollment-' + row.id}>
                  成员开通方式
                </FieldLabel>
                <Controller
                  name={`rows.${index}.mode`}
                  control={form.control}
                  render={({ field }) => (
                    <Select value={field.value} onValueChange={field.onChange}>
                      <SelectTrigger id={'enrollment-' + row.id}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value='selected'>按需开通</SelectItem>
                        <SelectItem value='all'>全员开通</SelectItem>
                      </SelectContent>
                    </Select>
                  )}
                />
              </Field>
            )}
            <Button
              type='button'
              size='icon'
              variant='ghost'
              aria-label='移除映射'
              disabled={fields.length === 1}
              onClick={() => remove(index)}
            >
              <Trash2 />
            </Button>
          </div>
        ))}
        {(preset !== 'casdoor' || fields.length < saved.tenants.length) && (
          <Button
            type='button'
            variant='outline'
            onClick={() =>
              append({
                group: '',
                tenant:
                  saved.tenants.find(
                    (t) =>
                      !form.getValues('rows').some((r) => r.tenant === t.id)
                  )?.id ??
                  saved.tenants[0]?.id ??
                  '',
                mode: 'selected',
              })
            }
          >
            <Plus />
            添加映射
          </Button>
        )}
        {preset === 'casdoor' && (
          <p className='text-sm text-muted-foreground'>
            按需开通由管理员选人加入。全员开通会在同步通讯录或成员首次登录时开通账号。
          </p>
        )}
      </section>
      {supportsDirectory && (
        <section className='space-y-4'>
          <h2 className='text-lg font-semibold'>企业通讯录</h2>
          <Field orientation='horizontal'>
            <Controller
              control={form.control}
              name='directory_enabled'
              render={({ field }) => (
                <Switch
                  id='enterprise-directory'
                  checked={field.value}
                  onCheckedChange={(checked) => {
                    field.onChange(checked)
                    if (!checked)
                      form.setValue('directory_schedule.enabled', false)
                  }}
                />
              )}
            />
            <FieldLabel htmlFor='enterprise-directory'>接入通讯录</FieldLabel>
          </Field>
          {directoryEnabled && (
            <FieldGroup>
              <Field orientation='horizontal'>
                <Controller
                  control={form.control}
                  name='directory_schedule.enabled'
                  render={({ field }) => (
                    <Switch
                      id='directory-auto'
                      checked={field.value}
                      onCheckedChange={field.onChange}
                    />
                  )}
                />
                <FieldLabel htmlFor='directory-auto'>定时同步</FieldLabel>
              </Field>
              {automatic && (
                <div className='grid gap-4 sm:grid-cols-2'>
                  <Field>
                    <FieldLabel htmlFor='directory-frequency'>
                      同步频率
                    </FieldLabel>
                    <Controller
                      control={form.control}
                      name='directory_schedule.frequency'
                      render={({ field }) => (
                        <Select
                          value={field.value}
                          onValueChange={field.onChange}
                        >
                          <SelectTrigger id='directory-frequency'>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value='interval'>按间隔</SelectItem>
                            <SelectItem value='daily'>每天定时</SelectItem>
                          </SelectContent>
                        </Select>
                      )}
                    />
                  </Field>
                  {frequency === 'daily' ? (
                    <Field>
                      <FieldLabel htmlFor='directory-time'>
                        执行时间（北京时间）
                      </FieldLabel>
                      <Input
                        id='directory-time'
                        type='time'
                        required
                        {...form.register('directory_schedule.daily_at')}
                      />
                    </Field>
                  ) : (
                    <Field>
                      <FieldLabel htmlFor='directory-minutes'>
                        同步间隔（分钟）
                      </FieldLabel>
                      <Input
                        id='directory-minutes'
                        type='number'
                        min={5}
                        max={1440}
                        step={1}
                        required
                        {...form.register(
                          'directory_schedule.interval_minutes',
                          { valueAsNumber: true }
                        )}
                      />
                    </Field>
                  )}
                </div>
              )}
              <Field>
                <FieldLabel htmlFor='directory-client'>
                  通讯录客户端 ID
                </FieldLabel>
                <Input
                  id='directory-client'
                  placeholder='留空使用登录应用凭据'
                  {...form.register('directory_client_id')}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor='directory-secret'>
                  通讯录客户端密钥
                </FieldLabel>
                <PasswordInput
                  id='directory-secret'
                  autoComplete='new-password'
                  placeholder={
                    saved.directory_client_id
                      ? '留空沿用已保存的密钥'
                      : undefined
                  }
                  {...form.register('directory_client_secret')}
                />
              </Field>
            </FieldGroup>
          )}
        </section>
      )}
      <Field orientation='horizontal'>
        <Controller
          control={form.control}
          name='enabled'
          render={({ field }) => (
            <Switch
              id='enterprise-enabled'
              checked={field.value}
              onCheckedChange={field.onChange}
            />
          )}
        />
        <FieldLabel htmlFor='enterprise-enabled'>启用企业登录</FieldLabel>
      </Field>
      {enabled && (
        <Field>
          <FieldLabel htmlFor='default-login'>默认登录方式</FieldLabel>
          <Controller
            control={form.control}
            name='default_login'
            render={({ field }) => (
              <Select value={field.value} onValueChange={field.onChange}>
                <SelectTrigger id='default-login'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value='local'>本地账号</SelectItem>
                  <SelectItem value='enterprise'>
                    {name.trim() || '企业登录'}
                  </SelectItem>
                </SelectContent>
              </Select>
            )}
          />
          <a className='text-sm underline' href='/login?method=local'>
            本地账号登录入口
          </a>
        </Field>
      )}
      {action.isError && <RequestError error={action.error} />}
      <div className='flex gap-2'>
        <Button
          type='button'
          variant='outline'
          disabled={action.isPending}
          onClick={form.handleSubmit(() => action.mutate('test'))}
        >
          测试连接
        </Button>
        <Button type='submit' disabled={action.isPending}>
          保存
        </Button>
      </div>
    </form>
  )
}
