import { Plug } from 'lucide-react'
import { Avatar, AvatarImage, AvatarFallback } from '@/components/ui/avatar'
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
} from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'
import { useReturnFocus } from './shared'

export function ServiceIcon({
  name,
  icon,
  size = 'sm',
}: {
  name: string
  icon?: string
  size?: 'sm' | 'md'
}) {
  return (
    <Avatar size={size}>
      <AvatarImage src={icon || undefined} alt={name} />
      <AvatarFallback>
        <Plug className='size-4' />
      </AvatarFallback>
    </Avatar>
  )
}
export function ConnectorPreview({
  name,
  description,
  icon,
  examples,
  close,
}: {
  name: string
  description: string
  icon?: string
  examples: string[]
  close: () => void
}) {
  const restore = useReturnFocus()
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v) close()
      }}
    >
      <DialogContent
        className='max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg'
        onCloseAutoFocus={restore}
      >
        <DialogHeader>
          <DialogTitle>连接器预览</DialogTitle>
          <DialogDescription>列表和详情共用同一份简介。</DialogDescription>
        </DialogHeader>
        <Card>
          <CardHeader>
            <div className='flex items-center gap-3'>
              <ServiceIcon name={name} icon={icon} />
              <CardTitle className='min-w-0 break-words'>{name}</CardTitle>
            </div>
            <CardDescription className='break-words whitespace-pre-wrap'>
              {description || '暂无简介'}
            </CardDescription>
          </CardHeader>
          {examples.length > 0 && (
            <CardContent className='flex flex-col gap-3'>
              <p className='text-sm font-medium'>使用示例</p>
              {examples.map((e, i) => (
                <p className='text-sm break-words' key={i}>
                  {e}
                </p>
              ))}
            </CardContent>
          )}
        </Card>
      </DialogContent>
    </Dialog>
  )
}
