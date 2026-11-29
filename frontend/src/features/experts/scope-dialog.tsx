import { useState } from 'react'
import { z } from 'zod'
import { useForm, useWatch } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { MemberPicker } from '@/components/member-picker'
import { LoadingState, RequestError } from '@/components/request-state'
import { SearchSelect } from '@/components/search-select'
import { departmentGrantSchema } from '@/features/departments/scope'
import { Checks } from './checks'
import {
  scopeLabels,
  useExperts,
  type Expert,
  type ExpertSummary,
} from './shared'

export function ExpertScopeDialog({
  expert,
  close,
  saved,
  returnFocus,
}: {
  expert: Expert | ExpertSummary
  close: () => void
  saved: (expert: Expert) => void
  returnFocus: () => void
}) {
  const { key } = useExperts()
  const [saving, setSaving] = useState(false)
  const detail = 'content' in expert ? expert : undefined
  const query = useQuery({
    queryKey: [...key, 'detail', expert.id],
    queryFn: ({ signal }) =>
      api<Expert>(`/experts/${expert.id}`, 'GET', undefined, undefined, signal),
    enabled: !detail,
    refetchOnWindowFocus: false,
  })
  const current =
    detail ??
    (query.isFetchedAfterMount && !query.isError ? query.data : undefined)
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) close()
      }}
    >
      <DialogContent
        className='max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl'
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          returnFocus()
        }}
      >
        <DialogHeader>
          <DialogTitle>{expert.name} · 使用范围</DialogTitle>
          <DialogDescription>
            {expert.current_release
              ? '保存后立即应用于当前发布版本。'
              : '下次发布时将应用此范围。'}
            成员还需具备所引用能力的使用权限。
          </DialogDescription>
        </DialogHeader>
        {current ? (
          <ScopeForm
            expert={current}
            saved={saved}
            close={close}
            onSavingChange={setSaving}
          />
        ) : query.isError ? (
          <RequestError
            error={query.error}
            retry={() => void query.refetch()}
          />
        ) : (
          <LoadingState />
        )}
      </DialogContent>
    </Dialog>
  )
}

function ScopeForm({
  expert: initialExpert,
  saved,
  close,
  onSavingChange,
}: {
  expert: Expert
  saved: (e: Expert) => void
  close: () => void
  onSavingChange: (saving: boolean) => void
}) {
  const [expert] = useState(initialExpert)
  const { csrf } = useExperts()
  const [error, setError] = useState<unknown>()
  const form = useForm({
    resolver: zodResolver(
      z
        .object({
          audience: z.enum(['administrators', 'selected', 'organization']),
          member_ids: z.array(z.string()),
          department_grants: z.array(departmentGrantSchema).max(100),
        })
        .refine(
          (v) =>
            v.audience !== 'selected' ||
            v.member_ids.length > 0 ||
            v.department_grants.length > 0,
          {
            path: ['member_ids'],
            message: '请选择至少一个部门或成员',
          }
        )
    ),
    defaultValues: {
      audience: expert.audience,
      member_ids: expert.member_ids,
      department_grants: expert.department_grants ?? [],
    },
  })
  const [audience, departmentGrants] = useWatch({
    control: form.control,
    name: ['audience', 'department_grants'],
  })
  const busy = form.formState.isSubmitting
  return (
    <Form {...form}>
      <form
        className='flex max-w-3xl flex-col gap-5'
        onSubmit={form.handleSubmit(async (values) => {
          setError(undefined)
          onSavingChange(true)
          try {
            const result = await api<Expert>(
              `/experts/${expert.id}/scope`,
              'PUT',
              {
                ...values,
                member_ids:
                  values.audience === 'selected' ? values.member_ids : [],
                department_grants:
                  values.audience === 'selected'
                    ? values.department_grants
                    : [],
                revision: expert.revision,
              },
              csrf
            )
            saved(result)
            toast.success('使用范围已保存')
          } catch (e) {
            setError(e)
          } finally {
            onSavingChange(false)
          }
        })}
      >
        <FormField
          control={form.control}
          name='audience'
          render={({ field }) => (
            <FormItem>
              <FormLabel>谁可以使用这位专家</FormLabel>
              <FormControl>
                <SearchSelect
                  value={field.value}
                  onValueChange={field.onChange}
                  disabled={busy}
                  items={Object.entries(scopeLabels).map(([value, label]) => ({
                    value,
                    label,
                  }))}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        {audience === 'selected' && (
          <FormField
            control={form.control}
            name='member_ids'
            render={({ field }) => (
              <FormItem>
                <FormLabel>授权对象</FormLabel>
                <FormControl>
                  <MemberPicker
                    departmentScope={{
                      value: departmentGrants ?? [],
                      onChange: (value) =>
                        form.setValue('department_grants', value, {
                          shouldDirty: true,
                          shouldValidate: true,
                        }),
                    }}
                    includeAdministrators
                    value={field.value}
                    onChange={field.onChange}
                    disabled={busy}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        )}
        <Checks check={expert.check} />
        {error != null && <RequestError error={error} />}
        <DialogFooter>
          <Button
            type='button'
            variant='outline'
            disabled={busy}
            onClick={close}
          >
            取消
          </Button>
          <Button disabled={busy}>{busy ? '保存中…' : '保存范围'}</Button>
        </DialogFooter>
      </form>
    </Form>
  )
}
