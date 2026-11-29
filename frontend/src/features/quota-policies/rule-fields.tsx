import { useFieldArray, useFormContext } from 'react-hook-form'
import { Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { newRule, type PolicyValues } from './policy-form'

export function RuleFields({ disabled }: { disabled: boolean }) {
  const form = useFormContext<PolicyValues>()
  const { fields, append, remove } = useFieldArray({
    control: form.control,
    name: 'rules',
  })
  return (
    <section className='flex min-w-0 flex-col gap-4' aria-label='周期额度'>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <h2 className='font-semibold'>周期额度</h2>
        <div className='flex flex-wrap gap-2'>
          <Button
            type='button'
            variant='outline'
            size='sm'
            disabled={disabled || fields.length >= 10}
            onClick={() => append(newRule('fixed_hours'))}
          >
            <Plus />
            小时额度
          </Button>
          <Button
            type='button'
            variant='outline'
            size='sm'
            disabled={
              disabled ||
              fields.length >= 10 ||
              form.getValues('rules').some((r) => Number(r.hours) === 168)
            }
            onClick={() => append({ ...newRule('fixed_hours'), hours: '168' })}
          >
            <Plus />7 天额度
          </Button>
        </div>
      </div>
      <p className='text-sm text-muted-foreground'>
        每个周期从首次获准调用时起算。到期后的下一次获准调用开始新周期，7
        天按连续 168 小时计算。
      </p>
      {fields.map((r, i) => (
        <Card key={r.id} density='compact'>
          <CardHeader layout='row'>
            <CardTitle size='body'>周期额度</CardTitle>
            <Button
              className='ml-auto'
              type='button'
              variant='ghost'
              size='icon'
              aria-label={`删除第 ${i + 1} 条额度规则`}
              disabled={disabled || fields.length === 1}
              onClick={() => remove(i)}
            >
              <Trash2 />
            </Button>
          </CardHeader>
          <CardContent className='flex flex-col gap-4'>
            <div className='grid gap-4 sm:grid-cols-3'>
              <FormField
                control={form.control}
                name={`rules.${i}.name`}
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>额度名称</FormLabel>
                    <FormControl>
                      <Input
                        {...field}
                        maxLength={100}
                        placeholder='默认按时长显示'
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              {r.kind === 'fixed_hours' && (
                <FormField
                  control={form.control}
                  name={`rules.${i}.hours`}
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>时长（小时）</FormLabel>
                      <FormControl>
                        <Input
                          {...field}
                          inputMode='numeric'
                          placeholder='填写小时数'
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              )}
              <FormField
                control={form.control}
                name={`rules.${i}.points`}
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>积分上限</FormLabel>
                    <FormControl>
                      <Input
                        {...field}
                        inputMode='decimal'
                        placeholder='填写积分'
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
          </CardContent>
        </Card>
      ))}
    </section>
  )
}
