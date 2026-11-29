import { createFileRoute } from '@tanstack/react-router'
import { EnterpriseLoginPage } from '@/features/platform/enterprise-login-page'

export const Route = createFileRoute('/platform/settings/identity')({
  component: EnterpriseLoginPage,
})
