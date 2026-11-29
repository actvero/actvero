"""Short-lived member grants. Only the registered backend can resolve its audience."""

from time import time
from uuid import UUID

from cryptography.fernet import InvalidToken
from fastapi import HTTPException, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from app.core.outbound import origin
from app.modules.applications.models import MemberApplication
from app.modules.applications.schemas import AppIdentity, InactiveGrant
from app.modules.auth.models import WebSession
from app.modules.auth.service import now, provider
from app.modules.auth.session_policy import deadline
from app.modules.desktop.models import DeviceSession
from app.modules.desktop.resources import NativeActor, actor_for_membership
from app.modules.desktop.service import check_device
from app.modules.integrations.actor import ApplicationActor
from app.modules.mcp.models import McpService
from app.modules.members.models import Membership
from app.modules.members.service import Access, BusinessActor, membership_state, with_departments
from app.modules.tenants.models import Tenant
from app.modules.users.models import LoginIdentity, User
from app.modules.workbenches.models import Workbench, WorkbenchVersion

MODE = "member_application"
PREFIX = "avma_"
TTL = 120


async def active_app(
    db: AsyncSession, actor: BusinessActor, app_id: UUID | None
) -> MemberApplication:
    app = await db.get(MemberApplication, app_id) if app_id else None
    if not app or not app.enabled or app.tenant_id != actor.tenant.id:
        raise HTTPException(403, "请联系管理员启用并关联当前组织的应用")
    return app


async def workbench(
    db: AsyncSession, actor: NativeActor, workbench_id: UUID, version_id: UUID, sha: str
) -> Workbench | None:
    from app.modules.workbenches.desktop import visible

    current = aliased(WorkbenchVersion)
    result: Workbench | None = await db.scalar(
        select(Workbench)
        .join(WorkbenchVersion, WorkbenchVersion.workbench_id == Workbench.id)
        .where(
            *visible(actor),
            Workbench.id == workbench_id,
            WorkbenchVersion.id == version_id,
            WorkbenchVersion.sha256 == sha,
            WorkbenchVersion.status.in_(("published", "superseded")),
            select(current.id)
            .where(current.workbench_id == Workbench.id, current.status == "published")
            .exists(),
        )
    )

    return result


def issue(
    request: Request,
    app: MemberApplication,
    actor: BusinessActor,
    scope: str,
    resource: UUID,
    **extra: str | int,
) -> str:
    if isinstance(actor, NativeActor):
        session_kind, session = "device", actor.device.id
    elif isinstance(actor, Access) and actor.member.source != "platform":
        session_kind, session = "web", actor.session.id
    else:
        raise HTTPException(403, "应用鉴权需要当前成员的登录会话")
    return PREFIX + provider(request).seal(
        {
            "purpose": "member-application-v1",
            "app": str(app.id),
            "version": app.version,
            "member": str(actor.member.id),
            "session_kind": session_kind,
            "session": str(session),
            "scope": scope,
            "resource": str(resource),
            "expires": int(time()) + TTL,
            **extra,
        }
    )


def mcp_allowed(row: McpService, actor: BusinessActor, scope: str) -> bool:
    from app.modules.mcp.service import visible

    return visible(row, actor) or (
        scope == "mcp:discover"
        and isinstance(actor, Access)
        and actor.member.role == "administrator"
    )


async def mcp_token(
    request: Request,
    db: AsyncSession,
    row: McpService,
    actor: BusinessActor | ApplicationActor,
    scope: str,
) -> str:
    if isinstance(actor, ApplicationActor) or not mcp_allowed(row, actor, scope):
        raise HTTPException(403, "此 MCP 服务需要获准的成员身份")
    app = await active_app(db, actor, row.member_application_id)
    if origin(row.url) != origin(app.origin):
        raise HTTPException(403, "MCP 地址与关联应用的后端地址不一致")
    grant = issue(request, app, actor, scope, row.id, revision=row.version)
    request.state.member_app_binding = (app.id, app.version, row.version)
    return grant


async def session_actor(
    request: Request,
    db: AsyncSession,
    app: MemberApplication,
    member_id: UUID,
    session_id: UUID,
    kind: str,
) -> BusinessActor | None:
    if kind == "device":
        device = await db.get(DeviceSession, session_id)
        if device:
            native = await check_device(request, db, device)
            return await actor_for_membership(db, native, member_id)
        return None
    session = await db.get(WebSession, session_id)
    if (
        not session
        or not session.identity_id
        or not session.tokens
        or session.requires_reauth
        or deadline(session, provider(request).settings) <= now()
    ):
        return None
    member = await db.get(Membership, member_id)
    tenant = await db.get(Tenant, app.tenant_id)
    identity = await db.get(LoginIdentity, session.identity_id)
    if (
        not member
        or not tenant
        or not identity
        or member.tenant_id != tenant.id
        or member.user_id != identity.user_id
        or membership_state(tenant, member, session.authenticated_at)
    ):
        return None
    if not await provider(request).user_enabled(identity.subject):
        return None
    user = await db.get(User, member.user_id)
    return await with_departments(db, Access(user, member, tenant, session)) if user else None


async def inspect_token(
    request: Request, db: AsyncSession, app: MemberApplication, raw: str
) -> AppIdentity | InactiveGrant:
    inactive = InactiveGrant()
    if not app.enabled or not raw.startswith(PREFIX):
        return inactive
    try:
        value = provider(request).unseal(raw[len(PREFIX) :])
        if (
            value.get("purpose") != "member-application-v1"
            or value["app"] != str(app.id)
            or value["version"] != app.version
            or value["expires"] <= time()
        ):
            return inactive
        actor = await session_actor(
            request, db, app, UUID(value["member"]), UUID(value["session"]), value["session_kind"]
        )
        if not actor or actor.tenant.id != app.tenant_id:
            return inactive
        resource = UUID(value["resource"])
        scope = value["scope"]
        if scope in {"mcp:invoke", "mcp:discover"}:
            row = await db.get(McpService, resource)
            if (
                not row
                or row.tenant_id != app.tenant_id
                or row.auth_mode != MODE
                or row.member_application_id != app.id
                or row.version != value["revision"]
                or origin(row.url) != origin(app.origin)
                or not mcp_allowed(row, actor, scope)
            ):
                return inactive
        elif isinstance(actor, NativeActor) and scope in {"workbench:read", "workbench:write"}:
            board = await workbench(db, actor, resource, UUID(value["release"]), value["sha"])
            if not board or board.member_application_id != app.id:
                return inactive
        else:
            return inactive
        if value["expires"] <= time():
            return inactive
        return AppIdentity(
            application_id=app.id,
            user_id=actor.user.id,
            member_id=actor.member.id,
            organization_id=actor.tenant.id,
            name=actor.user.name,
            role=actor.member.role,
            scope=scope,
            resource_id=resource,
            expires_at=value["expires"],
        )
    except (InvalidToken, KeyError, TypeError, ValueError):
        return inactive
    except HTTPException as exc:
        if exc.status_code not in {401, 403, 404}:
            raise
        return inactive
