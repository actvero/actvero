import { useState, type ReactElement } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Archive,
  Layers,
  MoreHorizontal,
  Pencil,
  UserRoundMinus,
  UserRoundPlus,
  RotateCcw,
  Users,
} from 'lucide-react'
import { api, type Schema } from '@/lib/api'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Empty, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { Separator } from '@/components/ui/separator'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { LoadingState, RequestError } from '@/components/request-state'
import { UserAvatar } from '@/components/user-avatar'
import { useOrganization } from '@/features/auth/session'
import { roleName } from '@/features/members/labels'
import type { Department } from './data'
import { ListPager } from './list-pager'
import { MemberDepartmentEditor } from './member-editor'
import { AddDepartmentMembers, RemoveDepartmentMember } from './roster-dialogs'

function Hint({ label, children }: { label: string; children: ReactElement }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

export function DepartmentDetail({
  department,
  parentPath,
  childrenCount,
  edit,
  archive,
}: {
  department: Department
  parentPath?: string
  childrenCount: number
  edit: () => void
  archive: () => void
}) {
  const { organization, user } = useOrganization()
  const [page, setPage] = useState(1)
  const [member, setMember] = useState<Schema['MemberView']>()
  const [adding, setAdding] = useState(false)
  const [removing, setRemoving] = useState<Schema['MemberView']>()
  const editLabel = department.archived ? '恢复部门' : '编辑部门'
  const path = `/enterprises/${organization.tenant_id}/departments/${department.id}/members?page=${page}`
  const query = useQuery({
    queryKey: ['organization', organization.tenant_id, user.id, path],
    queryFn: ({ signal }) =>
      api<Schema['DepartmentMemberPage']>(
        path,
        'GET',
        undefined,
        undefined,
        signal
      ),
    enabled: !department.archived,
  })

  const lastPage =
    query.data &&
    Math.max(1, Math.ceil(query.data.total / (query.data.page_size ?? 20)))
  if (lastPage && page > lastPage) setPage(lastPage)

  return (
    <section className='flex min-w-0 flex-col gap-5'>
      <div className='flex flex-col gap-3'>
        {parentPath && (
          <div className='text-sm break-words text-muted-foreground'>
            {parentPath} / {department.name}
          </div>
        )}
        <div className='flex flex-wrap items-center justify-between gap-3'>
          <div className='flex min-w-0 flex-wrap items-center gap-2'>
            <h2 className='text-2xl font-semibold tracking-tight break-words'>
              {department.name}
            </h2>
            {department.archived ? (
              <Badge variant='outline'>已归档</Badge>
            ) : (
              <div className='flex items-center gap-3 text-sm text-muted-foreground tabular-nums'>
                {query.data && (
                  <Hint label='直属成员'>
                    <span className='inline-flex items-center gap-1'>
                      <Users className='size-4' aria-hidden='true' />
                      <span className='sr-only'>直属成员 </span>
                      {query.data.total}
                    </span>
                  </Hint>
                )}
                <Hint label='下级部门'>
                  <span className='inline-flex items-center gap-1'>
                    <Layers className='size-4' aria-hidden='true' />
                    <span className='sr-only'>下级部门 </span>
                    {childrenCount}
                  </span>
                </Hint>
              </div>
            )}
          </div>
          <div className='flex items-center gap-1'>
            <Hint label={editLabel}>
              <Button
                variant='ghost'
                size='icon-sm'
                aria-label={editLabel}
                onClick={edit}
              >
                {department.archived ? <RotateCcw /> : <Pencil />}
              </Button>
            </Hint>
            {!department.archived && (
              <Hint label='添加成员'>
                <Button
                  variant='ghost'
                  size='icon-sm'
                  aria-label='添加成员'
                  onClick={() => setAdding(true)}
                >
                  <UserRoundPlus />
                </Button>
              </Hint>
            )}
            {!department.archived && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant='ghost'
                    size='icon-sm'
                    aria-label='更多部门操作'
                  >
                    <MoreHorizontal />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align='end'>
                  <DropdownMenuGroup>
                    <DropdownMenuItem variant='destructive' onSelect={archive}>
                      <Archive /> 归档部门
                    </DropdownMenuItem>
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>
      </div>
      {!department.archived && (
        <>
          <Separator />
          {query.isPending ? (
            <LoadingState />
          ) : query.isError ? (
            <RequestError
              error={query.error}
              retry={() => void query.refetch()}
            />
          ) : (
            <>
              {query.data.items.length > 0 ? (
                <div className='overflow-hidden rounded-lg border'>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>成员</TableHead>
                        <TableHead>角色</TableHead>
                        <TableHead className='w-10'>
                          <span className='sr-only'>成员操作</span>
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {query.data.items.map(({ member: row }) => (
                        <TableRow key={row.id}>
                          <TableCell>
                            <Button
                              variant='ghost'
                              size='sm'
                              className='h-auto max-w-full justify-start text-start whitespace-normal'
                              onClick={() => setMember(row)}
                            >
                              <UserAvatar user={row} />
                              <span className='break-words'>{row.name}</span>
                            </Button>
                            {row.status === 'paused' && (
                              <Badge variant='outline'>已暂停</Badge>
                            )}
                          </TableCell>
                          <TableCell>{roleName(row.role)}</TableCell>
                          <TableCell className='text-end'>
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button
                                  variant='ghost'
                                  size='icon-sm'
                                  aria-label={`${row.name}的更多操作`}
                                >
                                  <MoreHorizontal />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align='end'>
                                <DropdownMenuGroup>
                                  <DropdownMenuItem
                                    onSelect={() => setMember(row)}
                                  >
                                    <Pencil />
                                    设置所属部门
                                  </DropdownMenuItem>
                                  <DropdownMenuItem
                                    variant='destructive'
                                    onSelect={() => setRemoving(row)}
                                  >
                                    <UserRoundMinus />
                                    从部门移除
                                  </DropdownMenuItem>
                                </DropdownMenuGroup>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              ) : (
                <Empty className='py-8'>
                  <EmptyHeader>
                    <EmptyTitle>暂无直属成员</EmptyTitle>
                  </EmptyHeader>
                </Empty>
              )}
              <ListPager
                page={page}
                total={query.data.total}
                onChange={setPage}
              />
            </>
          )}
        </>
      )}
      {adding && (
        <AddDepartmentMembers
          department={department}
          close={() => setAdding(false)}
        />
      )}
      {removing && (
        <RemoveDepartmentMember
          department={department}
          member={removing}
          close={() => setRemoving(undefined)}
        />
      )}
      {member && (
        <MemberDepartmentEditor
          member={member}
          close={() => setMember(undefined)}
        />
      )}
    </section>
  )
}
