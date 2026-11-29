import { createFileRoute } from '@tanstack/react-router'
import { LocalLoginPage } from '@/features/auth/local-login'

export const Route = createFileRoute('/local-login')({
  component: LocalLoginPage,
})
