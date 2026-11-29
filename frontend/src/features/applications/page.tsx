import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Plus } from 'lucide-react'
import { toast } from 'sonner'
import { api, messageOf, type Schema } from '@/lib/api'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { TableCell, TableRow } from '@/components/ui/table'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { PageShell } from '@/components/layout/page-shell'
import { LoadingState, RequestError } from '@/components/request-state'
import { useOrganization } from '@/features/auth/session'
import {
  CopyButton,
  IntegrationTable,
  NoItems,
} from '@/features/integrations/shared'

type App = Schema['RegistrationView']
type Catalog = Schema['MemberApplicationCatalog']
const endpoint = '/applications'

export function OrganizationApplications() {
  const { organization, user } = useOrganization()
  return <ApplicationsPage key={organization.tenant_id + user.id} />
}

function ApplicationsPage() {
  const { organization, csrf } = useOrganization()
  const client = useQueryClient()
  const queryKey = [
    'organization',
    organization.tenant_id,
    'member-applications',
  ]
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      api<Catalog>(endpoint, 'GET', undefined, undefined, signal),
  })
  const [edit, setEdit] = useState<App | 'new' | null>(null)
  const [rotate, setRotate] = useState<App | null>(null)
  const [busy, setBusy] = useState(false)
  const [secret, setSecret] = useState<Schema['RegistrationSecret'] | null>(
    null
  )
  async function refresh() {
    await Promise.all([
      client.invalidateQueries({ queryKey }),
      client.invalidateQueries({
        queryKey: ['organization', organization.tenant_id],
        predicate: (q) => q.queryKey.includes('mcp'),
      }),
    ])
  }
  return (
    <PageShell
      title='应用'
      action={
        <Button disabled={!query.data} onClick={() => setEdit('new')}>
          <Plus data-icon='inline-start' />
          登记应用
        </Button>
      }
    >
      {query.isPending ? (
        <LoadingState />
      ) : query.isError ? (
        <RequestError error={query.error} retry={() => void query.refetch()} />
      ) : !query.data.items.length ? (
        <NoItems
          title='暂无应用'
          detail='登记业务后端并关联工作台或 MCP 服务，成员即可使用当前组织身份访问。'
        />
      ) : (
        <IntegrationTable
          headers={['应用名称', '后端地址', '关联资源', '状态', '操作']}
        >
          {query.data.items.map((app) => (
            <TableRow key={app.id}>
              <TableCell>{app.name}</TableCell>
              <TableCell>{app.origin}</TableCell>
              <TableCell>
                {app.workbenches?.length ?? 0} 个工作台 ·{' '}
                {app.mcp_services?.length ?? 0} 个 MCP
              </TableCell>
              <TableCell>
                <Badge variant={app.enabled ? 'success' : 'secondary'}>
                  {app.enabled ? '启用' : '停用'}
                </Badge>
              </TableCell>
              <TableCell>
                <Button variant='ghost' onClick={() => setEdit(app)}>
                  编辑
                </Button>
                <Button variant='ghost' onClick={() => setRotate(app)}>
                  轮换密钥
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </IntegrationTable>
      )}
      {edit && query.data && (
        <RegistrationEditor
          app={edit === 'new' ? undefined : edit}
          catalog={query.data}
          csrf={csrf}
          close={() => setEdit(null)}
          saved={(result) => {
            setEdit(null)
            if (result) setSecret(result)
            void refresh()
            toast.success('应用已保存')
          }}
        />
      )}
      {rotate && (
        <ConfirmDialog
          open
          onOpenChange={(o) => {
            if (!o && !busy) setRotate(null)
          }}
          title={'轮换「' + rotate.name + '」的密钥？'}
          desc='旧密钥会立即失效。请将新密钥更新到业务后端。'
          cancelBtnText='取消'
          confirmText='轮换密钥'
          destructive
          isLoading={busy}
          handleConfirm={async () => {
            setBusy(true)
            try {
              setSecret(
                await api(
                  endpoint + '/' + rotate.id + '/rotate',
                  'POST',
                  { version: rotate.version },
                  csrf
                )
              )
              setRotate(null)
              await refresh()
            } catch (e) {
              toast.error(messageOf(e))
              void refresh()
            } finally {
              setBusy(false)
            }
          }}
        />
      )}
      {secret && (
        <Dialog
          open
          onOpenChange={(o) => {
            if (!o) setSecret(null)
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{secret.application.name} 的接入信息</DialogTitle>
              <DialogDescription>
                密钥仅显示一次，请保存到业务后端的密钥配置中。
              </DialogDescription>
            </DialogHeader>
            <ConnectionInfo
              appId={secret.application.id}
              secret={secret.secret}
            />
            <DialogFooter>
              <Button onClick={() => setSecret(null)}>完成</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </PageShell>
  )
}

function ConnectionInfo({ appId, secret }: { appId: string; secret?: string }) {
  const fields = [
    ['应用 ID', appId],
    [
      '身份验证地址',
      new URL('/api/v1/applications/introspect', window.location.origin).href,
    ],
  ]
  if (secret) fields.push(['服务端密钥', secret])
  return (
    <FieldGroup>
      {fields.map(([label, value]) => (
        <Field key={label}>
          <FieldLabel htmlFor={'info-' + label}>{label}</FieldLabel>
          <div className='flex gap-2'>
            <Input id={'info-' + label} readOnly value={value} />
            <CopyButton label={'复制' + label} value={value} />
          </div>
        </Field>
      ))}
    </FieldGroup>
  )
}

function RegistrationEditor({
  app,
  catalog,
  csrf,
  close,
  saved,
}: {
  app?: App
  catalog: Catalog
  csrf?: string
  close: () => void
  saved: (secret?: Schema['RegistrationSecret']) => void
}) {
  const [name, setName] = useState(app?.name ?? '')
  const [origin, setOrigin] = useState(app?.origin ?? '')
  const [enabled, setEnabled] = useState(app?.enabled ?? true)
  const [boards, setBoards] = useState<string[]>(app?.workbenches ?? [])
  const [services, setServices] = useState<string[]>(app?.mcp_services ?? [])
  const [busy, setBusy] = useState(false)
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o && !busy) close()
      }}
    >
      <DialogContent className='max-h-[90dvh] overflow-y-auto'>
        <DialogHeader>
          <DialogTitle>{app ? '编辑应用' : '登记应用'}</DialogTitle>
          <DialogDescription>
            选择共用此后端的工作台和 MCP 服务。原有成员和部门可见范围继续生效。
          </DialogDescription>
        </DialogHeader>
        {app && <ConnectionInfo appId={app.id} />}
        <form
          className='flex flex-col gap-5'
          onSubmit={async (e) => {
            e.preventDefault()
            if (busy) return
            setBusy(true)
            const body = {
              name,
              origin,
              enabled,
              workbenches: boards,
              mcp_services: services,
            }
            try {
              if (app) {
                await api(
                  endpoint + '/' + app.id,
                  'PUT',
                  { ...body, version: app.version },
                  csrf
                )
                saved()
              } else {
                saved(await api(endpoint, 'POST', body, csrf))
              }
            } catch (error) {
              toast.error(messageOf(error))
            } finally {
              setBusy(false)
            }
          }}
        >
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor='app-name'>应用名称</FieldLabel>
              <Input
                id='app-name'
                value={name}
                required
                maxLength={100}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor='app-origin'>后端源地址</FieldLabel>
              <Input
                id='app-origin'
                type='url'
                value={origin}
                placeholder='https://app.example.com'
                required
                onChange={(e) => setOrigin(e.target.value)}
              />
            </Field>
            <Bindings
              label='关联工作台'
              options={catalog.workbenches}
              appId={app?.id}
              selected={boards}
              change={setBoards}
              empty='当前组织没有可关联的工作台。'
            />
            <Bindings
              label='关联 MCP 服务'
              options={catalog.mcp_services}
              appId={app?.id}
              selected={services}
              change={setServices}
              empty='请先在 MCP 服务中选择「应用成员身份」。'
            />
            <Field orientation='horizontal'>
              <Switch
                id='app-enabled'
                checked={enabled}
                onCheckedChange={setEnabled}
              />
              <FieldLabel htmlFor='app-enabled'>启用成员访问</FieldLabel>
            </Field>
          </FieldGroup>
          <DialogFooter>
            <Button
              type='button'
              variant='outline'
              disabled={busy}
              onClick={close}
            >
              取消
            </Button>
            <Button disabled={busy}>{busy ? '保存中…' : '保存'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function Bindings({
  label,
  options,
  appId,
  selected,
  change,
  empty,
}: {
  label: string
  options: Schema['BindingOption'][]
  appId?: string
  selected: string[]
  change: (v: string[]) => void
  empty: string
}) {
  const available = options.filter(
    (o) => !o.application_id || o.application_id === appId
  )
  return (
    <fieldset className='flex flex-col gap-2'>
      <legend className='mb-2 text-sm font-medium'>{label}</legend>
      {available.length ? (
        available.map((o) => (
          <Field key={o.id} orientation='horizontal'>
            <Checkbox
              id={o.id}
              checked={selected.includes(o.id)}
              onCheckedChange={(v) =>
                change(
                  v === true
                    ? [...selected, o.id]
                    : selected.filter((id) => id !== o.id)
                )
              }
            />
            <FieldLabel htmlFor={o.id}>{o.name}</FieldLabel>
          </Field>
        ))
      ) : (
        <span className='text-sm text-muted-foreground'>{empty}</span>
      )}
    </fieldset>
  )
}
