import { createFileRoute } from '@tanstack/react-router'
import { EnterpriseLoginPage } from '@/features/platform/enterprise-login-page'

export const Route = createFileRoute('/_authenticated/system/identity')({
  component: EnterpriseLoginPage,
})
