import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api, ApiError, type Schema } from '@/lib/api'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { MemberPicker } from '@/components/member-picker'
import { LoadingState, RequestError } from '@/components/request-state'
import { useOrganization } from '@/features/auth/session'
import type { Department } from './data'

type DialogProps = { department: Department; close: () => void }

export function AddDepartmentMembers({ department, close }: DialogProps) {
  const { organization, csrf } = useOrganization()
  const client = useQueryClient()
  const [ids, setIds] = useState<string[]>([])
  const add = useMutation({
    mutationFn: () =>
      api<Schema['DepartmentMembersAdded']>(
        `/enterprises/${organization.tenant_id}/departments/${department.id}/members`,
        'POST',
        { member_ids: ids },
        csrf
      ),
    onSuccess: async ({ added }) => {
      await client.invalidateQueries({
        queryKey: ['organization', organization.tenant_id],
      })
      toast.success(added ? `已添加 ${added} 名成员` : '所选成员已在此部门')
      close()
    },
  })
  return (
    <Dialog open onOpenChange={(open) => !open && !add.isPending && close()}>
      <DialogContent className='max-h-[90dvh] overflow-y-auto'>
        <DialogHeader>
          <DialogTitle>添加成员到{department.name}</DialogTitle>
          <DialogDescription className='sr-only'>
            选择要添加的组织成员。
          </DialogDescription>
        </DialogHeader>
        <MemberPicker
          selectionLabel='选择部门成员'
          value={ids}
          onChange={setIds}
          includeAdministrators
          continuousScroll
          disabled={add.isPending}
        />
        {add.isError && <RequestError error={add.error} />}
        <DialogFooter>
          <Button variant='outline' disabled={add.isPending} onClick={close}>
            取消
          </Button>
          <Button
            disabled={!ids.length || add.isPending}
            onClick={() => add.mutate()}
          >
            {add.isPending ? '添加中…' : '添加'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function RemoveDepartmentMember({
  department,
  member,
  close,
}: DialogProps & { member: Schema['MemberView'] }) {
  const { organization, user, csrf } = useOrganization()
  const client = useQueryClient()
  const path = `/enterprises/${organization.tenant_id}/members/${member.id}/departments`
  const assignment = useQuery({
    queryKey: ['organization', organization.tenant_id, user.id, path],
    queryFn: ({ signal }) =>
      api<Schema['MemberDepartments']>(
        path,
        'GET',
        undefined,
        undefined,
        signal
      ),
  })
  const current = assignment.data
  const remove = useMutation({
    mutationFn: async () => {
      if (!current?.department_ids?.includes(department.id)) return
      await api<Schema['MemberDepartments']>(
        path,
        'PUT',
        {
          version: current.version,
          department_ids: current.department_ids.filter(
            (id) => id !== department.id
          ),
        },
        csrf
      )
    },
    onSuccess: async () => {
      await client.invalidateQueries({
        queryKey: ['organization', organization.tenant_id],
      })
      toast.success('已从部门移除')
      close()
    },
    onError: async (error) => {
      if (error instanceof ApiError && error.status === 409)
        await assignment.refetch()
    },
  })
  return (
    <ConfirmDialog
      open
      title='从部门移除'
      desc={`将“${member.name}”从“${department.name}”移除？成员将失去仅通过此部门获得的授权。`}
      destructive
      confirmText='移除'
      cancelBtnText='取消'
      isLoading={remove.isPending}
      disabled={!assignment.isSuccess}
      onOpenChange={(open) => !open && !remove.isPending && close()}
      handleConfirm={() => remove.mutate()}
    >
      {assignment.isPending && <LoadingState />}
      {assignment.isError && (
        <RequestError
          error={assignment.error}
          retry={() => void assignment.refetch()}
        />
      )}
      {remove.isError && <RequestError error={remove.error} />}
    </ConfirmDialog>
  )
}
