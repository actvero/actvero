import { z } from 'zod'
import type { Schema } from '@/lib/api'
import { departmentGrantSchema } from '@/features/departments/scope'

export type Policy = Schema['QuotaPolicyView']
export type QuotaRule = Policy['rules'][number]
export const timezones = [
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Tokyo',
  'Asia/Singapore',
  'UTC',
  'Europe/London',
  'Europe/Berlin',
  'America/New_York',
  'America/Los_Angeles',
]
const points = z
  .string()
  .regex(
    /^(0|[1-9][0-9]{0,17})(\.[0-9]{1,12})?$/,
    '填写非负积分，最多 12 位小数'
  )
const integer = (min: number, max: number) =>
  z
    .string()
    .refine(
      (v) => /^\d+$/.test(v) && Number(v) >= min && Number(v) <= max,
      `填写 ${min}–${max} 的整数`
    )
export const policySchema = z
  .object({
    name: z.string().trim().min(1, '填写策略名称').max(100, '最多 100 字'),
    is_default: z.boolean(),
    mode: z.enum(['limited', 'unlimited']),
    scope: z.object({
      audience: z.enum([
        'manual',
        'organization',
        'administrators',
        'selected',
      ]),
      member_ids: z.array(z.string()).max(1000),
      department_grants: z.array(departmentGrantSchema).max(100),
    }),
    rules: z
      .array(
        z.object({
          kind: z.literal('fixed_hours'),
          name: z.string().trim().max(100, '最多 100 字'),
          points: z.string(),
          hours: z.string(),
        })
      )
      .max(10),
  })
  .superRefine((v, ctx) => {
    if (
      v.scope.audience === 'selected' &&
      !v.scope.member_ids.length &&
      !v.scope.department_grants.length
    )
      ctx.addIssue({
        code: 'custom',
        path: ['scope', 'member_ids'],
        message: '请选择至少一个部门或成员',
      })
    if (v.mode === 'unlimited') return
    if (!v.rules.length)
      ctx.addIssue({
        code: 'custom',
        path: ['rules'],
        message: '至少添加一条额度规则',
      })
    const seen = new Set<string>()
    v.rules.forEach((r, index) => {
      if (!points.safeParse(r.points).success)
        ctx.addIssue({
          code: 'custom',
          path: ['rules', index, 'points'],
          message: '填写非负积分，最多 12 位小数',
        })
      const key = `hours-${Number(r.hours)}`
      if (seen.has(key))
        ctx.addIssue({
          code: 'custom',
          path: ['rules', index, 'points'],
          message: '这个周期已配置额度',
        })
      seen.add(key)
      if (
        r.kind === 'fixed_hours' &&
        !integer(1, 720).safeParse(r.hours).success
      )
        ctx.addIssue({
          code: 'custom',
          path: ['rules', index, 'hours'],
          message: '填写 1–720 小时',
        })
    })
  })
export type PolicyValues = z.infer<typeof policySchema>
export const newRule = (
  kind: QuotaRule['kind']
): PolicyValues['rules'][number] => ({
  kind,
  name: '',
  hours: '',
  points: '',
})
export function values(policy?: Policy, isDefault = false): PolicyValues {
  return {
    name: policy?.name ?? (isDefault ? '默认' : ''),
    is_default: policy?.is_default ?? isDefault,
    mode: policy?.mode ?? 'limited',
    scope: {
      audience:
        policy?.scope?.audience ??
        ((policy?.is_default ?? isDefault) ? 'organization' : 'manual'),
      member_ids: policy?.scope?.member_ids ?? [],
      department_grants: (policy?.scope?.department_grants ?? []).map((g) => ({
        department_id: g.department_id,
        include_descendants: !!g.include_descendants,
      })),
    },
    rules: policy
      ? policy.rules.map((r) => ({
          ...newRule(r.kind),
          name: r.name ?? '',
          points: r.points,
          hours: String(r.hours),
        }))
      : [newRule('fixed_hours')],
  }
}
export function policyInput(v: PolicyValues): Schema['QuotaPolicyInput'] {
  return {
    name: v.name,
    is_default: v.is_default,
    scope:
      v.scope.audience === 'selected'
        ? v.scope
        : { audience: v.scope.audience, member_ids: [], department_grants: [] },
    mode: v.mode,
    rules:
      v.mode === 'unlimited'
        ? []
        : v.rules.map((r) => ({
            kind: r.kind,
            name: r.name.trim(),
            hours: Number(r.hours),
            points: r.points,
          })),
  }
}
export function ruleLabel(r: QuotaRule) {
  const duration = r.hours === 168 ? '7 天' : `${r.hours} 小时`
  return `${r.name ? r.name + ' · ' : ''}${duration} ${r.points} 积分`
}

export function scopeLabel(policy: Policy) {
  const scope = policy.scope
  if (scope?.audience === 'selected')
    return `指定范围 · ${scope.department_grants?.length ?? 0} 个部门、${scope.member_ids?.length ?? 0} 名成员`
  if (scope?.audience === 'administrators') return '仅管理员'
  if (scope?.audience === 'organization' || (!scope && policy.is_default))
    return '组织全员'
  return '手动分配'
}
