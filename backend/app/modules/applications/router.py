import secrets
from typing import Annotated
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import delete, select

from app.core.outbound import origin
from app.modules.account.service import own_access
from app.modules.applications.authority import MODE, inspect_token
from app.modules.applications.models import MemberApplication
from app.modules.applications.schemas import (
    AppIdentity,
    AppIntrospection,
    ApplicationRegistration,
    BindingOption,
    InactiveGrant,
    MemberApplicationCatalog,
    RegistrationSecret,
    RegistrationUpdate,
    RegistrationView,
    SecretRotation,
)
from app.modules.auth.router import Mutation
from app.modules.auth.service import DB, digest
from app.modules.mcp.models import McpHealth, McpPolicy, McpService, McpSnapshot
from app.modules.members.service import Access, record
from app.modules.workbenches.models import Workbench

router = APIRouter(prefix="/api/v1/applications", tags=["member-applications"])
secret_auth = HTTPBearer(
    scheme_name="MemberApplicationSecret", description="应用服务端用于验证成员身份的专用密钥"
)


async def admin(request: Request, db: DB, write: bool = False) -> Access:
    actor = await own_access(request, db, write=write, allow_platform_elevation=False)
    if actor.member.role != "administrator":
        raise HTTPException(403, "仅组织管理员可以管理应用")
    return actor


async def catalog(db: DB, tenant: UUID) -> MemberApplicationCatalog:
    boards = [
        BindingOption(id=r.id, name=r.display_name, application_id=r.member_application_id)
        for r in await db.scalars(
            select(Workbench).where(Workbench.tenant_id == tenant).order_by(Workbench.display_name)
        )
    ]
    services = [
        BindingOption(
            id=r.id, name=r.display_name or r.name, application_id=r.member_application_id
        )
        for r in await db.scalars(
            select(McpService)
            .where(McpService.tenant_id == tenant, McpService.auth_mode == MODE)
            .order_by(McpService.name)
        )
    ]
    items = [
        RegistrationView(
            id=a.id,
            name=a.name,
            origin=a.origin,
            enabled=a.enabled,
            version=a.version,
            workbenches=[b.id for b in boards if b.application_id == a.id],
            mcp_services=[s.id for s in services if s.application_id == a.id],
        )
        for a in await db.scalars(
            select(MemberApplication)
            .where(MemberApplication.tenant_id == tenant)
            .order_by(MemberApplication.name)
        )
    ]
    return MemberApplicationCatalog(items=items, workbenches=boards, mcp_services=services)


@router.get("")
async def list_apps(request: Request, db: DB) -> MemberApplicationCatalog:
    return await catalog(db, (await admin(request, db)).tenant.id)


async def existing(db: DB, actor: Access, app_id: UUID, version: int) -> MemberApplication:
    app = await db.get(MemberApplication, app_id)
    if not app or app.tenant_id != actor.tenant.id:
        raise HTTPException(404, "应用不存在")
    if app.version != version:
        raise HTTPException(409, "应用已被修改，请刷新后重试")
    return app


async def unique_name(db: DB, app: MemberApplication, body: ApplicationRegistration) -> None:
    if await db.scalar(
        select(MemberApplication.id).where(
            MemberApplication.tenant_id == app.tenant_id,
            MemberApplication.name == body.name,
            MemberApplication.id != app.id,
        )
    ):
        raise HTTPException(409, "应用名称已存在")


async def bind(db: DB, app: MemberApplication, body: ApplicationRegistration) -> None:
    await bind_resources(db, app, body, Workbench, set(body.workbenches))
    await bind_resources(db, app, body, McpService, set(body.mcp_services))


async def bind_resources[T: (Workbench, McpService)](
    db: DB,
    app: MemberApplication,
    body: ApplicationRegistration,
    model: type[T],
    ids: set[UUID],
) -> None:
    rows = (
        await db.scalars(
            select(model)
            .where(
                model.tenant_id == app.tenant_id,
                model.id.in_(ids) | (model.member_application_id == app.id),
            )
            .with_for_update()
        )
    ).all()
    if ids - {r.id for r in rows}:
        raise HTTPException(422, "所选资源不属于当前组织")
    for row in rows:
        target = app.id if row.id in ids else None
        if target and row.member_application_id not in {None, app.id}:
            raise HTTPException(409, "资源已关联其他应用")
        if (
            isinstance(row, McpService)
            and target
            and (row.auth_mode != MODE or origin(row.url) != origin(body.origin))
        ):
            raise HTTPException(422, "MCP 服务须选择应用成员身份，且地址与应用同源")
        if isinstance(row, McpService) and row.member_application_id != target:
            for cls in (McpSnapshot, McpPolicy, McpHealth):
                await db.execute(delete(cls).where(cls.service_id == row.id))
            row.version += 1
            row.catalog_initialized = False
        row.member_application_id = target


def key() -> str:
    return "avapp_" + secrets.token_urlsafe(32)


def view(app: MemberApplication, body: ApplicationRegistration) -> RegistrationView:
    return RegistrationView(**(body.model_dump() | {"id": app.id, "version": app.version}))


@router.post("", status_code=201)
async def create_app(
    body: ApplicationRegistration, request: Request, response: Response, db: DB, _: Mutation
) -> RegistrationSecret:
    actor = await admin(request, db, True)
    raw = key()
    app = MemberApplication(
        id=uuid4(),
        tenant_id=actor.tenant.id,
        name=body.name,
        origin=body.origin,
        enabled=body.enabled,
        secret_hash=digest(raw),
        version=1,
    )
    # Validate under the organization write lock before adding the unique name.
    await unique_name(db, app, body)
    db.add(app)
    await db.flush()
    await bind(db, app, body)
    record(db, actor, "member_application.create", app.id, app.name)
    await db.commit()
    response.headers["Cache-Control"] = "no-store"
    return RegistrationSecret(application=view(app, body), secret=raw)


@router.put("/{app_id}")
async def update_app(
    app_id: UUID, body: RegistrationUpdate, request: Request, db: DB, _: Mutation
) -> RegistrationView:
    actor = await admin(request, db, True)
    app = await existing(db, actor, app_id, body.version)
    await unique_name(db, app, body)
    await bind(db, app, body)
    app.name, app.origin, app.enabled = body.name, body.origin, body.enabled
    app.version += 1
    record(db, actor, "member_application.update", app.id, app.name)
    await db.commit()
    return view(app, body)


@router.post("/{app_id}/rotate")
async def rotate(
    app_id: UUID, body: SecretRotation, request: Request, response: Response, db: DB, _: Mutation
) -> RegistrationSecret:
    actor = await admin(request, db, True)
    app = await existing(db, actor, app_id, body.version)
    raw = key()
    app.secret_hash, app.version = digest(raw), app.version + 1
    record(db, actor, "member_application.rotate", app.id, app.name)
    await db.commit()
    response.headers["Cache-Control"] = "no-store"
    items = (await catalog(db, actor.tenant.id)).items
    return RegistrationSecret(
        application=next(item for item in items if item.id == app.id), secret=raw
    )


@router.post("/introspect")
async def introspect(
    body: AppIntrospection,
    request: Request,
    response: Response,
    db: DB,
    auth: Annotated[HTTPAuthorizationCredentials, Depends(secret_auth)],
) -> AppIdentity | InactiveGrant:
    raw = auth.credentials
    app = (
        await db.scalar(
            select(MemberApplication).where(MemberApplication.secret_hash == digest(raw))
        )
        if raw.startswith("avapp_") and len(raw) <= 100
        else None
    )
    if not app:
        raise HTTPException(401, "应用密钥无效")
    response.headers["Cache-Control"] = "no-store"
    return await inspect_token(request, db, app, body.token)
