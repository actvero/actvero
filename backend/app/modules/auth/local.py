"""First-party browser login for Actvero's Web, desktop and CLI clients."""

import asyncio
import base64
import json
import secrets
from functools import cached_property
from typing import Any
from urllib.parse import urlencode

from cryptography.exceptions import InvalidKey
from cryptography.fernet import Fernet, InvalidToken
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.argon2 import Argon2id
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert

from app.core.config import Settings
from app.core.database import Database
from app.modules.auth.local_models import LocalAccount
from app.modules.auth.provider import AccountProvider, pkce
from app.modules.members.mail import compose_mail, send_mail
from app.modules.platform.mail_settings import effective_mail
from app.modules.tenants.models import Installation


def hash_password(password: str) -> str:
    kdf = Argon2id(
        salt=secrets.token_bytes(16), length=32, iterations=3, lanes=1, memory_cost=32768
    )
    return kdf.derive_phc_encoded(password.encode())


def matches(encoded: str, password: str) -> bool:
    try:
        Argon2id.verify_phc_encoded(password.encode(), encoded)
        return True
    except (InvalidKey, ValueError):
        return False


class LocalIdentity(AccountProvider):
    def __init__(self, settings: Settings, database: Database):
        super().__init__(settings)
        self.database = database
        self.workers = asyncio.Semaphore(4)
        self.dummy = hash_password(secrets.token_urlsafe(32))

    async def hash(self, password: str) -> str:
        async with self.workers:
            return await asyncio.to_thread(hash_password, password)

    async def check(self, encoded: str | None, password: str) -> bool:
        async with self.workers:
            return await asyncio.to_thread(matches, encoded or self.dummy, password)

    @cached_property
    def ticket_cipher(self) -> Fernet:
        secret = self.settings.session_encryption_key
        if secret is None:
            raise HTTPException(503, "会话加密尚未配置")
        key = HKDF(
            algorithm=hashes.SHA256(), length=32, salt=None, info=b"actvero/local-auth/tickets/v1"
        ).derive(base64.urlsafe_b64decode(secret.get_secret_value()))
        return Fernet(base64.urlsafe_b64encode(key))

    def read_ticket(self, raw: str, kind: str, ttl: int) -> dict[str, Any]:
        if len(raw) > 4096:
            raise HTTPException(400, "请求无效")
        try:
            value: dict[str, Any] = json.loads(self.ticket_cipher.decrypt(raw.encode(), ttl=ttl))
            if value.get("kind") == kind and value.get("iss") == self.settings.oidc_issuer:
                return value
        except (InvalidToken, ValueError):
            pass
        raise HTTPException(400, "请求已失效，请重新开始")

    def ticket(self, kind: str, **values: Any) -> str:
        payload = {"kind": kind, "iss": self.settings.oidc_issuer, **values}
        return self.ticket_cipher.encrypt(json.dumps(payload).encode()).decode()

    def prefers_enterprise(self, install: Installation | None) -> bool:
        if not install or not install.enterprise_connection:
            return False
        config = self.unseal(install.enterprise_connection)["config"]
        return bool(config.get("enabled") and config.get("default_login") == "enterprise")

    def login_url(
        self,
        client: str,
        redirect: str,
        state: str,
        nonce: str,
        pkce: str,
        password: bool = False,
        *,
        reuse_seconds: int = 0,
    ) -> str:
        ticket = self.ticket(
            "login",
            client=client,
            redirect=redirect,
            state=state,
            nonce=nonce,
            pkce=pkce,
            password=password,
            reuse_seconds=reuse_seconds,
        )
        if client != self.settings.web_client_id:
            return (
                self.settings.oidc_issuer
                + "/authorize?"
                + urlencode(
                    {
                        "request": ticket,
                        "client_id": client,
                        "redirect_uri": redirect,
                        "state": state,
                        "code_challenge": pkce,
                        "code_challenge_method": "S256",
                        "response_type": "code",
                    }
                )
            )
        return (
            self.settings.app_url
            + "/local-login#"
            + urlencode({"request": ticket, "action": "password" if password else "login"})
        )

    async def authorization(
        self, state: str, nonce: str, verifier: str, switch: bool, *, password: bool = False
    ) -> str:
        return self.login_url(
            self.settings.web_client_id,
            self.settings.app_url + "/api/v1/auth/callback",
            state,
            nonce,
            pkce(verifier),
            password,
        )

    async def redeem(
        self, code: str, verifier: str, nonce: str, client: str, redirect: str
    ) -> dict[str, Any]:
        # WebSession.login_state and native attempt locks serialize single-use redemption.
        proof = self.read_ticket(code, "code", 180)
        if (proof["pkce"], proof["nonce"], proof["client"], proof["redirect"]) != (
            pkce(verifier),
            nonce,
            client,
            redirect,
        ):
            raise HTTPException(401, "登录凭据不匹配")
        async with self.database.sessions() as db:
            install = await db.get(Installation, 1)
            if install and install.issuer and install.issuer != self.settings.oidc_issuer:
                raise HTTPException(409, "实例身份地址已变更，请联系部署维护者")
            account = await db.get(LocalAccount, proof["sub"])
            if (
                not account
                or not account.enabled
                or account.temporary
                or account.credentials_since.timestamp() > proof["auth_time"]
            ):
                raise HTTPException(401, "请重新登录")
            return {
                "iss": self.settings.oidc_issuer,
                "sub": account.subject,
                "name": account.name,
                "preferred_username": account.username,
                "email": account.email,
                "email_verified": account.email_verified,
                "auth_time": proof["auth_time"],
            }

    async def exchange(
        self, code: str, verifier: str, nonce: str
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        claims = await self.redeem(
            code,
            verifier,
            nonce,
            self.settings.web_client_id,
            self.settings.app_url + "/api/v1/auth/callback",
        )
        return {key: claims[key] for key in ("iss", "sub", "auth_time")}, claims

    async def account_valid(self, subject: str, timestamp: float) -> None:
        async with self.database.sessions() as db:
            account = await db.get(LocalAccount, subject)
            if (
                not account
                or not account.enabled
                or account.temporary
                or account.credentials_since.timestamp() > timestamp
            ):
                raise HTTPException(401, "账号需要重新登录")

    async def refresh(self, token: dict[str, Any]) -> dict[str, Any]:
        raise HTTPException(401, "请使用本地账号重新登录")

    async def inspect(self, token: dict[str, Any], subject: str) -> None:
        if (token.get("iss"), token.get("sub")) != (self.settings.oidc_issuer, subject):
            raise HTTPException(401, "请重新登录")
        await self.account_valid(subject, token["auth_time"])

    async def user_enabled(self, subject: str) -> bool:
        async with self.database.sessions() as db:
            return bool(
                await db.scalar(select(LocalAccount.enabled).where(LocalAccount.subject == subject))
            )

    async def create_account(
        self,
        username: str,
        email: str | None,
        name: str,
        password: str | None,
        marker: str,
        *,
        temporary: bool = False,
        verified: bool = False,
    ) -> tuple[str, bool]:
        username = username.strip().casefold()
        email = email.casefold() if email else None
        if not username or ("@" in username and username != email):
            raise HTTPException(422, "登录名无效")
        async with self.database.sessions.begin() as db:
            account = await db.scalar(select(LocalAccount).where(LocalAccount.marker == marker))
            if account is None:
                value = await db.scalar(
                    insert(LocalAccount)
                    .values(
                        username=username,
                        email=email,
                        name=name,
                        marker=marker,
                        enabled=True,
                        temporary=temporary,
                        email_verified=verified,
                        password_hash=await self.hash(password) if password else None,
                    )
                    .on_conflict_do_nothing()
                    .returning(LocalAccount.subject)
                )
                if value:
                    return value, False
                account = await db.scalar(select(LocalAccount).where(LocalAccount.marker == marker))
            if (
                not account
                or not account.enabled
                or (account.username, account.email) != (username, email)
            ):
                raise HTTPException(409, "登录名或邮箱已被使用")
            return account.subject, True

    async def create_managed_user(
        self,
        email: str,
        name: str,
        password: str,
        marker: str,
        attribute: str,
        *,
        temporary: bool,
        email_verified: bool = False,
    ) -> tuple[str, bool]:
        return await self.create_account(
            email, email, name, password, marker, temporary=temporary, verified=email_verified
        )

    async def invited_user(self, email: str) -> tuple[str, bool] | None:
        async with self.database.sessions() as db:
            account = await db.scalar(
                select(LocalAccount).where(LocalAccount.email == email.casefold())
            )
            if account is None:
                return None
            if not account.enabled:
                raise HTTPException(409, "账号暂不可用")
            return (
                account.subject,
                not account.email_verified or not account.password_hash or account.temporary,
            )

    async def prepare_user(self, email: str, name: str) -> tuple[str, bool]:
        result = await self.invited_user(email)
        if result:
            return result
        try:
            subject, _ = await self.create_account(
                email, email, name or email.split("@")[0], None, secrets.token_hex(32)
            )
        except HTTPException as error:
            result = await self.invited_user(email)
            if error.status_code == 409 and result:
                return result
            raise
        return subject, True

    async def verified_email(self, subject: str, email: str) -> bool:
        async with self.database.sessions() as db:
            account = await db.get(LocalAccount, subject)
            return bool(
                account
                and account.enabled
                and account.email_verified
                and account.email == email.casefold()
            )

    async def configure_mail(self, settings: Settings) -> None:
        # Local mail always reads the published installation settings at delivery.
        pass

    async def mail_action(self, subject: str, action: str, destination: str) -> None:
        async with self.database.sessions.begin() as db:
            account = await db.get(LocalAccount, subject, with_for_update=True)
            if not account or not account.enabled or not account.email:
                raise HTTPException(409, "账号没有可用邮箱")
            if action == "activate" and account.password_hash and not account.temporary:
                action = "verify"
            account.mail_nonce = secrets.token_hex(24)
            link = (
                self.settings.app_url
                + "/local-login#"
                + urlencode(
                    {
                        "action": action,
                        "request": self.ticket(
                            action,
                            sub=subject,
                            email=account.email,
                            nonce=account.mail_nonce,
                            destination=destination,
                        ),
                    }
                )
            )
            settings = effective_mail(self, await db.get(Installation, 1))
            title = "验证邮箱" if action == "verify" else "设置账号密码"
            message = compose_mail(
                settings, account.email, title, "请在 30 分钟内完成操作。", link, title
            )
            try:
                await send_mail(settings, message)
            except OSError:
                raise HTTPException(502, "邮件发送失败，请稍后重试") from None

    async def activation(self, subject: str, *, organization_invite: bool = False) -> None:
        await self.mail_action(
            subject, "activate", "/organization-invite" if organization_invite else "/join"
        )

    async def verify_email(self, subject: str, destination: str) -> None:
        await self.mail_action(subject, "verify", destination)
