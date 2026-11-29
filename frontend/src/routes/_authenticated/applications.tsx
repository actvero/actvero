import { createFileRoute } from '@tanstack/react-router'
import { OrganizationApplications } from '@/features/applications/page'
import { AccessGate } from '@/features/auth/gate'

export const Route = createFileRoute('/_authenticated/applications')({
  component: function ApplicationsRoute() {
    return (
      <AccessGate admin>
        <OrganizationApplications />
      </AccessGate>
    )
  },
})
