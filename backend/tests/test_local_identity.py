import json
import os
import secrets
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import select
from test_identity_access import env  # noqa: F401

from app.modules.auth.local import LocalIdentity, hash_password, matches
from app.modules.auth.local_migration import accounts, migrate
from app.modules.auth.local_models import LocalAccount
from app.modules.auth.provider import pkce
from app.modules.auth.service import now
from app.modules.platform.access import community_instance_administrator
from app.modules.tenants.models import Installation
from app.modules.users.models import LoginIdentity

pytestmark = pytest.mark.asyncio


@pytest.fixture
def identity(env):  # noqa: F811
    settings = env.provider.settings.model_copy(
        update={"identity_backend": "local", "management_enabled": True}
    )
    settings.oidc_issuer = settings.app_url + "/api/v1/auth/local"
    provider = LocalIdentity(settings, env.app.state.database)
    env.app.state.identity_provider = provider
    return provider


async def test_username_only_web_desktop_and_cli(env, identity):  # noqa: F811
    root = identity.settings.app_url
    transport = httpx.ASGITransport(app=env.app)
    async with (
        httpx.AsyncClient(transport=transport, base_url=root) as web,
        httpx.AsyncClient(transport=transport, base_url=root) as native,
    ):

        async def post(path, values):
            ctx = (await web.get("/api/v1/auth/session")).json()
            return await web.post(
                "/api/v1/" + path,
                json=values,
                headers={"Origin": root, "X-CSRF-Token": ctx["csrf"]},
            )

        async def authenticate(url, username, password, **extra):
            ticket = parse_qs(urlsplit(url).fragment)["request"][0]
            return await post(
                "auth/local/login",
                {"username": username, "password": password, "ticket": ticket, **extra},
            )

        password = secrets.token_urlsafe(18)
        created = await post(
            "setup/register",
            {
                "organization_name": "组织甲",
                "name": "负责人",
                "username": "Team.Admin",
                "password": password,
            },
        )
        assert created.status_code == 200
        start = (await web.get("/api/v1/auth/login")).headers["location"]
        assert (await authenticate(start, "team.admin", "wrong")).status_code == 401
        callback = (await authenticate(start, "TEAM.ADMIN", password)).json()["url"]
        assert (await web.get(callback)).headers["location"] == "/console"
        ctx = (await web.get("/api/v1/auth/session")).json()
        assert ctx["instance_administrator"] and ctx["user"]["email"] is None
        assert (await web.get(callback)).headers["location"] != "/console"
        org = ctx["organization"]["tenant_id"]
        result = await post(
            f"enterprises/{org}/members",
            {
                "username": "member-1",
                "role": "member",
                "name": "成员甲",
                "password": password,
                "request_id": str(uuid4()),
            },
        )
        assert result.status_code == 200
        invitation_login = (await web.get("/api/v1/auth/login?switch=true")).headers["location"]
        assert (await authenticate(invitation_login, "member-1", password)).json()[
            "change_password"
        ]
        async with env.sessions() as db:
            member = await db.scalar(
                select(LocalAccount).where(LocalAccount.username == "member-1")
            )
            assert member.temporary
        for kind in ("desktop", "management"):
            path = "/api/v1/" + kind
            verifier = secrets.token_urlsafe(32)
            redirect = "http://127.0.0.1:5134/actvero/" + (
                "callback" if kind == "desktop" else "cli/callback"
            )
            metadata = (await native.get(path + "/metadata")).json()
            start_native = await native.post(
                path + "/login/start",
                json={
                    "contract_version": 1,
                    "redirect_uri": redirect,
                    "code_challenge": pkce(verifier),
                    "device_name": "测试设备",
                    **(
                        {"os": "Linux", "app_version": "1.0", "reauthenticate": True}
                        if kind == "desktop"
                        else {"authorization_version": 2}
                    ),
                },
            )
            assert start_native.status_code == 200
            attempt = start_native.json()
            url = attempt["authorization_url"]
            if kind == "management":
                consent = await post(
                    "cli-authorization/decision",
                    {
                        "attempt_id": attempt["attempt_id"],
                        "state": attempt["state"],
                        "approve": True,
                        "org_ids": [org],
                        "scope": "management:read",
                    },
                )
                assert consent.status_code == 200
                url = consent.json()["redirect_url"]
            else:
                discovery = (await native.get(metadata["discovery_url"])).json()
                assert url.startswith(discovery["authorization_endpoint"] + "?")
                assert (await web.get(url.replace("S256", "plain"))).status_code == 400
            target = (await web.get(url)).headers["location"]
            ticket = parse_qs(urlsplit(target).fragment)["request"][0]
            resumed = await post("auth/local/continue", {"ticket": ticket})
            if kind == "management":
                assert resumed.status_code == 200
                callback = urlsplit(resumed.json()["url"])
            else:
                assert resumed.status_code == 401
                callback = urlsplit(
                    (await authenticate(target, "team.admin", password)).json()["url"]
                )
            query = parse_qs(callback.query)
            assert query["state"] == [attempt["state"]] and query["iss"] == [metadata["issuer"]]
            proof = {
                "attempt_id": attempt["attempt_id"],
                "code_verifier": verifier,
                "state": attempt["state"],
                "code": query["code"][0],
                "issuer": metadata["issuer"],
            }
            assert (
                await native.post(
                    path + "/login/exchange",
                    json={**proof, "code_verifier": secrets.token_urlsafe(32)},
                )
            ).status_code != 200
            tokens = await native.post(path + "/login/exchange", json=proof)
            assert tokens.status_code == 200
            bearer = {"Authorization": "Bearer " + tokens.json()["access_token"]}
            assert (await native.get(path + "/me", headers=bearer)).status_code == 200
        changed_url = (await post("auth/password", {})).json()["url"]
        new = secrets.token_urlsafe(18)
        result = (await authenticate(changed_url, "Team.Admin", password, new_password=new)).json()
        assert (await web.get(result["url"])).headers["location"] == "/account?tab=security"
        assert (await native.get("/api/v1/management/me", headers=bearer)).status_code == 401
        assert (await web.get("/api/v1/auth/session")).json()["instance_administrator"]
        async with env.sessions() as db:
            install = await db.get(Installation, 1)
            assert install.issuer == identity.settings.oidc_issuer


def synthetic_realm(subject, password):
    phc = hash_password(password).split("$")
    flows = {
        "browser": [
            ("auth-cookie", "ALTERNATIVE"),
            ("auth-spnego", "DISABLED"),
            ("identity-provider-redirector", "ALTERNATIVE"),
            ("Organization", "ALTERNATIVE"),
            ("forms", "ALTERNATIVE"),
        ],
        "forms": [
            ("auth-username-password-form", "REQUIRED"),
            ("Browser - Conditional 2FA", "CONDITIONAL"),
        ],
        "Browser - Conditional 2FA": [
            ("conditional-user-configured", "REQUIRED"),
            ("conditional-credential", "REQUIRED"),
            ("auth-otp-form", "ALTERNATIVE"),
            ("webauthn-authenticator", "DISABLED"),
            ("auth-recovery-authn-code-form", "DISABLED"),
        ],
    }
    return {
        "realm": "actvero",
        "enabled": True,
        "browserFlow": "browser",
        "authenticationFlows": [
            {
                "alias": name,
                "builtIn": True,
                "authenticationExecutions": [
                    {"authenticator": key, "requirement": req} for key, req in steps
                ],
            }
            for name, steps in flows.items()
        ],
        "users": [
            {
                "id": subject,
                "username": "sample",
                "enabled": True,
                "credentials": [
                    {
                        "type": "password",
                        "credentialData": json.dumps(
                            {
                                "algorithm": "argon2",
                                "hashIterations": 3,
                                "additionalParameters": {
                                    "type": ["id"],
                                    "version": ["1.3"],
                                    "hashLength": ["32"],
                                    "memory": ["32768"],
                                    "parallelism": ["1"],
                                },
                            }
                        ),
                        "secretData": json.dumps(
                            {
                                "salt": phc[4] + "=" * (-len(phc[4]) % 4),
                                "value": phc[5] + "=" * (-len(phc[5]) % 4),
                            }
                        ),
                    }
                ],
            }
        ],
    }


async def test_offline_migration_preserves_founder_and_fails_closed(env):  # noqa: F811
    admin = await env.client()
    source = env.provider.settings.oidc_issuer
    target = env.provider.settings.app_url + "/api/v1/auth/local"
    password = "synthetic password 42"
    external = os.getenv("ACTVERO_TEST_SYNTHETIC_REALM")
    realm = (
        json.loads(Path(external).read_bytes())
        if external
        else synthetic_realm(admin.identity.subject, password)
    )
    user = next(item for item in realm["users"] if not item.get("serviceAccountClientId"))
    subject = user["id"]
    async with env.sessions() as db:
        original = await db.get(LoginIdentity, admin.identity.id)
        original.subject = subject
        install = await db.get(Installation, 1)
        install.subject = subject
        install.issuer = source
        await db.commit()
        assert await migrate(db, realm, source, target, False) == 1
        assert not await db.get(LocalAccount, subject)
        await db.rollback()
        assert await migrate(db, realm, source, target, True) == 1
        linked = await db.get(LoginIdentity, admin.identity.id)
        assert (linked.user_id, linked.issuer, linked.subject) == (admin.user.id, target, subject)
        assert await community_instance_administrator(db, linked.user_id, now())
        account = await db.get(LocalAccount, subject)
        assert matches(account.password_hash, password)
        assert not matches(account.password_hash, "different")
    user["credentials"].append({"type": "otp"})
    with pytest.raises(ValueError, match="非单密码"):
        accounts(realm, source)


async def test_mail_actions_are_one_time_and_bound_to_purpose(env, identity, monkeypatch):  # noqa: F811
    mail = []

    async def deliver(_settings, message):
        mail.append(message)

    monkeypatch.setattr("app.modules.auth.local.send_mail", deliver)
    password = secrets.token_urlsafe(18)
    subject, _ = await identity.create_account(
        "tester", "tester@example.org", "测试员", password, uuid4().hex
    )
    root = identity.settings.app_url
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=env.app), base_url=root
    ) as browser:
        session = (await browser.get("/api/v1/auth/session")).json()
        headers = {"Origin": root, "X-CSRF-Token": session["csrf"]}

        async def recover():
            result = await browser.post(
                "/api/v1/auth/local/recover", json={"username": "tester"}, headers=headers
            )
            assert result.status_code == 200

        def last_ticket():
            content = mail[-1].get_body(preferencelist=("plain",)).get_content()
            link = next(
                line.split("：", 1)[1] for line in content.splitlines() if "/local-login#" in line
            )
            return parse_qs(urlsplit(link).fragment)["request"][0]

        async def action(kind, ticket, **extra):
            return await browser.post(
                "/api/v1/auth/local/mail-action",
                json={"ticket": ticket, "action": kind, **extra},
                headers=headers,
            )

        await recover()
        assert not mail
        await identity.verify_email(subject, "/account?tab=security")
        ticket = last_ticket()
        assert (await action("reset", ticket, password=password)).status_code == 400
        assert (await action("verify", ticket)).status_code == 200
        assert (await action("verify", ticket)).status_code == 400
        assert await identity.verified_email(subject, "tester@example.org")
        await recover()
        reset = last_ticket()
        new_password = secrets.token_urlsafe(18)
        assert (await action("reset", reset, password=new_password)).status_code == 200
        assert (await action("reset", reset, password=password)).status_code == 400
        async with env.sessions() as db:
            account = await db.get(LocalAccount, subject)
            assert matches(account.password_hash, new_password)
