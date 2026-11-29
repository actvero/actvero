import hashlib
import json
from collections import Counter
from typing import Annotated, Any
from uuid import UUID, uuid4

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field, SecretStr

from app.modules.audit.models import AuditEvent
from app.modules.auth.casdoor_directory import Directory, read_directory
from app.modules.auth.enterprise_oidc import EnrollmentMode, EnterpriseConfig, EnterpriseOIDC
from app.modules.auth.enterprise_router import stored
from app.modules.auth.local import LocalIdentity
from app.modules.auth.local_router import local
from app.modules.auth.router import Mutation
from app.modules.auth.service import DB, provider
from app.modules.departments.directory_sync import (
    DirectoryCandidate,
    SyncPlan,
    apply_plan,
    candidates,
    plan,
)
from app.modules.departments.router import administrator
from app.modules.members.service import access
from app.modules.tenants.models import Installation

router = APIRouter(prefix="/api/v1/enterprises/{tenant_id}/directory", tags=["departments"])


class DirectorySelection(BaseModel):
    owner: str | None = Field(default=None, min_length=1, max_length=255)
    subjects: set[Annotated[str, Field(min_length=1, max_length=255)]] | None = Field(
        default=None, min_length=1, max_length=1000
    )


class DirectoryConfirmation(DirectorySelection):
    ticket: SecretStr = Field(min_length=1, max_length=4096)


class DirectoryPreview(SyncPlan):
    ticket: str


class DirectoryApplied(BaseModel):
    applied: int


@router.get("/sources")
async def sources(tenant_id: UUID, request: Request, db: DB) -> list[str]:
    await administrator(request, db, tenant_id)
    identity = provider(request)
    if not isinstance(identity, LocalIdentity):
        return []
    value = stored(identity, await db.get(Installation, 1))
    if not value.get("directory"):
        return []
    config = EnterpriseConfig.model_validate(value["config"])
    return sorted(owner for owner, target in config.mappings.items() if target == tenant_id)


class DirectoryBinding(BaseModel):
    owner: str
    mode: EnrollmentMode


class DirectoryCandidates(BaseModel):
    people: list[DirectoryCandidate]
    departments: dict[str, str]


@router.get("/binding")
async def binding(tenant_id: UUID, request: Request, db: DB) -> DirectoryBinding | None:
    owners = await sources(tenant_id, request, db)
    if not owners:
        return None
    value = stored(local(request), await db.get(Installation, 1))
    config = EnterpriseConfig.model_validate(value["config"])
    owner = config.directory_owner(tenant_id)
    return DirectoryBinding(owner=owner, mode=config.enrollment(owner))


async def fetch_directory(
    identity: LocalIdentity, config: EnterpriseConfig, value: dict[str, Any], owner: str
) -> Directory:
    credentials = value["directory"]
    return await read_directory(
        EnterpriseOIDC(identity.settings, config),
        owner,
        credentials["client_id"] or config.client_id,
        credentials["secret"] or value["secret"],
    )


async def prepare(
    payload: DirectorySelection,
    tenant_id: UUID,
    request: Request,
    db: DB,
    *,
    confirmation: str | None = None,
    list_candidates: bool = False,
) -> DirectoryPreview | DirectoryApplied | DirectoryCandidates:
    actor = await administrator(request, db, tenant_id)
    identity = local(request)
    value = stored(identity, await db.get(Installation, 1))
    credentials = value.get("directory")
    if not credentials:
        raise HTTPException(409, "当前连接尚未接入通讯录")
    config = EnterpriseConfig.model_validate(value["config"])
    owner = config.directory_owner(tenant_id)
    if (
        config.preset != "casdoor"
        or config.organization_claim != "owner"
        or (payload.owner is not None and payload.owner != owner)
    ):
        raise HTTPException(403, "该外部组织未映射到当前组织")
    context = {
        "tenant": str(tenant_id),
        "owner": owner,
        "selection": hashlib.sha256(
            json.dumps(sorted(payload.subjects or [])).encode()
        ).hexdigest(),
        "revision": value["revision"],
        "actor": str(actor.user.id),
    }
    receipt_id = uuid4()
    proof = {}
    if confirmation:
        proof = identity.read_ticket(confirmation, "directory-preview", 600)
        if any(proof.get(k) != v for k, v in context.items()):
            raise HTTPException(409, "组织或连接设置已变化，请重新预览")
        receipt_id = UUID(proof["receipt"])
        previous = await db.get(AuditEvent, receipt_id)
        if previous:
            return DirectoryApplied(applied=int(previous.details["applied"]))
    await db.commit()
    snapshot = await fetch_directory(identity, config, value, owner)
    # Recheck access and configuration after remote I/O, before writing.
    # Authenticate before acquiring locks, then lock the installation before its tenant,
    # in the same order as a schedule change or a background run.
    actor = await access(
        request,
        db,
        tenant_id,
        write=bool(confirmation),
        allow_platform_elevation=False,
        lock_installation=True,
    )
    install = await db.get(Installation, 1)
    if stored(identity, install).get("revision") != context["revision"]:
        raise HTTPException(409, "连接设置已变化，请重新预览")
    if confirmation:
        previous = await db.get(AuditEvent, receipt_id)
        if previous:
            return DirectoryApplied(applied=int(previous.details["applied"]))
    if list_candidates:
        return DirectoryCandidates(
            people=await candidates(db, identity, config, owner, snapshot),
            departments={k: g.name for k, g in snapshot.groups.items()},
        )
    current = await plan(db, identity, config, owner, snapshot, payload.subjects)
    fingerprint = current.fingerprint()
    if not confirmation:
        ticket = identity.ticket(
            "directory-preview", receipt=str(receipt_id), fingerprint=fingerprint, **context
        )
        return DirectoryPreview(**current.model_dump(), ticket=ticket)
    if proof["fingerprint"] != fingerprint:
        raise HTTPException(409, "通讯录或本地成员已变化，请重新预览后应用")
    counts = Counter(item.kind for item in current.changes if item.kind != "review")
    total = sum(counts.values())
    if total:
        await apply_plan(db, identity, config, owner, current)
        db.add(
            AuditEvent(
                id=receipt_id,
                tenant_id=tenant_id,
                actor_id=actor.user.id,
                actor_name=actor.user.name,
                action="directory.sync",
                target_id=tenant_id,
                target_name=actor.tenant.name,
                details={"applied": str(total), **{k: str(v) for k, v in counts.items()}},
            )
        )
    await db.commit()
    return DirectoryApplied(applied=total)


@router.post("/preview")
async def preview(
    tenant_id: UUID, payload: DirectorySelection, request: Request, db: DB, _: Mutation
) -> DirectoryPreview:
    result = await prepare(payload, tenant_id, request, db)
    assert isinstance(result, DirectoryPreview)
    return result


@router.post("/apply")
async def apply(
    tenant_id: UUID, payload: DirectoryConfirmation, request: Request, db: DB, _: Mutation
) -> DirectoryApplied:
    result = await prepare(
        payload, tenant_id, request, db, confirmation=payload.ticket.get_secret_value()
    )
    assert isinstance(result, DirectoryApplied)
    return result


@router.get("/candidates")
async def available(tenant_id: UUID, request: Request, db: DB) -> DirectoryCandidates:
    result = await prepare(DirectorySelection(), tenant_id, request, db, list_candidates=True)
    assert isinstance(result, DirectoryCandidates)
    return result
