"""Signed OIDC through the public browser endpoints and an isolated organization."""

import secrets
import time
from urllib.parse import parse_qs, urlencode, urlsplit
from uuid import UUID

import httpx
import pytest
from fastapi import FastAPI, Request
from fastapi.responses import RedirectResponse
from joserfc import jwt
from joserfc.jwk import RSAKey
from sqlalchemy import func, select, text
from test_identity_access import env  # noqa: F401
from test_local_identity import identity  # noqa: F401
from test_mcp import listening

from app.modules.auth.enterprise_oidc import CALLBACK
from app.modules.auth.local_models import EnterpriseIdentity
from app.modules.auth.provider import pkce
from app.modules.members.models import Membership
from app.modules.tenants.models import Tenant

pytestmark = pytest.mark.asyncio


@pytest.mark.parametrize("edition", ["community", "saas"])
async def test_enterprise_first_login_binding_and_revocation(env, identity, edition):  # noqa: F811
    identity.settings.platform_edition = edition
    upstream = FastAPI()
    key = RSAKey.generate_key(2048)
    secret = secrets.token_urlsafe(20)
    username = "local-admin"
    password = secrets.token_urlsafe(20)
    root = identity.settings.app_url
    auth = "/api/v1/auth"
    admin_api = "/api/v1/platform/enterprise-login"
    codes = {}
    profile = {
        "sub": "employee-1",
        "name": "负责人",
        "preferred_username": username,
        "owner": "engineering",
        "isAdmin": True,
        "tokenType": "id-token",
    }
    override = {}

    @upstream.get("/.well-known/openid-configuration")
    async def metadata():
        return {
            "issuer": issuer,
            "authorization_endpoint": issuer + "/authorize",
            "token_endpoint": issuer + "/token",
            "jwks_uri": issuer + "/keys",
        }

    @upstream.get("/keys")
    async def jwks():
        return {"keys": [key.as_dict(private=False)]}

    @upstream.get("/authorize")
    async def authorize(request: Request):
        q = request.query_params
        assert q["code_challenge_method"] == "S256" and q["redirect_uri"] == root + CALLBACK
        code = secrets.token_urlsafe(24)
        codes[code] = (q["code_challenge"], {**profile, "nonce": q["nonce"]})
        return RedirectResponse(
            q["redirect_uri"] + "?" + urlencode({"code": code, "state": q["state"]})
        )

    @upstream.post("/token")
    async def exchange(request: Request):
        form = await request.form()
        assert request.headers["authorization"] == httpx.BasicAuth("example", secret)._auth_header
        challenge, claims = codes.pop(form["code"])
        assert challenge == pkce(form["code_verifier"]) and form["redirect_uri"] == root + CALLBACK
        stamp = int(time.time())
        signed = jwt.encode(
            {"alg": "RS256"},
            {
                "iss": issuer,
                "aud": "example",
                "iat": stamp,
                "exp": stamp + 180,
                "auth_time": stamp,
                **claims,
                **override,
            },
            key,
        )
        return {"id_token": signed, "access_token": "synthetic"}

    async with (
        listening(upstream) as issuer,
        httpx.AsyncClient(base_url=root, transport=httpx.ASGITransport(app=env.app)) as admin,
        httpx.AsyncClient(base_url=root, transport=httpx.ASGITransport(app=env.app)) as person,
        httpx.AsyncClient(trust_env=False) as idp,
    ):
        identity.settings.identity_allowed_private_origins = [issuer]

        async def mutate(browser, path, data, method="POST"):
            ctx = (await browser.get(auth + "/session")).json()
            return await browser.request(
                method, path, json=data, headers={"Origin": root, "X-CSRF-Token": ctx["csrf"]}
            )

        async def ticket(browser):
            url = (await browser.get(auth + "/login")).headers["location"]
            return parse_qs(urlsplit(url).fragment)["request"][0]

        async def enterprise(browser, payload=None):
            if payload is None:
                payload = {"ticket": await ticket(browser)}
            start = await mutate(browser, auth + "/enterprise/start", payload)
            assert start.status_code == 200, start.text
            callback = (await idp.get(start.json()["url"])).headers["location"]
            wrong = await browser.get(callback + "&state=obsolete")
            assert wrong.headers["location"] == "/login?error=callback"
            result = (await browser.get(callback)).headers["location"]
            assert (await browser.get(callback)).headers["location"] == "/login?error=callback"
            if result.startswith(root + "/api/v1/auth/callback"):
                assert (await browser.get(result)).headers["location"] == "/console"
                return (await browser.get(auth + "/session")).json()
            return result

        assert (
            await mutate(
                admin,
                "/api/v1/setup/register",
                {
                    "organization_name": "组织甲",
                    "name": "负责人",
                    "username": username,
                    "password": password,
                },
            )
        ).status_code == 200
        local = await mutate(
            admin,
            auth + "/local/login",
            {"ticket": await ticket(admin), "username": username, "password": password},
        )
        await admin.get(local.json()["url"])
        ctx = (await admin.get(auth + "/session")).json()
        if edition == "saas":
            async with env.sessions.begin() as db:
                await db.execute(
                    text("ALTER TABLE tenants DROP CONSTRAINT tenants_instance_slot_key")
                )
                another, target = Tenant(name="A"), Tenant(name="B")
                db.add_all([another, target])
                await db.flush()
                org = str(target.id)
        else:
            org = ctx["organization"]["tenant_id"]
        config = {
            "issuer": issuer,
            "client_id": "example",
            "client_secret": secret,
            "enabled": False,
            "mappings": {"engineering": org},
        }
        assert (await person.get(admin_api)).status_code == 401
        assert (await admin.put(admin_api, json=config)).status_code == 403
        assert (await mutate(admin, admin_api + "/test", config)).status_code == 200
        saved = await mutate(admin, admin_api, config, "PUT")
        assert saved.status_code == 200 and secret not in saved.text
        assert not (await person.get(auth + "/enterprise/option")).json()["name"]
        config["enabled"] = True
        config.pop("client_secret")
        assert (await mutate(admin, admin_api, config, "PUT")).status_code == 200

        async def preferred(browser, suffix=""):
            response = await browser.get(auth + "/login" + suffix)
            return parse_qs(urlsplit(response.headers["location"]).fragment).get("method")

        assert await preferred(person) is None
        saved = await mutate(admin, admin_api, {**config, "default_login": "enterprise"}, "PUT")
        assert saved.json()["config"]["default_login"] == "enterprise"
        assert await preferred(person) == ["enterprise"]
        assert await preferred(person, "?method=local") is None
        assert (await mutate(admin, admin_api, config, "PUT")).json()["config"][
            "default_login"
        ] == "enterprise"
        native = identity.login_url(
            identity.settings.desktop_client_id,
            "http://127.0.0.1/callback",
            "test-state",
            "test-nonce",
            pkce("verifier"),
            reuse_seconds=60,
        )
        native_params = parse_qs(urlsplit((await person.get(native)).headers["location"]).fragment)
        assert native_params["method"] == ["enterprise"] and native_params["continue"] == ["1"]
        for bad_claims in (
            {"owner": "unmapped"},
            {"owner": ["engineering"]},
            {"nonce": "wrong"},
            {"aud": "wrong"},
            {"isForbidden": True},
        ):
            override.update(bad_claims)
            assert "error=" in await enterprise(person)
            override.clear()
        assert await enterprise(person) == "/login?error=enterprise_access"
        async with env.sessions() as db:
            assert await db.scalar(select(func.count()).select_from(EnterpriseIdentity)) == 0
        config["enrollment_modes"] = {"engineering": "all"}
        assert (await mutate(admin, admin_api, config, "PUT")).is_success
        first = await enterprise(person)
        assert (
            first["organization"]["role"] == "member" and first["organization"]["tenant_id"] == org
        )
        assert first["user"]["id"] != ctx["user"]["id"] and not first["instance_administrator"]
        assert (await person.get(admin_api)).status_code == 403
        if edition == "saas":
            async with env.sessions.begin() as db:
                db.add(
                    Membership(
                        tenant_id=another.id,
                        user_id=UUID(first["user"]["id"]),
                        role="member",
                        source="direct",
                    )
                )
        config["enrollment_modes"] = {"engineering": "selected"}
        assert (await mutate(admin, admin_api, config, "PUT")).is_success
        again = await enterprise(person)
        assert (
            again["user"]["id"] == first["user"]["id"] and again["organization"]["tenant_id"] == org
        )
        assert (
            await mutate(admin, auth + "/enterprise/start", {"password": "incorrect"})
        ).status_code == 403
        assert (
            await enterprise(admin, {"password": password})
            == "/account?tab=security&enterprise=error"
        )
        profile["sub"] = "admin-at-idp"
        if edition == "saas":
            assert (
                await enterprise(admin, {"password": password})
                == "/account?tab=security&enterprise=error"
            )
            config["enrollment_modes"] = {"engineering": "all"}
            assert (await mutate(admin, admin_api, config, "PUT")).is_success
        assert (
            await enterprise(admin, {"password": password})
            == "/account?tab=security&enterprise=linked"
        )
        linked = await enterprise(admin)
        assert linked["user"]["id"] == ctx["user"]["id"]
        assert linked["instance_administrator" if edition == "community" else "platform_operator"]
        profile["sub"] = "employee-1"
        async with env.sessions.begin() as db:
            member = await db.scalar(
                select(Membership).where(
                    Membership.source == "enterprise",
                    Membership.user_id == UUID(first["user"]["id"]),
                )
            )
            member.status = "removed"
        assert await enterprise(person) == "/login?error=enterprise_access"
        assert (
            await mutate(admin, admin_api, {**config, "enabled": False}, "PUT")
        ).status_code == 200
        assert not (await person.get(auth + "/enterprise/option")).json()["name"]
        assert await preferred(person) is None
