"""Exercise both member-authenticated entry points against an isolated application backend."""

import hashlib
import json
from contextlib import asynccontextmanager
from unittest.mock import AsyncMock

import httpx2
import pytest
from fastmcp import Client, FastMCP
from fastmcp.client.transports import StreamableHttpTransport
from fastmcp.server.dependencies import get_http_headers
from sqlalchemy import text
from test_desktop import bearer, login, native_client
from test_desktop_mcp import token
from test_identity_access import env  # noqa: F401
from test_mcp import create, listening, update
from test_workbenches import BINARY, package

from app.modules.desktop.oidc import NativeIdentity
from app.modules.mcp import runtime
from app.modules.tenants.models import Tenant

BASE = "/api/v1/applications"
ORIGIN = "https://business.example.com"
pytestmark = pytest.mark.asyncio


async def register(admin, **kwargs):
    res = await admin.api.post(BASE, json={"name": "协作", "origin": ORIGIN, **kwargs})
    assert res.status_code == 201, res.text
    return res.json()


async def verify(api, secret, grant):
    return await api.post(
        BASE + "/introspect", headers={"authorization": "Bearer " + secret}, json={"token": grant}
    )


async def test_workbench_member_identity_and_revocation(env, monkeypatch):  # noqa: F811
    admin = await env.client()
    member = await env.client(role="member", tenant=admin.tenant)
    monkeypatch.setattr(NativeIdentity, "account_valid", AsyncMock())
    assert (await member.api.get(BASE)).status_code == 403
    content = package()
    board = (await admin.api.post("/api/v1/workbenches", content=content, headers=BINARY)).json()
    path = "/api/v1/workbenches/" + board["id"]
    release = board["versions"][0]["id"]
    scoped = await admin.api.put(
        path + "/scope",
        json={"revision": board["revision"], "audience": "organization", "member_ids": []},
    )
    assert scoped.is_success, scoped.text
    assert (
        await admin.api.post(
            path + "/versions/" + release + "/publish", json={"revision": scoped.json()["revision"]}
        )
    ).is_success
    app = await register(admin, workbenches=[board["id"]])
    other = await register(admin, name="其他")
    assert app["secret"] not in (await admin.api.get(BASE)).text
    grant = ""
    async with native_client(env) as api:
        account, _ = await login(env, monkeypatch, api, member)
        headers = bearer(await token(api, account, "workbenches:config"))

        async def business(request):
            nonlocal grant
            assert request.url.host == "business.example.com"
            grant = request.headers["authorization"].removeprefix("Bearer ")
            info = (await verify(api, app["secret"], grant)).json()
            assert info["active"]
            if request.method == "POST":
                assert info["scope"] == "workbench:write"
                assert json.loads(request.content) == {"title": "协作"}
                return httpx2.Response(201, json={"created": True})
            assert info["scope"] == "workbench:read"
            return httpx2.Response(
                200, json={"tenant": info["organization_id"], "member": info["member_id"]}
            )

        monkeypatch.setattr(
            "app.modules.applications.workbench.client_factory",
            lambda *_: lambda: httpx2.AsyncClient(transport=httpx2.MockTransport(business)),
        )
        req = {
            "workbench_id": board["id"],
            "version_id": release,
            "sha256": hashlib.sha256(content).hexdigest(),
            "path": "/api/me",
        }
        route = "/api/v1/desktop/workbenches/backend"
        res = await api.post(route, headers=headers, json=req)
        assert res.json() == {
            "status": 200,
            "data": {"tenant": str(admin.tenant.id), "member": str(member.member.id)},
        }, res.text
        created = await api.post(
            route,
            headers=headers,
            json=req | {"path": "/api/items", "method": "POST", "body": {"title": "协作"}},
        )
        assert created.json() == {"status": 201, "data": {"created": True}}
        assert (await verify(api, other["secret"], grant)).json() == {"active": False}
        assert (
            await api.post(route, headers=headers, json=req | {"sha256": "0" * 64})
        ).status_code == 403
        assert (
            await api.post(route, headers=headers, json=req | {"path": "//other.example.com"})
        ).status_code == 422
        from time import time

        with monkeypatch.context() as expired:
            expired.setattr("app.modules.applications.authority.time", lambda: time() + 121)
            assert (await verify(api, app["secret"], grant)).json() == {"active": False}
        root = BASE + "/" + app["application"]["id"]
        rotated = await admin.api.post(root + "/rotate", json={"version": 1})
        assert rotated.is_success
        assert (await verify(api, app["secret"], grant)).status_code == 401
        app = rotated.json()
        assert (await verify(api, app["secret"], grant)).json() == {"active": False}
        assert (await api.post(route, headers=headers, json=req)).is_success
        paused = await admin.api.patch(
            admin.path + f"/members/{member.member.id}", json={"action": "pause", "version": 1}
        )
        assert paused.is_success, paused.text
        assert (await verify(api, app["secret"], grant)).json() == {"active": False}
        assert (await api.post(route, headers=headers, json=req)).status_code == 403


async def test_native_mcp_calls_backend_as_current_member(env, monkeypatch):  # noqa: F811
    admin = await env.client()
    member = await env.client(role="member", tenant=admin.tenant)
    monkeypatch.setattr(NativeIdentity, "account_valid", AsyncMock())
    monkeypatch.setattr("app.modules.mcp.operations.resolve", AsyncMock(return_value="127.0.0.1"))
    row = await create(admin, transport="http", url=ORIGIN + "/mcp", auth_mode="member_application")
    app = await register(admin, mcp_services=[row["id"]])
    remote = FastMCP("Member backend")
    captured = []
    async with native_client(env) as api:

        @remote.tool
        async def whoami() -> str:
            grant = get_http_headers(include={"authorization"})["authorization"].removeprefix(
                "Bearer "
            )
            captured.append(grant)
            info = (await verify(api, app["secret"], grant)).json()
            assert info["active"] and info["scope"] == "mcp:invoke"
            return info["member_id"]

        async with listening(remote.http_app(transport="http")) as base:
            env.provider.settings.mcp_allowed_private_origins = [base]

            @asynccontextmanager
            async def loopback(service, settings, headers, contents):
                # Keep the published HTTPS origin; replace only the test network destination.
                from types import SimpleNamespace

                attrs = dict(vars(service))
                attrs["url"] = base + "/mcp"
                async with runtime.connect(
                    SimpleNamespace(**attrs), settings, headers, contents
                ) as upstream:
                    yield upstream

            monkeypatch.setattr("app.modules.mcp.service.connect", loopback)
            path = "/api/v1/mcp/services/" + row["id"]
            result = await admin.api.post(path + "/discover")
            assert result.is_success, result.text
            updated = (await admin.api.get("/api/v1/mcp/services")).json()["items"][0]
            await update(admin, updated, enabled=True)
            account, _ = await login(env, monkeypatch, api, member)
            grant = await token(api, account, "mcp:" + row["id"])

            def factory(**kwargs):
                return httpx2.AsyncClient(transport=httpx2.ASGITransport(app=env.app), **kwargs)

            transport = StreamableHttpTransport(
                grant["endpoint"], headers=bearer(grant), httpx_client_factory=factory
            )
            async with Client(transport, mode="legacy", cache=False, timeout=15) as mcp:
                assert "whoami" in [t.name for t in await mcp.list_tools()]
                result = await mcp.call_tool("whoami", {})
                assert result.data == str(member.member.id)
            config = {k: v for k, v in app["application"].items() if k != "id"}
            disabled = await admin.api.put(
                BASE + "/" + app["application"]["id"], json=config | {"enabled": False}
            )
            assert disabled.is_success
            assert (await verify(api, app["secret"], captured[0])).json() == {"active": False}


async def test_organization_applications_and_bindings_are_isolated(env):  # noqa: F811
    env.provider.settings.platform_edition = "saas"
    first = await env.client()
    async with env.sessions() as db:
        # The shared fixture creates community metadata. SaaS migrations remove its single-org slot.
        await db.execute(text("ALTER TABLE tenants DROP CONSTRAINT tenants_instance_slot_key"))
        second_tenant = Tenant(name="第二组织")
        db.add(second_tenant)
        await db.commit()
    second = await env.client(tenant=second_tenant)
    for actor in (first, second):
        selected = await actor.api.post(
            "/api/v1/auth/workspace", json={"tenant_id": str(actor.tenant.id)}
        )
        assert selected.is_success, selected.text
    board = (await first.api.post("/api/v1/workbenches", content=package(), headers=BINARY)).json()
    first_app = await register(first, workbenches=[board["id"]])
    assert (await second.api.get(BASE)).json() == {
        "items": [],
        "workbenches": [],
        "mcp_services": [],
    }
    # The same display name is valid within a different organization.
    second_app = await register(second)
    reg = second_app["application"].copy()
    second_id = reg.pop("id")
    foreign = await second.api.put(
        BASE + "/" + second_id, json=reg | {"workbenches": [board["id"]]}
    )
    assert foreign.status_code == 422
    assert (
        await second.api.post(
            BASE + "/" + first_app["application"]["id"] + "/rotate", json={"version": 1}
        )
    ).status_code == 404
    assert (
        await first.api.post(
            BASE, json={"name": "同资源", "origin": ORIGIN, "workbenches": [board["id"]]}
        )
    ).status_code == 409
