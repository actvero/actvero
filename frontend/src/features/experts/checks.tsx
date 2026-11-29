import type { Schema } from '@/lib/api'
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert'

const dependencyLabels = {
  available: '版本有效',
  unavailable: '不可用',
  version_conflict: '依赖需要检查',
  unverified: '能力定义尚未核实',
}

export function Checks({ check }: { check: Schema['ExpertCheck'] }) {
  const issues = check.dependencies.filter(
    (d) =>
      d.status !== 'available' || d.missing_members > 0 || d.update_available
  )
  return (
    <div className='flex flex-col gap-3'>
      {check.instruction_missing && (
        <Alert>
          <AlertTitle>填写工作指令后可以发布</AlertTitle>
        </Alert>
      )}
      {issues.map((d) => (
        <Alert key={d.kind + d.key}>
          <AlertTitle>
            {d.label} · {d.required ? '必需' : '可选'}
          </AlertTitle>
          <AlertDescription>
            {d.status !== 'available' && (
              <span>
                {d.kind === 'connectors' && d.status === 'version_conflict'
                  ? '能力定义、提示词内容或开放范围已变化，请确认连接器目录并检查依赖。'
                  : `${dependencyLabels[d.status]}。请重新选择有效能力。`}
              </span>
            )}
            {d.update_available && d.status === 'available' && (
              <span>
                有新版。当前锁定 v{d.locked_version}{' '}
                仍可使用，更新需要主动确认。
              </span>
            )}
            {d.missing_members > 0 && (
              <span>{d.missing_members} 位所选成员没有此能力的使用权限。</span>
            )}
          </AlertDescription>
        </Alert>
      ))}
    </div>
  )
}
