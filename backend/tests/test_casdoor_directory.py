import asyncio
import secrets
from base64 import b64encode
from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qs, urlsplit
from uuid import UUID, uuid4

import httpx
import pytest
from fastapi import FastAPI, Request
from sqlalchemy import func, select
from test_identity_access import env  # noqa: F401
from test_local_identity import identity  # noqa: F401
from test_mcp import listening

from app.modules.audit.models import AuditEvent
from app.modules.auth import casdoor_directory
from app.modules.auth.local_models import EnterpriseIdentity
from app.modules.auth.service import now
from app.modules.departments import directory_worker
from app.modules.departments.directory_schedule import DirectorySchedule
from app.modules.departments.directory_worker import run_once
from app.modules.departments.models import Department, DepartmentMember
from app.modules.members.models import Membership
from app.modules.tenants.models import Tenant
from app.modules.users.models import User

pytestmark = pytest.mark.asyncio


async def test_daily_schedule_uses_beijing_time_across_midnight():
    schedule = DirectorySchedule(enabled=True, frequency="daily", daily_at="00:05")
    due = datetime(2026, 1, 31, 16, 5, tzinfo=UTC)
    assert schedule.next_due(due - timedelta(microseconds=1)) == due
    assert schedule.next_due(due) == due + timedelta(days=1)


async def test_manual_preview_apply_resync_and_safe_failures(env, identity, monkeypatch):  # noqa: F811
    upstream = FastAPI()
    secret = secrets.token_urlsafe(16)
    token = secrets.token_urlsafe(24)
    password = secrets.token_urlsafe(16)
    selected = "north"
    group_rows = [
        {
            "owner": selected,
            "type": "department",
            "name": "sales",
            "displayName": "销售",
            "parentId": "ops",
        },
        {
            "owner": selected,
            "type": "department",
            "name": "ops",
            "displayName": "运营",
            "parentId": selected,
            "isTopGroup": True,
        },
    ]
    users = [
        {
            "owner": selected,
            "name": "test.a",
            "displayName": "员工甲",
            "id": "u1",
            "groups": ["north/sales", "north/ops"],
            "isForbidden": False,
        },
        {
            "owner": selected,
            "name": "test.b",
            "displayName": "员工乙",
            "id": "u2",
            "groups": None,
            "isForbidden": False,
        },
    ]
    monkeypatch.setattr(casdoor_directory, "PAGE_SIZE", 1)

    @upstream.get("/.well-known/openid-configuration")
    async def metadata():
        return {
            "issuer": issuer,
            "authorization_endpoint": issuer + "/authorize",
            "token_endpoint": issuer + "/token",
            "jwks_uri": issuer + "/keys",
        }

    @upstream.post("/token")
    async def get_token(request: Request):
        assert (
            request.headers["Authorization"]
            == "Basic " + b64encode(("directory:" + secret).encode()).decode()
        )
        assert (await request.form())["grant_type"] == "client_credentials"
        return {"access_token": token}

    @upstream.get("/api/{kind}")
    async def directory(kind: str, request: Request):
        assert request.headers["Authorization"] == "Bearer " + token
        assert request.query_params["owner"] == selected
        data = group_rows if kind == "get-groups" else users
        page = int(request.query_params["p"]) - 1
        return {"status": "ok", "data": data[page : page + 1] if data else None, "data2": len(data)}

    root = identity.settings.app_url
    async with (
        listening(upstream) as issuer,
        httpx.AsyncClient(base_url=root, transport=httpx.ASGITransport(app=env.app)) as admin,
    ):
        identity.settings.identity_allowed_private_origins = [issuer]

        async def write(path, body, method="POST"):
            ctx = (await admin.get("/api/v1/auth/session")).json()
            return await admin.request(
                method, path, json=body, headers={"Origin": root, "X-CSRF-Token": ctx["csrf"]}
            )

        assert (
            await write(
                "/api/v1/setup/register",
                {
                    "name": "管理员",
                    "organization_name": "测试组织",
                    "username": "root",
                    "password": password,
                },
            )
        ).is_success
        url = (await admin.get("/api/v1/auth/login")).headers["location"]
        login = await write(
            "/api/v1/auth/local/login",
            {
                "ticket": parse_qs(urlsplit(url).fragment)["request"][0],
                "username": "root",
                "password": password,
            },
        )
        await admin.get(login.json()["url"])
        org = (await admin.get("/api/v1/auth/session")).json()["organization"]["tenant_id"]
        path = f"/api/v1/enterprises/{org}/directory"
        config = {
            "issuer": issuer,
            "client_id": "login",
            "client_secret": secrets.token_urlsafe(16),
            "mappings": {selected: org},
            "directory_enabled": True,
            "directory_client_id": "directory",
            "directory_client_secret": secret,
        }
        saved = await write("/api/v1/platform/enterprise-login", config, "PUT")
        assert saved.is_success and secret not in saved.text
        assert not saved.json()["directory_schedule"]["enabled"]
        assert (await admin.get(path + "/binding")).json() == {
            "owner": selected,
            "mode": "selected",
        }
        duplicate = {**config, "mappings": {selected: org, "south": org}}
        assert (
            await write("/api/v1/platform/enterprise-login", duplicate, "PUT")
        ).status_code == 422
        assert (await write(path + "/preview", {})).json()["changes"] == []
        config["enrollment_modes"] = {selected: "all"}
        assert (await write("/api/v1/platform/enterprise-login", config, "PUT")).is_success
        assert (await admin.get(path + "/sources")).json() == [selected]
        assert (await write(path + "/preview", {"owner": "foreign"})).status_code == 403
        assert (
            await write(f"/api/v1/enterprises/{uuid4()}/directory/preview", {"owner": selected})
        ).status_code == 403

        async def preview():
            result = await write(path + "/preview", {"owner": selected})
            assert result.is_success, result.text
            return result.json()

        async def apply(result):
            return await write(path + "/apply", {"owner": selected, "ticket": result["ticket"]})

        first = await preview()
        assert [r["kind"] for r in first["changes"]] == ["department_create"] * 2 + [
            "member_add"
        ] * 2
        assert secret not in str(first) and token not in str(first)
        async with env.sessions() as db:
            assert await db.scalar(select(func.count()).select_from(EnterpriseIdentity)) == 0
            assert await db.scalar(select(func.count()).select_from(Department)) == 0
        users[0]["displayName"] = "新员工甲"
        assert (await apply(first)).status_code == 409
        first = await preview()
        for result in await asyncio.gather(apply(first), apply(first)):
            assert result.is_success and result.json()["applied"] == 4, result.text
        assert (await preview())["changes"] == []
        async with env.sessions.begin() as db:
            assert (
                await db.scalar(
                    select(func.count())
                    .select_from(AuditEvent)
                    .where(AuditEvent.action == "directory.sync")
                )
                == 1
            )
            children = {d.name: d for d in await db.scalars(select(Department))}
            assert children["销售"].parent_id == children["运营"].id
            member = await db.scalar(select(Membership).join(User).where(User.name == "新员工甲"))
            assert member.role == "member"
            extra = Department(tenant_id=UUID(org), name="手工部门")
            db.add(extra)
            await db.flush()
            db.add(
                DepartmentMember(tenant_id=UUID(org), department_id=extra.id, member_id=member.id)
            )
        users[0]["groups"] = ["north/ops"]
        users[0]["displayName"] = "目录姓名"
        group_rows[1]["displayName"] = "运营中心"
        updated = await preview()
        assert [r["kind"] for r in updated["changes"]] == ["department_update", "member_update"]
        assert updated["changes"][1]["remove"] == ["sales"] and updated["changes"][1]["rename"]
        assert (await apply(updated)).is_success
        async with env.sessions.begin() as db:
            assert set(
                await db.scalars(
                    select(Department.name)
                    .join(DepartmentMember)
                    .where(DepartmentMember.member_id == member.id)
                )
            ) == {"运营中心", "手工部门"}
            user = await db.get(User, member.user_id)
            assert user.name == "目录姓名"
            user.name = "自定义姓名"
            user.name_managed_locally = True
        users[0]["displayName"] = "另一个名字"
        assert (await preview())["changes"] == []
        # A directory record cannot suspend an administrator or a manually provisioned member.
        users[1]["isForbidden"] = True
        async with env.sessions.begin() as db:
            protected = await db.scalar(select(Membership).join(User).where(User.name == "员工乙"))
            protected.role = "administrator"
        assert [r["kind"] for r in (await preview())["changes"]] == ["review"]
        async with env.sessions.begin() as db:
            protected = await db.get(Membership, protected.id)
            protected.role = "member"
            protected.source = "direct"
        assert [r["kind"] for r in (await preview())["changes"]] == ["review"]
        # Missing or explicitly disabled have different consequences.
        users.pop()
        users[0]["isForbidden"] = True
        offboard = await preview()
        assert [r["kind"] for r in offboard["changes"]] == ["member_pause", "review"]
        assert (await apply(offboard)).json()["applied"] == 1
        users[0]["isForbidden"] = False
        assert all(r["kind"] == "review" for r in (await preview())["changes"])
        async with env.sessions() as db:
            assert (await db.get(Membership, member.id)).status == "paused"
        users[0]["owner"] = "other"
        assert (await write(path + "/preview", {"owner": selected})).status_code == 502
        assert not (
            await write(path + "/apply", {"owner": selected, "ticket": "invalid"})
        ).is_success
        group_rows.clear()
        users.clear()
        empty = await preview()
        assert empty["departments"] == empty["people"] == 0
        assert all(row["kind"] == "review" for row in empty["changes"])

        config["enrollment_modes"] = {selected: "selected"}
        assert (await write("/api/v1/platform/enterprise-login", config, "PUT")).is_success
        for key, parent in (("qa", selected), ("qa-team", "qa"), ("other", selected)):
            group_rows.append(
                {"owner": selected, "type": "department", "name": key, "parentId": parent}
            )
        for subject, groups in (("u3", ["north/qa-team"]), ("u4", []), ("u5", ["north/qa-team"])):
            users.append(
                {
                    "owner": selected,
                    "id": subject,
                    "name": "test." + subject,
                    "groups": groups,
                    "isForbidden": False,
                }
            )
        result = (await admin.get(path + "/candidates")).json()
        assert {p["subject"] for p in result["people"]} == {"u3", "u4", "u5"}
        assert result["people"][0]["username"] == "test.u3"
        selection = {"subjects": ["u3", "u5"]}
        chosen = (await write(path + "/preview", selection)).json()
        assert [(r["kind"], r["key"]) for r in chosen["changes"]] == [
            ("department_create", "qa"),
            ("department_create", "qa-team"),
            ("member_add", "u3"),
            ("member_add", "u5"),
        ]
        assert (
            await write(path + "/apply", {"subjects": ["u4"], "ticket": chosen["ticket"]})
        ).status_code == 409
        assert (await write(path + "/apply", {**selection, "ticket": chosen["ticket"]})).json() == {
            "applied": 4
        }
        assert (await write(path + "/preview", selection)).status_code == 409
        assert [p["subject"] for p in (await admin.get(path + "/candidates")).json()["people"]] == [
            "u4"
        ]
        users[0]["isForbidden"] = True
        users[2]["groups"] = ["north/qa"]
        async with env.sessions.begin() as db:
            tenant = await db.get(Tenant, UUID(org))
            tenant.directory_sync_due = now() - timedelta(hours=1)
        assert not await run_once(env.app)
        settings = "/api/v1/platform/enterprise-login"
        for invalid in ({"interval_minutes": 0}, {"interval_minutes": 1441}, {"daily_at": "24:01"}):
            assert (
                await write(settings, {**config, "directory_schedule": invalid}, "PUT")
            ).status_code == 422
        schedule = {"enabled": True, "frequency": "interval", "interval_minutes": 45}
        start = now()
        saved = await write(settings, {**config, "directory_schedule": schedule}, "PUT")
        assert saved.is_success and saved.json()["directory_schedule"]["interval_minutes"] == 45
        assert not await run_once(env.app)
        async with env.sessions.begin() as db:
            tenant = await db.get(Tenant, UUID(org))
            assert (
                start + timedelta(minutes=45)
                <= tenant.directory_sync_due
                <= now() + timedelta(minutes=45)
            )
            tenant.directory_sync_due = now() - timedelta(seconds=1)
        assert await run_once(env.app)
        assert not await run_once(env.app)
        async with env.sessions.begin() as db:
            assert (
                await db.scalar(select(Membership.status).join(User).where(User.name == "test.u3"))
                == "paused"
            )
            assert await db.scalar(select(User).where(User.name == "test.u4")) is None
            assert list(
                await db.scalars(
                    select(Department.directory_key)
                    .join(DepartmentMember)
                    .join(Membership, Membership.id == DepartmentMember.member_id)
                    .join(User)
                    .where(User.name == "test.u5")
                )
            ) == ["qa"]
            assert await db.scalar(
                select(AuditEvent).where(AuditEvent.action == "directory.sync.auto")
            )
            tenant = await db.get(Tenant, UUID(org))
            tenant.directory_sync_due = now() - timedelta(seconds=1)
        config["enrollment_modes"] = {selected: "all"}
        assert (await write("/api/v1/platform/enterprise-login", config, "PUT")).is_success
        assert await run_once(env.app)
        async with env.sessions() as db:
            assert (
                await db.scalar(select(Membership.status).join(User).where(User.name == "test.u4"))
                == "active"
            )
            assert await db.scalar(select(Department).where(Department.directory_key == "other"))
        daily = {"enabled": True, "frequency": "daily", "daily_at": "23:17"}
        assert (await write(settings, {**config, "directory_schedule": daily}, "PUT")).is_success
        async with env.sessions.begin() as db:
            tenant = await db.get(Tenant, UUID(org))
            due = tenant.directory_sync_due
            assert (due.hour, due.minute) == (15, 17) and due > now()
            tenant.directory_sync_due = now() - timedelta(minutes=1)
        users[1]["isForbidden"] = True
        fetched, resume = asyncio.Event(), asyncio.Event()
        fetch = directory_worker.fetch_directory

        async def delayed_fetch(*args):
            snapshot = await fetch(*args)
            fetched.set()
            await resume.wait()
            return snapshot

        monkeypatch.setattr(directory_worker, "fetch_directory", delayed_fetch)
        async with asyncio.timeout(10), asyncio.TaskGroup() as tasks:
            tasks.create_task(run_once(env.app))
            await fetched.wait()
            assert (
                await write(
                    settings, {**config, "directory_schedule": {**daily, "enabled": False}}, "PUT"
                )
            ).is_success
            resume.set()
        assert not await run_once(env.app)
        assert ("member_pause", "u4") in [
            (change["kind"], change["key"]) for change in (await preview())["changes"]
        ]
        async with env.sessions() as db:
            assert (await db.get(Tenant, UUID(org))).directory_sync_due is None
