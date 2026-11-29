import { useEffect, useImperativeHandle, useState, type Ref } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { LoadingState, RequestError } from '@/components/request-state'
import { useOrganization } from '@/features/auth/session'
import { gateway, useGateway, type Channel, type Mapping } from './api'

type Edit = { row: Mapping; associated: boolean; upstream: string }
export type MappingDraftHandle = {
  read: () => { name: string; save: () => Promise<void> }[]
}
export type MappingControls = {
  draftRef: Ref<MappingDraftHandle>
  onDirtyChange: (value: boolean) => void
}

export function ModelMappings({
  model,
  draftRef,
  onDirtyChange,
}: { model: string } & MappingControls) {
  const { csrf, organization } = useOrganization()
  const client = useQueryClient()
  const path = '/mappings?model_name=' + encodeURIComponent(model)
  const query = useGateway<Mapping[]>(path)
  const [changes, setChanges] = useState<Record<number, Edit>>({})
  const dirty = Object.keys(changes).length > 0
  useEffect(() => {
    onDirtyChange(dirty)
  }, [dirty, onDirtyChange])
  function discard(id: number) {
    setChanges((previous) => {
      const next = { ...previous }
      delete next[id]
      return next
    })
  }
  function edit(row: Mapping, associated: boolean, upstream: string) {
    const id = row.channel.id
    const baseline = changes[id]?.row ?? row
    if (
      associated === baseline.associated &&
      (!associated || upstream === baseline.upstream_id)
    ) {
      discard(id)
    } else {
      setChanges((previous) => ({
        ...previous,
        [id]: { row: baseline, associated, upstream },
      }))
    }
  }
  useImperativeHandle(draftRef, () => ({
    read: () =>
      Object.values(changes).map(({ row, associated, upstream }) => {
        const id = row.channel.id
        const upstreamId = associated ? upstream.trim() : row.upstream_id
        if (!upstreamId || upstreamId.length > 200)
          throw new Error('请核对渠道“' + row.channel.name + '”的上游模型 ID。')
        return {
          name: row.channel.name,
          save: async () => {
            const channel = await gateway<Channel>(
              '/mappings',
              'PUT',
              {
                channel_id: id,
                model_name: model,
                upstream_id: upstreamId,
                revision: row.channel.revision,
                remove: !associated,
              },
              csrf
            )
            client.setQueryData<Mapping[]>(
              ['model-gateway', organization.tenant_id, path],
              (rows) =>
                rows?.map((item) =>
                  item.channel.id === id
                    ? {
                        channel,
                        associated,
                        upstream_id: associated ? upstreamId : model,
                      }
                    : item
                )
            )
            discard(id)
          },
        }
      }),
  }))
  if (query.isPending) return <LoadingState />
  if (query.error)
    return (
      <RequestError error={query.error} retry={() => void query.refetch()} />
    )
  if (!query.data.length)
    return (
      <p className='p-4 text-sm text-muted-foreground'>
        还没有渠道，请先在渠道页面添加供应商连接。
      </p>
    )
  return (
    <section className='space-y-3 p-4' aria-label='渠道映射'>
      <h3 className='font-medium'>渠道映射</h3>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>关联渠道</TableHead>
            <TableHead>分组</TableHead>
            <TableHead>上游模型 ID</TableHead>
            <TableHead>
              <span className='sr-only'>操作</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {query.data.map((row) => {
            const change = changes[row.channel.id]
            const associated = change?.associated ?? row.associated
            const upstream = change?.upstream ?? row.upstream_id
            return (
              <TableRow key={row.channel.id}>
                <TableCell>
                  <label className='flex items-center gap-2'>
                    <Checkbox
                      checked={associated}
                      onCheckedChange={(v) => edit(row, v === true, upstream)}
                    />
                    {row.channel.name}
                  </label>
                </TableCell>
                <TableCell>{row.channel.group}</TableCell>
                <TableCell>
                  {associated ? (
                    <Input
                      aria-label={row.channel.name + '上游模型 ID'}
                      value={upstream}
                      maxLength={200}
                      onChange={(e) => edit(row, true, e.target.value)}
                    />
                  ) : (
                    '—'
                  )}
                </TableCell>
                <TableCell>
                  {change && (
                    <Button
                      variant='ghost'
                      size='sm'
                      onClick={() => {
                        discard(row.channel.id)
                        void query.refetch()
                      }}
                    >
                      撤销修改
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
    </section>
  )
}
