"""Compare the remote organization with local, source-owned departments and memberships."""

import hashlib
import json
from collections import defaultdict
from dataclasses import dataclass
from functools import partial
from graphlib import CycleError, TopologicalSorter
from typing import Literal
from uuid import UUID, uuid5

from fastapi import HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import String, and_, any_, bindparam, delete, or_, select
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.auth.casdoor_directory import Directory
from app.modules.auth.enterprise_oidc import EnterpriseConfig
from app.modules.auth.enterprise_router import provision
from app.modules.auth.local import LocalIdentity
from app.modules.auth.local_models import EnterpriseIdentity, LocalAccount
from app.modules.auth.service import now
from app.modules.departments.models import Department, DepartmentMember
from app.modules.members.models import Membership
from app.modules.users.models import LoginIdentity, User


class DirectoryChange(BaseModel):
    kind: Literal[
        "department_create",
        "department_update",
        "member_add",
        "member_update",
        "member_pause",
        "review",
    ]
    key: str
    name: str
    detail: str
    parent: str | None = None
    add: list[str] = Field(default_factory=list)
    remove: list[str] = Field(default_factory=list)
    rename: bool = False
    version: int | None = None


class SyncPlan(BaseModel):
    changes: list[DirectoryChange]
    department_names: dict[str, str]
    people: int
    departments: int

    def fingerprint(self) -> str:
        return hashlib.sha256(
            json.dumps(self.model_dump(), sort_keys=True, ensure_ascii=False).encode()
        ).hexdigest()


def directory_scope(issuer: str, owner: str) -> str:
    return hashlib.sha256(json.dumps([issuer, owner]).encode()).hexdigest()


def department_id(tenant: UUID, scope: str, key: str) -> UUID:
    return uuid5(tenant, scope + ":" + key)


def department_changes(
    tenant: UUID,
    scope: str,
    source: Directory,
    rows: list[Department],
    required: set[str],
    *,
    review_missing: bool,
) -> tuple[list[DirectoryChange], dict[str, str]]:
    owned = {d.directory_key: d for d in rows if d.directory_scope == scope and d.directory_key}
    names = {key: d.name for key, d in owned.items()}
    names.update({key: g.name for key, g in source.groups.items()})
    # Validate the final sibling names, including local departments that the directory does not own.
    siblings = {
        (d.parent_id, d.name)
        for d in rows
        if not d.archived and not (d.directory_scope == scope and d.directory_key in required)
    }
    changes = []
    graph = {
        k: [g.parent] if g.parent else [] for k, g in sorted(source.groups.items()) if k in required
    }
    try:
        ordered = list(TopologicalSorter(graph).static_order())
    except CycleError:
        raise HTTPException(422, "Casdoor 部门包含循环层级") from None
    for key in ordered:
        if key not in source.groups:
            raise HTTPException(422, "Casdoor 部门的上级不在返回的目录中")
        group = source.groups[key]
        row = owned.get(key)
        parent = department_id(tenant, scope, group.parent) if group.parent else None
        if row and row.archived:
            raise HTTPException(409, f"同步部门「{row.name}」已在本地归档，请先核对")
        if (parent, group.name) in siblings:
            raise HTTPException(409, f"同一上级下已有「{group.name}」，请先核对同名部门")
        siblings.add((parent, group.name))
        if not row or row.name != group.name or row.parent_id != parent:
            changes.append(
                DirectoryChange(
                    kind="department_update" if row else "department_create",
                    key=key,
                    name=group.name,
                    detail=(f"原名称：{row.name}；" if row else "")
                    + ("上级：" + names[group.parent] if group.parent else "顶级部门"),
                    parent=group.parent,
                    version=row.version if row else None,
                )
            )
    for key, row in sorted(owned.items()):
        if review_missing and key not in source.groups and not row.archived:
            changes.append(
                DirectoryChange(
                    kind="review",
                    key=key,
                    name=row.name,
                    detail="上游已移除或停用此部门，保留本地部门供核对",
                )
            )
    return changes, names


@dataclass
class DirectoryAccount:
    member: Membership | None
    enabled: bool
    temporary: bool
    name: str | None
    name_managed_locally: bool
    passwordless: bool


async def directory_accounts(
    db: AsyncSession,
    identity: LocalIdentity,
    config: EnterpriseConfig,
    owner: str,
    source: Directory,
) -> dict[str, DirectoryAccount]:
    tenant = config.mappings[owner]
    scope = directory_scope(config.issuer, owner)
    query = (
        select(
            EnterpriseIdentity.subject,
            LocalAccount.enabled,
            LocalAccount.temporary,
            User.name,
            Membership,
            User.name_managed_locally,
            LocalAccount.password_hash.is_(None).label("passwordless"),
        )
        .join(LocalAccount, LocalAccount.subject == EnterpriseIdentity.local_subject)
        .outerjoin(
            LoginIdentity,
            and_(
                LoginIdentity.issuer == identity.settings.oidc_issuer,
                LoginIdentity.subject == LocalAccount.subject,
            ),
        )
        .outerjoin(User, User.id == LoginIdentity.user_id)
        .outerjoin(Membership, and_(Membership.user_id == User.id, Membership.tenant_id == tenant))
        .where(
            EnterpriseIdentity.issuer == config.issuer,
            or_(
                EnterpriseIdentity.subject == any_(bindparam("subjects", type_=ARRAY(String))),
                Membership.directory_scope == scope,
            ),
        )
    )
    return {
        row.subject: DirectoryAccount(
            row.Membership,
            row.enabled,
            row.temporary,
            row.name,
            row.name_managed_locally,
            row.passwordless,
        )
        for row in await db.execute(query, {"subjects": list(source.people)})
    }


class DirectoryCandidate(BaseModel):
    subject: str
    name: str
    username: str
    departments: list[str]


async def candidates(
    db: AsyncSession,
    identity: LocalIdentity,
    config: EnterpriseConfig,
    owner: str,
    source: Directory,
) -> list[DirectoryCandidate]:
    known = await directory_accounts(db, identity, config, owner, source)
    result = []
    for subject, person in source.people.items():
        row = known.get(subject)
        if person.disabled or (row and (row.member or not row.enabled or row.temporary)):
            continue
        result.append(
            DirectoryCandidate(
                subject=subject,
                name=person.name,
                username=person.username,
                departments=sorted(person.groups),
            )
        )
    return sorted(result, key=lambda item: (item.name, item.subject))


async def plan(
    db: AsyncSession,
    identity: LocalIdentity,
    config: EnterpriseConfig,
    owner: str,
    source: Directory,
    subjects: set[str] | None = None,
) -> SyncPlan:
    tenant = config.mappings[owner]
    scope = directory_scope(config.issuer, owner)
    departments = list(await db.scalars(select(Department).where(Department.tenant_id == tenant)))
    directory_depts = {
        d.id: d.directory_key for d in departments if d.directory_key and d.directory_scope == scope
    }
    existing = await directory_accounts(db, identity, config, owner, source)
    changes: list[DirectoryChange] = []
    all_members = subjects is None and config.enrollment(owner) == "all"
    required = set(source.groups) if all_members else set()
    if subjects is None:
        required.update(k for k in directory_depts.values() if k in source.groups)
    links: dict[UUID, dict[UUID, bool]] = defaultdict(dict)
    for mid, did, managed in await db.execute(
        select(
            DepartmentMember.member_id,
            DepartmentMember.department_id,
            DepartmentMember.directory_managed,
        ).where(DepartmentMember.tenant_id == tenant)
    ):
        links[mid][did] = managed
    for subject in sorted(source.people.keys() | existing.keys()):
        person = source.people.get(subject)
        row = existing.get(subject)
        member: Membership | None = row.member if row else None
        if subjects is not None:
            if subject not in subjects:
                continue
            if (
                not person
                or person.disabled
                or member
                or (row and (not row.enabled or row.temporary))
            ):
                raise HTTPException(409, "所选成员资格已变化，请重新选择")
        elif not member and not all_members:
            continue
        name = person.name if person else (row.name if row else None) or subject
        change = partial(
            DirectoryChange, key=subject, name=name, version=member.version if member else None
        )
        if not person:
            if member and member.status == "active":
                changes.append(
                    change(kind="review", detail="上游名单未返回此人，保留本地成员供核对")
                )
            continue
        if person.disabled:
            if member and member.status == "active":
                if (
                    member.source == "enterprise"
                    and member.role == "member"
                    and member.directory_scope in (None, scope)
                ):
                    changes.append(
                        change(kind="member_pause", detail="Casdoor 已禁用或删除，将暂停此组织成员")
                    )
                else:
                    changes.append(
                        change(kind="review", detail="Casdoor 已停用，现有角色或成员来源需人工核对")
                    )
            continue
        if (row and (not row.enabled or row.temporary)) or (
            member
            and (
                member.status != "active"
                or member.source == "platform"
                or member.directory_scope not in (None, scope)
            )
        ):
            changes.append(
                change(kind="review", detail="本地资格不可同步，请核对账号、成员状态或目录来源")
            )
            continue
        required.update(person.groups)
        current = links[member.id] if member else {}
        held = {directory_depts[did] for did in current if did in directory_depts}
        managed = {
            directory_depts[did]
            for did, owned in current.items()
            if owned and did in directory_depts
        }
        add = sorted(person.groups - held)
        remove = sorted(managed - person.groups)
        if len(current) + len(add) - len(remove) > 100:
            raise HTTPException(422, f"「{name}」同步后超过每人 100 个部门的上限")
        track = bool(member and member.source == "enterprise" and not member.directory_scope)
        rename = bool(
            row
            and member
            and member.source == "enterprise"
            and not row.name_managed_locally
            and row.passwordless
            and row.name != name
        )
        if not member:
            changes.append(change(kind="member_add", detail="以普通成员加入", add=add))
        elif add or remove or track or rename:
            changes.append(
                change(
                    kind="member_update",
                    detail=f"原姓名：{row.name}"
                    if rename and row
                    else "纳入目录管理"
                    if track
                    else "调整所属部门",
                    rename=rename,
                    add=add,
                    remove=remove,
                )
            )
    if subjects is not None and subjects - source.people.keys():
        raise HTTPException(409, "所选成员已从通讯录移除，请重新选择")
    # Only include selected departments and their ancestor chain.
    pending = list(required)
    while pending:
        parent = source.groups[pending.pop()].parent
        if parent and parent not in required:
            required.add(parent)
            pending.append(parent)
    department_updates, names = department_changes(
        tenant, scope, source, departments, required, review_missing=subjects is None
    )
    return SyncPlan(
        changes=department_updates + changes,
        department_names=names,
        people=len(source.people),
        departments=len(source.groups),
    )


async def apply_plan(
    db: AsyncSession,
    identity: LocalIdentity,
    config: EnterpriseConfig,
    owner: str,
    planned: SyncPlan,
) -> None:
    tenant = config.mappings[owner]
    scope = directory_scope(config.issuer, owner)
    for change in planned.changes:
        if change.kind == "review":
            continue
        if change.kind in {"department_create", "department_update"}:
            did = department_id(tenant, scope, change.key)
            department = await db.get(Department, did)
            if department is None:
                department = Department(
                    id=did, tenant_id=tenant, directory_scope=scope, directory_key=change.key
                )
                db.add(department)
            else:
                department.version += 1
            department.name = change.name
            department.parent_id = (
                department_id(tenant, scope, change.parent) if change.parent else None
            )
            await db.flush()
            continue
        if change.kind == "member_add":
            await provision(
                db,
                identity,
                config,
                {config.organization_claim: owner, "sub": change.key, "name": change.name},
                None,
                directory_grant=True,
            )
        member = (
            await db.scalars(
                select(Membership)
                .join(LoginIdentity, LoginIdentity.user_id == Membership.user_id)
                .join(EnterpriseIdentity, EnterpriseIdentity.local_subject == LoginIdentity.subject)
                .where(
                    Membership.tenant_id == tenant,
                    LoginIdentity.issuer == identity.settings.oidc_issuer,
                    EnterpriseIdentity.issuer == config.issuer,
                    EnterpriseIdentity.subject == change.key,
                )
            )
        ).one()
        if change.rename:
            user = await db.get(User, member.user_id, with_for_update=True, populate_existing=True)
            binding = await db.get(EnterpriseIdentity, (config.issuer, change.key))
            account = (
                await db.get(LocalAccount, binding.local_subject, with_for_update=True)
                if binding
                else None
            )
            if (
                not user
                or user.name_managed_locally
                or not account
                or account.password_hash is not None
            ):
                raise HTTPException(409, "成员资料已变化，请重新预览")
            user.name = account.name = change.name
        if member.source == "enterprise":
            member.directory_scope = scope
        if change.kind == "member_pause":
            member.status = "paused"
            member.revoked_at = now()
        if change.remove:
            await db.execute(
                delete(DepartmentMember).where(
                    DepartmentMember.member_id == member.id,
                    DepartmentMember.tenant_id == tenant,
                    DepartmentMember.directory_managed,
                    DepartmentMember.department_id.in_(
                        [department_id(tenant, scope, k) for k in change.remove]
                    ),
                )
            )
        db.add_all(
            DepartmentMember(
                tenant_id=tenant,
                member_id=member.id,
                department_id=department_id(tenant, scope, k),
                directory_managed=True,
            )
            for k in change.add
        )
        if change.kind != "member_add":
            member.version += 1
