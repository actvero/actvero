"""Offline, all-or-nothing cutover for a password-only Keycloak realm."""

import argparse
import asyncio
import base64
import json
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from sqlalchemy import select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.database import Database
from app.modules.auth.local_models import LocalAccount
from app.modules.auth.models import WebSession
from app.modules.members.models import Invitation
from app.modules.tenants.models import Installation, OrganizationInvitation, OrganizationOpening
from app.modules.users.models import LoginIdentity, User


def password_hash(credential: dict[str, Any]) -> str:
    meta = json.loads(credential["credentialData"])
    params = meta["additionalParameters"]
    secret = json.loads(credential["secretData"])
    if (
        meta["algorithm"] != "argon2"
        or params.get("type") != ["id"]
        or params.get("version") != ["1.3"]
    ):
        raise ValueError("密码算法不支持迁移")
    memory, lanes, rounds = (
        int(params["memory"][0]),
        int(params["parallelism"][0]),
        int(meta["hashIterations"]),
    )
    if not (1 <= lanes <= 8 and 8 * lanes <= memory <= 65536 and 1 <= rounds <= 16):
        raise ValueError("密码参数不支持迁移")
    salt = base64.b64decode(secret["salt"], validate=True)
    hashed = base64.b64decode(secret["value"], validate=True)
    if (
        not 8 <= len(salt) <= 128
        or len(hashed) != int(params["hashLength"][0])
        or not 16 <= len(hashed) <= 64
    ):
        raise ValueError("无效的密码凭据")
    prefix = f"$argon2id$v=19$m={memory},t={rounds},p={lanes}"
    return "$".join((prefix, secret["salt"].rstrip("="), secret["value"].rstrip("=")))


def accounts(realm: dict[str, Any], source: str) -> list[LocalAccount]:
    if not realm.get("realm") or urlsplit(source).path.rsplit("/realms/", 1)[-1] != realm["realm"]:
        raise ValueError("导出文件与原 issuer 不一致")
    flows = {
        flow["alias"]: [
            (e.get("authenticator") or e.get("flowAlias"), e["requirement"])
            for e in flow["authenticationExecutions"]
        ]
        for flow in realm["authenticationFlows"]
    }
    if (
        realm.get("enabled") is not True
        or realm.get("verifyEmail")
        or realm.get("organizationsEnabled")
        or flows.get("forms")
        != [
            ("auth-username-password-form", "REQUIRED"),
            ("Browser - Conditional 2FA", "CONDITIONAL"),
        ]
        or flows.get("browser")
        != [
            ("auth-cookie", "ALTERNATIVE"),
            ("auth-spnego", "DISABLED"),
            ("identity-provider-redirector", "ALTERNATIVE"),
            ("Organization", "ALTERNATIVE"),
            ("forms", "ALTERNATIVE"),
        ]
        or flows.get("Browser - Conditional 2FA")
        != [
            ("conditional-user-configured", "REQUIRED"),
            ("conditional-credential", "REQUIRED"),
            ("auth-otp-form", "ALTERNATIVE"),
            ("webauthn-authenticator", "DISABLED"),
            ("auth-recovery-authn-code-form", "DISABLED"),
        ]
        or realm.get("browserFlow") != "browser"
        or realm.get("identityProviders")
        or realm.get("userFederationProviders")
        or realm.get("components", {}).get("org.keycloak.storage.UserStorageProvider")
        or any(c.get("authenticationFlowBindingOverrides") for c in realm.get("clients", []))
        or any(
            a.get("enabled") and a.get("defaultAction") for a in realm.get("requiredActions", [])
        )
        or realm.get("passwordPolicy", "") not in {"", "length(6)"}
        or any(not flow.get("builtIn") for flow in realm.get("authenticationFlows", []))
    ):
        raise ValueError("该 realm 配置了其他认证或密码策略，请保留原登录方式")
    rows = []
    usernames, emails, subjects = set(), set(), set()
    for user in realm["users"]:
        if user.get("serviceAccountClientId"):
            continue
        if (
            user.get("federationLink")
            or user.get("federatedIdentities")
            or user.get("totp")
            or set(user.get("requiredActions", [])) - {"UPDATE_PASSWORD"}
        ):
            raise ValueError("存在联合身份、多因素或待验证账号，请保留原登录方式")
        credentials = user.get("credentials", [])
        if len(credentials) != 1 or credentials[0]["type"] != "password":
            raise ValueError("存在非单密码账号，请保留原登录方式")
        username = user["username"].strip().casefold()
        email = (user.get("email") or "").strip().casefold() or None
        subject = user["id"]
        if (
            not username
            or username in usernames
            or not subject
            or subject in subjects
            or (email and email in emails)
            or ("@" in username and username != email)
        ):
            raise ValueError("账号标识缺失或存在冲突")
        usernames.add(username)
        subjects.add(subject)
        if email:
            emails.add(email)
        attributes = user.get("attributes", {})
        markers = [
            value
            for key in ("actvero_setup", "actvero_member", "actvero_invitation")
            for value in attributes.get(key, [])
        ]
        if len(markers) > 1 or any(not 1 <= len(marker) <= 64 for marker in markers):
            raise ValueError("账号创建记录不完整")
        rows.append(
            LocalAccount(
                subject=subject,
                marker=markers[0] if markers else None,
                username=username,
                email=email,
                name=" ".join(filter(None, (user.get("firstName"), user.get("lastName"))))
                or username,
                password_hash=password_hash(credentials[0]),
                enabled=user.get("enabled") is True,
                temporary="UPDATE_PASSWORD" in user.get("requiredActions", []),
                email_verified=user.get("emailVerified") is True,
            )
        )
    return rows


async def migrate(
    db: AsyncSession, realm: dict[str, Any], source: str, target: str, apply: bool
) -> int:
    rows = accounts(realm, source)
    await db.execute(
        text("LOCK TABLE installation, login_identities, local_accounts IN EXCLUSIVE MODE")
    )
    install = await db.get(Installation, 1)
    if not install or not install.subject or install.issuer != source:
        raise ValueError("初始化管理员身份与原 issuer 不一致，或实例已迁移")
    if await db.scalar(select(LocalAccount.subject).limit(1)) or await db.scalar(
        select(LoginIdentity.id).where(LoginIdentity.issuer != source).limit(1)
    ):
        raise ValueError("目标已有其他身份，无法合并")
    required = {install.subject, *(await db.scalars(select(LoginIdentity.subject))).all()}
    for model in (Invitation, OrganizationInvitation, OrganizationOpening):
        required.update(
            value
            for value in await db.scalars(select(model.subject).where(model.subject.is_not(None)))
            if value
        )
    if required - {row.subject for row in rows}:
        raise ValueError("导出未覆盖全部已有账号或邀请身份")
    if not any(row.subject == install.subject and row.enabled for row in rows):
        raise ValueError("初始化管理员账号不可用")
    if apply:
        existing = await db.execute(select(LoginIdentity.subject, User.name).join(User))
        names = {subject: name for subject, name in existing}
        for row in rows:
            row.name = names.get(row.subject, row.name)
        db.add_all(rows)
        await db.execute(
            update(LoginIdentity).where(LoginIdentity.issuer == source).values(issuer=target)
        )
        install.issuer = target
        await db.execute(
            update(WebSession).values(
                identity_id=None,
                tokens=None,
                authenticated_at=None,
                login_state=None,
                login_data=None,
                requires_reauth=True,
            )
        )
        # Existing native credentials predate LocalAccount.credentials_since.
        await db.commit()
    return len(rows)


async def run() -> None:
    parser = argparse.ArgumentParser(description="预检或迁移单密码账号，保留原用户和组织关系")
    parser.add_argument("--realm-file", required=True, type=Path)
    parser.add_argument("--source-issuer", required=True)
    parser.add_argument("--apply", action="store_true", help="写入已停服实例")
    args = parser.parse_args()
    settings = Settings()
    target = settings.app_url.rstrip("/") + "/api/v1/auth/local"
    database = Database(settings)
    try:
        realm = json.loads(args.realm_file.read_bytes())
        async with database.sessions() as db:
            count = await migrate(db, realm, args.source_issuer, target, args.apply)
        print(f"{'已迁移' if args.apply else '预检通过'}，共 {count} 个账号。")
    except (KeyError, TypeError, IndexError, UnicodeError, json.JSONDecodeError):
        raise SystemExit("导出内容不完整或格式不支持") from None
    except ValueError as error:
        raise SystemExit(str(error)) from None
    finally:
        await database.close()


if __name__ == "__main__":
    asyncio.run(run())
