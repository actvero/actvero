from collections.abc import Sequence
from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.departments.access import DepartmentAccess, load_access
from app.modules.members.models import Membership
from app.modules.quota.models import QuotaAssignment, QuotaPolicy
from app.modules.quota.schemas import MatchSource, QuotaPolicyScope


def policy_scope(policy: QuotaPolicy) -> QuotaPolicyScope:
    if policy.scope is None:
        return QuotaPolicyScope(audience="organization" if policy.is_default else "manual")
    return QuotaPolicyScope.model_validate(policy.scope)


@dataclass(frozen=True)
class Match:
    policies: list[QuotaPolicy]
    source: MatchSource
    assignment: QuotaAssignment | None
    assigned: QuotaPolicy | None


def covers(scope: QuotaPolicyScope, member: Membership, departments: DepartmentAccess) -> bool:
    return (
        scope.audience == "organization"
        or (scope.audience == "administrators" and member.role == "administrator")
        or (
            scope.audience == "selected"
            and (member.id in scope.member_ids or departments.matches(scope.department_grants))
        )
    )


async def current_policies(
    db: AsyncSession, tenant_id: UUID, member: Membership | None = None
) -> Sequence[QuotaPolicy]:
    query = select(QuotaPolicy).where(
        QuotaPolicy.tenant_id == tenant_id, QuotaPolicy.archived.is_(False)
    )
    if member is not None:
        # Keep unrelated manual templates and other members' lists out of the admission path.
        audience = QuotaPolicy.scope["audience"].astext
        query = query.where(
            or_(
                QuotaPolicy.is_default.is_(True),
                QuotaPolicy.id.in_(
                    select(QuotaAssignment.policy_id).where(
                        QuotaAssignment.member_id == member.id,
                        QuotaAssignment.tenant_id == tenant_id,
                    )
                ),
                audience.in_(
                    ("organization", "administrators")
                    if member.role == "administrator"
                    else ("organization",)
                ),
                QuotaPolicy.scope.contains({"member_ids": [str(member.id)]}),
                func.jsonb_array_length(QuotaPolicy.scope["department_grants"]) > 0,
            )
        )
    return (await db.scalars(query.order_by(QuotaPolicy.created_at, QuotaPolicy.id))).all()


async def resolve_members(
    db: AsyncSession,
    tenant_id: UUID,
    members: Sequence[Membership],
    policies: Sequence[QuotaPolicy],
) -> dict[UUID, Match]:
    if not members:
        return {}
    scopes = {policy.id: policy_scope(policy) for policy in policies}
    by_id = {policy.id: policy for policy in policies}
    default = next((policy for policy in policies if policy.is_default), None)
    automatic = [
        policy
        for policy in policies
        if not policy.is_default and scopes[policy.id].audience != "manual"
    ]
    ids = [member.id for member in members]
    assignments = {
        row.member_id: row
        for row in await db.scalars(
            select(QuotaAssignment).where(
                QuotaAssignment.tenant_id == tenant_id, QuotaAssignment.member_id.in_(ids)
            )
        )
    }
    access = (
        await load_access(db, tenant_id, ids)
        if any(s.department_grants for s in scopes.values())
        else {}
    )
    matches = {}
    for member in members:
        departments = access.get(member.id, DepartmentAccess())
        assignment = assignments.get(member.id)
        assigned = by_id.get(assignment.policy_id) if assignment and assignment.policy_id else None
        if assigned and (
            scopes[assigned.id].audience == "manual"
            or covers(scopes[assigned.id], member, departments)
        ):
            matches[member.id] = Match([assigned], "assigned", assignment, assigned)
            continue
        candidates = [p for p in automatic if covers(scopes[p.id], member, departments)]
        if candidates:
            matches[member.id] = Match(candidates, "scope", assignment, assigned)
        elif default and covers(scopes[default.id], member, departments):
            matches[member.id] = Match([default], "default", assignment, assigned)
        else:
            matches[member.id] = Match([], "none", assignment, assigned)
    return matches


async def matching_policies(
    db: AsyncSession, tenant_id: UUID, member_id: UUID
) -> list[QuotaPolicy]:
    member = await db.scalar(
        select(Membership).where(
            Membership.id == member_id,
            Membership.tenant_id == tenant_id,
            Membership.status == "active",
        )
    )
    if member is None:
        return []
    matches = await resolve_members(
        db, tenant_id, [member], await current_policies(db, tenant_id, member)
    )
    return matches[member.id].policies
