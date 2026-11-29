import secrets
from typing import Any, Literal
from urllib.parse import urlencode

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import RedirectResponse
from pydantic import BaseModel, Field, SecretStr
from sqlalchemy import or_, select

from app.modules.auth.local import LocalIdentity
from app.modules.auth.local_models import LocalAccount
from app.modules.auth.router import Mutation
from app.modules.auth.schemas import Message, PasswordAction
from app.modules.auth.service import (
    DB,
    address_key,
    authenticate,
    digest,
    limit,
    now,
    provider,
    session_for,
)
from app.modules.tenants.models import Installation
from app.modules.users.models import LoginIdentity

router = APIRouter(prefix="/api/v1/auth/local", tags=["auth"])


def local(request: Request) -> LocalIdentity:
    identity = provider(request)
    if not isinstance(identity, LocalIdentity):
        raise HTTPException(404, "当前实例未启用本地账号")
    return identity


@router.get("/.well-known/openid-configuration")
async def discovery(request: Request) -> dict[str, str]:
    issuer = local(request).settings.oidc_issuer
    return {"issuer": issuer, "authorization_endpoint": issuer + "/authorize"}


@router.get("/authorize", response_class=RedirectResponse)
async def authorize(request: Request, db: DB) -> RedirectResponse:
    identity = local(request)
    raw = request.query_params.get("request", "")
    proof = identity.read_ticket(raw, "login", 600)
    expected = {
        "client_id": proof["client"],
        "redirect_uri": proof["redirect"],
        "state": proof["state"],
        "code_challenge": proof["pkce"],
        "code_challenge_method": "S256",
        "response_type": "code",
    }
    if any(request.query_params.getlist(key) != [value] for key, value in expected.items()):
        raise HTTPException(400, "授权参数不匹配")
    params = {"request": raw, "continue": str(int(bool(proof.get("reuse_seconds"))))}
    if not proof["password"] and identity.prefers_enterprise(await db.get(Installation, 1)):
        params["method"] = "enterprise"
    return RedirectResponse(
        identity.settings.app_url + "/local-login#" + urlencode(params),
        status_code=303,
    )


class LoginTicket(BaseModel):
    ticket: SecretStr = Field(max_length=4096)


class LocalLogin(LoginTicket):
    username: str = Field(min_length=1, max_length=320)
    password: SecretStr = Field(min_length=1, max_length=128)
    new_password: SecretStr | None = Field(default=None, min_length=6, max_length=128)


class LoginResult(BaseModel):
    url: str | None = None
    change_password: bool = False


def complete_login(
    identity: LocalIdentity, attempt: dict[str, Any], subject: str, auth_time: float
) -> LoginResult:
    code = identity.ticket(
        "code",
        sub=subject,
        auth_time=auth_time,
        **{key: attempt[key] for key in ("client", "redirect", "pkce", "nonce")},
    )
    return LoginResult(
        url=attempt["redirect"]
        + "?"
        + urlencode({"state": attempt["state"], "code": code, "iss": identity.settings.oidc_issuer})
    )


@router.post("/continue")
async def continue_login(
    payload: LoginTicket, request: Request, db: DB, _: Mutation
) -> LoginResult:
    upstream = local(request)
    attempt = upstream.read_ticket(payload.ticket.get_secret_value(), "login", 600)
    max_age = attempt.get("reuse_seconds", 0)
    if not max_age or attempt["client"] not in {
        upstream.settings.desktop_client_id,
        upstream.settings.management_client_id,
    }:
        raise HTTPException(401, "本次登录需要重新验证密码")
    session, linked, _user = await authenticate(request, db)
    if (
        linked.issuer != upstream.settings.oidc_issuer
        or session.requires_reauth
        or not session.tokens
    ):
        raise HTTPException(401, "请重新验证密码")
    tokens = upstream.unseal(session.tokens)
    auth_time = float(tokens["auth_time"])
    if (
        "enterprise_auth_time" in tokens
        and not 0 <= now().timestamp() - float(tokens["enterprise_auth_time"]) <= max_age
    ):
        raise HTTPException(401, "请重新验证企业账号")
    if not 0 <= now().timestamp() - auth_time <= max_age:
        raise HTTPException(401, "请重新验证密码")
    return complete_login(upstream, attempt, linked.subject, auth_time)


@router.post("/login")
async def login(payload: LocalLogin, request: Request, db: DB, _: Mutation) -> LoginResult:
    identity = local(request)
    attempt = identity.read_ticket(payload.ticket.get_secret_value(), "login", 600)
    username = payload.username.strip().casefold()
    await limit(db, address_key(request, "local-login"), 40, 300)
    await limit(db, "local-login:" + digest(username), 12, 300)
    browser = None
    if attempt["client"] == identity.settings.web_client_id:
        browser = await session_for(request, db, lock=True)
        if not browser or browser.login_state != digest(attempt["state"]):
            raise HTTPException(400, "登录页面已过期，请重新登录")
    account = await db.scalar(
        select(LocalAccount)
        .where(or_(LocalAccount.username == username, LocalAccount.email == username))
        .with_for_update()
    )
    valid = await identity.check(
        account.password_hash if account else None, payload.password.get_secret_value()
    )
    if not valid or not account or not account.enabled or not account.password_hash:
        raise HTTPException(401, "登录名或密码不正确")
    if attempt["password"]:
        current = (
            await db.get(LoginIdentity, browser.identity_id)
            if browser and browser.identity_id
            else None
        )
        if not current or (current.issuer, current.subject) != (
            identity.settings.oidc_issuer,
            account.subject,
        ):
            raise HTTPException(403, "请使用当前登录账号修改密码")
    if account.temporary or attempt["password"]:
        if not payload.new_password:
            return LoginResult(change_password=True)
        if payload.new_password.get_secret_value() == payload.password.get_secret_value():
            raise HTTPException(422, "新密码与原密码相同")
        account.password_hash = await identity.hash(payload.new_password.get_secret_value())
        account.credentials_since = now()
        account.temporary = False
        account.mail_nonce = None
    result = complete_login(identity, attempt, account.subject, now().timestamp())
    await db.commit()
    return result


@router.post("/verify-email")
async def verify_contact(request: Request, db: DB, _browser: Mutation) -> Message:
    upstream = local(request)
    _, identity, _user = await authenticate(request, db)
    await limit(db, "local-verify:" + digest(identity.subject), 3, 600)
    await upstream.verify_email(identity.subject, "/account?tab=security")
    return Message(message="验证邮件已发送")


class Recovery(BaseModel):
    username: str = Field(min_length=1, max_length=320)


@router.post("/recover")
async def recover(payload: Recovery, request: Request, db: DB, _: Mutation) -> Message:
    identity = local(request)
    username = payload.username.strip().casefold()
    await limit(db, address_key(request, "local-recover"), 8, 300)
    await limit(db, "local-recover:" + digest(username), 3, 600)
    subject = await db.scalar(
        select(LocalAccount.subject).where(
            or_(LocalAccount.username == username, LocalAccount.email == username),
            LocalAccount.enabled.is_(True),
            LocalAccount.email_verified.is_(True),
        )
    )
    if subject:
        try:
            await identity.mail_action(subject, "reset", "/login")
        except HTTPException as error:
            if error.status_code not in {409, 502}:
                raise
    return Message(message="如果账号有已验证的邮箱，找回邮件将发送到该邮箱。")


class MailAction(BaseModel):
    action: Literal["reset", "activate", "verify"]
    ticket: SecretStr = Field(max_length=4096)
    password: SecretStr | None = Field(default=None, min_length=6, max_length=128)


@router.post("/mail-action")
async def complete_mail(
    payload: MailAction, request: Request, db: DB, _: Mutation
) -> PasswordAction:
    identity = local(request)
    proof = identity.read_ticket(payload.ticket.get_secret_value(), payload.action, 1800)
    account = await db.get(LocalAccount, proof["sub"], with_for_update=True)
    if (
        not account
        or not account.enabled
        or not account.mail_nonce
        or account.email != proof["email"]
        or not secrets.compare_digest(account.mail_nonce, proof["nonce"])
    ):
        raise HTTPException(400, "链接已失效，请重新申请")
    if payload.action != "verify":
        if not payload.password:
            raise HTTPException(422, "请设置新密码")
        account.password_hash = await identity.hash(payload.password.get_secret_value())
        account.temporary = False
        account.credentials_since = now()
    account.email_verified = True
    linked = await db.scalar(
        select(LoginIdentity).where(
            LoginIdentity.issuer == identity.settings.oidc_issuer,
            LoginIdentity.subject == account.subject,
        )
    )
    if linked:
        linked.email_verified = True
    account.mail_nonce = None
    await db.commit()
    return PasswordAction(url=proof["destination"])
