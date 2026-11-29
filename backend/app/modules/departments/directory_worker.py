"""Reconcile mapped Casdoor organizations independently of web sessions."""

import asyncio
import logging
from collections import Counter

from fastapi import FastAPI
from sqlalchemy import or_, select

from app.modules.audit.models import AuditEvent
from app.modules.auth.enterprise_oidc import EnterpriseConfig
from app.modules.auth.enterprise_router import stored
from app.modules.auth.local import LocalIdentity
from app.modules.auth.service import now
from app.modules.departments.directory_router import fetch_directory
from app.modules.departments.directory_schedule import DirectorySchedule
from app.modules.departments.directory_sync import apply_plan, plan
from app.modules.tenants.models import Installation, Tenant

logger = logging.getLogger(__name__)


async def run_once(app: FastAPI) -> bool:
    sessions = app.state.database.sessions
    identity = app.state.identity_provider
    if not isinstance(identity, LocalIdentity):
        return False
    async with sessions() as db:
        installation = await db.get(Installation, 1, with_for_update={"read": True})
        value = stored(identity, installation)
        if not installation or not value.get("directory"):
            return False
        schedule = DirectorySchedule.model_validate(value["directory"].get("schedule", {}))
        if not schedule.enabled:
            return False
        config = EnterpriseConfig.model_validate(value["config"])
        if config.preset != "casdoor" or config.organization_claim != "owner":
            return False
        targets = Counter(config.mappings.values())
        eligible = [key for key, count in targets.items() if count == 1]
        if identity.settings.platform_edition == "community":
            eligible = [key for key in eligible if key == installation.tenant_id]
        claimed = await db.scalar(
            select(Tenant)
            .where(
                Tenant.active,
                Tenant.id.in_(eligible),
                or_(Tenant.directory_sync_due.is_(None), Tenant.directory_sync_due <= now()),
            )
            .order_by(Tenant.directory_sync_due.asc().nulls_first(), Tenant.id)
            .limit(1)
            .with_for_update(skip_locked=True)
        )
        if not claimed:
            return False
        target = claimed.id
        owner = config.directory_owner(target)
        initialize = claimed.directory_sync_due is None
        due = schedule.next_due(now())
        claimed.directory_sync_due = due
        await db.commit()
        if initialize:
            return True

    try:
        snapshot = await fetch_directory(identity, config, value, owner)
        async with sessions.begin() as db:
            install = await db.get(Installation, 1, with_for_update={"read": True})
            tenant = await db.get(Tenant, target, with_for_update=True)
            if (
                stored(identity, install).get("revision") != value["revision"]
                or not tenant
                or not tenant.active
                or tenant.directory_sync_due != due
            ):
                return True
            current = await plan(db, identity, config, owner, snapshot)
            counts = Counter(change.kind for change in current.changes if change.kind != "review")
            if counts:
                await apply_plan(db, identity, config, owner, current)
                db.add(
                    AuditEvent(
                        tenant_id=target,
                        actor_name="通讯录自动同步",
                        action="directory.sync.auto",
                        target_id=target,
                        target_name=tenant.name,
                        details={k: str(v) for k, v in counts.items()},
                    )
                )
    except Exception:
        # Provider responses and credentials must never appear in logs or audit details.
        logger.warning("Directory reconciliation failed for tenant %s", target)
        async with sessions.begin() as db:
            tenant = await db.get(Tenant, target)
            if tenant and tenant.active and tenant.directory_sync_due == due:
                db.add(
                    AuditEvent(
                        tenant_id=target,
                        actor_name="通讯录自动同步",
                        action="directory.sync.auto",
                        target_id=target,
                        target_name=tenant.name,
                        result="failed",
                        details={},
                    )
                )
    return True


async def monitor(app: FastAPI) -> None:
    while True:
        try:
            if await run_once(app):
                continue
        except Exception:
            logger.error("Directory worker unavailable; retrying")
        await asyncio.sleep(60)
