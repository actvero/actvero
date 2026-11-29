import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { RefreshCw, UserRoundPlus } from 'lucide-react'
import { toast } from 'sonner'
import { ApiError, api, type Schema } from '@/lib/api'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogTrigger,
} from '@/components/ui/dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { ListSearch } from '@/components/list-toolbar'
import { LoadingState, RequestError } from '@/components/request-state'
import { useOrganization } from '@/features/auth/session'

const labels: Record<Schema['DirectoryChange']['kind'], string> = {
  department_create: '新增部门',
  department_update: '更新部门',
  member_add: '新增成员',
  member_update: '同步成员',
  member_pause: '暂停成员',
  review: '待核对',
}

export function DirectorySyncDialog() {
  const { session, user, organization } = useOrganization()
  const [dialog, setDialog] = useState<'add' | 'sync' | null>(null)
  const path = '/enterprises/' + organization.tenant_id + '/directory'
  const binding = useQuery({
    queryKey: [
      'organization',
      organization.tenant_id,
      user.id,
      path,
      'binding',
    ],
    queryFn: () => api<Schema['DirectoryBinding'] | null>(path + '/binding'),
    enabled: session.local_login,
    retry: false,
  })
  if (binding.error instanceof ApiError && binding.error.status === 409)
    return <RequestError error={binding.error} />
  if (!binding.data) return null
  const sources = binding.data
  return (
    <>
      {(['add', 'sync'] as const).map((kind) => {
        if (kind === 'add' && sources.mode !== 'selected') return null
        return (
          <Dialog
            key={kind}
            open={dialog === kind}
            onOpenChange={(open) => setDialog(open ? kind : null)}
          >
            <DialogTrigger asChild>
              <Button variant='outline'>
                {kind === 'add' ? <UserRoundPlus /> : <RefreshCw />}
                {kind === 'add' ? '从通讯录选人' : '检查通讯录变更'}
              </Button>
            </DialogTrigger>
            {dialog === kind && (
              <DirectoryReview
                key={path + sources.owner + sources.mode}
                path={path}
                picking={kind === 'add'}
                tenant={organization.name}
                owner={sources.owner}
                mode={sources.mode}
                csrf={session.csrf}
                close={() => setDialog(null)}
              />
            )}
          </Dialog>
        )
      })}
    </>
  )
}

function DirectoryReview({
  path,
  picking,
  tenant,
  owner,
  mode,
  csrf,
  close,
}: {
  path: string
  picking: boolean
  tenant: string
  owner: string
  mode: Schema['DirectoryBinding']['mode']
  csrf: string
  close: () => void
}) {
  const [subjects, setSubjects] = useState<string[]>([])
  const [review, setReview] = useState(!picking)
  const { user } = useOrganization()
  const selection = picking ? { owner, subjects } : { owner }
  const client = useQueryClient()
  // CSRF authenticates the read. The preview belongs to this user, organization and selection.
  // eslint-disable-next-line @tanstack/query/exhaustive-deps
  const preview = useQuery({
    queryKey: ['directory-preview', path, user.id, mode, selection],
    enabled: review,
    gcTime: 0,
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: () =>
      api<Schema['DirectoryPreview']>(
        path + '/preview',
        'POST',
        selection,
        csrf
      ),
  })
  const snapshot =
    review && !preview.isFetching && !preview.isError ? preview.data : undefined
  const apply = useMutation({
    mutationFn: (ticket: string) =>
      api<Schema['DirectoryApplied']>(
        path + '/apply',
        'POST',
        { ...selection, ticket },
        csrf
      ),
    onSuccess: async (result) => {
      toast.success(`已应用 ${result.applied} 项变更`)
      await client.invalidateQueries({ queryKey: ['organization'] })
      close()
    },
  })
  const busy = preview.isFetching || apply.isPending
  const count =
    snapshot?.changes.filter((row) => row.kind !== 'review').length ?? 0
  const reviews = (snapshot?.changes.length ?? 0) - count
  return (
    <DialogContent className='flex max-h-[85dvh] flex-col sm:max-w-2xl'>
      <DialogHeader>
        <DialogTitle>{picking ? '从通讯录选人' : '检查通讯录变更'}</DialogTitle>
        <DialogDescription>
          {picking
            ? `从 ${owner} 选择要加入「${tenant}」的成员。`
            : mode === 'selected'
              ? `核对「${tenant}」已开通成员在 ${owner} 的资料、部门和状态。`
              : `核对 ${owner} 的成员和部门变更，新成员将加入「${tenant}」。`}
        </DialogDescription>
      </DialogHeader>
      <div className='min-h-0 space-y-4 overflow-y-auto p-1'>
        {review && preview.isFetching && <LoadingState />}
        {picking && !review && (
          <CandidatePicker
            path={path}
            subjects={subjects}
            onChange={setSubjects}
            disabled={busy}
          />
        )}
        {snapshot && (
          <>
            <p role='status' className='text-sm'>
              已读取 {snapshot.people} 名成员、{snapshot.departments} 个部门。
              {count ? `待应用 ${count} 项` : '没有待应用的变更'}
              {reviews ? `，另有 ${reviews} 项待核对` : ''}。
            </p>
            <ul className='divide-y'>
              {snapshot.changes.map((row) => (
                <li
                  key={JSON.stringify([row.kind, row.key, row.detail])}
                  className='space-y-1 py-2'
                >
                  <div className='flex items-center gap-2'>
                    <Badge variant='outline'>{labels[row.kind]}</Badge>
                    <span className='font-medium'>{row.name}</span>
                  </div>
                  <p className='text-sm text-muted-foreground'>{row.detail}</p>
                  {!!row.add?.length && (
                    <p className='text-sm'>
                      加入部门{' '}
                      {row.add
                        .map((k) => snapshot.department_names[k])
                        .join('、')}
                    </p>
                  )}
                  {!!row.remove?.length && (
                    <p className='text-sm'>
                      移出部门{' '}
                      {row.remove
                        .map((k) => snapshot.department_names[k])
                        .join('、')}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          </>
        )}
        {review && preview.isError && (
          <RequestError
            error={preview.error}
            retry={picking ? () => void preview.refetch() : undefined}
          />
        )}
        {apply.isError && <RequestError error={apply.error} />}
      </div>
      <DialogFooter>
        <Button type='button' variant='outline' onClick={close}>
          关闭
        </Button>
        <Button
          variant={review ? 'outline' : 'default'}
          disabled={busy || (picking && !subjects.length)}
          onClick={() => {
            if (picking && (apply.isError || preview.isError)) setSubjects([])
            apply.reset()
            if (picking) setReview(!review)
            else void preview.refetch()
          }}
        >
          {picking ? (review ? '返回选人' : '预览变更') : '重新检查'}
        </Button>
        {snapshot && count > 0 && (
          <Button
            disabled={busy || apply.isError}
            onClick={() => apply.mutate(snapshot.ticket)}
          >
            {apply.isPending ? '正在应用…' : `应用 ${count} 项变更`}
          </Button>
        )}
      </DialogFooter>
    </DialogContent>
  )
}

function CandidatePicker({
  path,
  subjects,
  onChange,
  disabled,
}: {
  path: string
  subjects: string[]
  onChange: (next: string[]) => void
  disabled: boolean
}) {
  const [query, setQuery] = useState('')
  const [group, setGroup] = useState('all')
  const { user } = useOrganization()
  const directory = useQuery({
    queryKey: ['organization', path, user.id, 'candidates'],
    queryFn: () => api<Schema['DirectoryCandidates']>(path + '/candidates'),
    staleTime: 0,
  })
  if (directory.isPending) return <LoadingState />
  if (directory.isError)
    return (
      <RequestError
        error={directory.error}
        retry={() => void directory.refetch()}
      />
    )
  const { people, departments } = directory.data
  const term = query.trim().toLocaleLowerCase()
  const filtered = people.filter(
    (p) =>
      (group === 'all' || p.departments.includes(group.slice(2))) &&
      (!term || (p.name + ' ' + p.username).toLocaleLowerCase().includes(term))
  )
  return (
    <div className='space-y-3'>
      <div className='flex flex-wrap items-center gap-2'>
        <ListSearch
          aria-label='搜索姓名或账号'
          placeholder='搜索姓名或账号'
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <Select value={group} onValueChange={setGroup}>
          <SelectTrigger aria-label='筛选部门'>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value='all'>全部部门</SelectItem>
            {Object.entries(departments).map(([key, name]) => (
              <SelectItem key={key} value={'g:' + key}>
                {name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <p className='text-sm text-muted-foreground'>已选 {subjects.length} 人</p>
      <ul className='divide-y'>
        {filtered.map((person) => (
          <li key={person.subject}>
            <label className='flex cursor-pointer items-center gap-3 py-2'>
              <Checkbox
                aria-label={person.name + ' ' + person.username}
                disabled={
                  disabled ||
                  (!subjects.includes(person.subject) &&
                    subjects.length >= 1000)
                }
                checked={subjects.includes(person.subject)}
                onCheckedChange={(checked) =>
                  onChange(
                    checked
                      ? [...subjects, person.subject]
                      : subjects.filter((s) => s !== person.subject)
                  )
                }
              />
              <span>
                <span className='font-medium'>{person.name}</span>
                <span className='ml-2 text-sm text-muted-foreground'>
                  {person.username}
                </span>
                {person.departments.length > 0 && (
                  <span className='block text-sm text-muted-foreground'>
                    {person.departments.map((k) => departments[k]).join('、')}
                  </span>
                )}
              </span>
            </label>
          </li>
        ))}
      </ul>
      {!filtered.length && (
        <p className='text-sm text-muted-foreground'>
          {people.length ? '没有匹配的成员' : '没有待开通的成员'}
        </p>
      )}
    </div>
  )
}
