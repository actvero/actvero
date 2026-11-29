import secrets
from typing import Any
from uuid import UUID, uuid4

import httpx2
from authlib.common.errors import AuthlibBaseError
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import RedirectResponse
from joserfc.errors import JoseError
from pydantic import BaseModel, Field, SecretStr
from sqlalchemy import select, text, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.auth.enterprise_oidc import (
    CALLBACK,
    EnterpriseConfig,
    EnterpriseOIDC,
    EnterpriseSettings,
    EnterpriseTenant,
    EnterpriseUpdate,
)
from app.modules.auth.identity import resolve_identity
from app.modules.auth.local import LocalIdentity
from app.modules.auth.local_models import EnterpriseIdentity, LocalAccount
from app.modules.auth.local_router import complete_login, local
from app.modules.auth.router import Mutation
from app.modules.auth.schemas import Message, PasswordAction
from app.modules.auth.service import DB, address_key, authenticate, digest, limit, now, session_for
from app.modules.departments.directory_schedule import DirectorySchedule
from app.modules.members.models import Membership
from app.modules.platform.access import require_system_grant, system_access
from app.modules.tenants.models import Installation, Tenant

router = APIRouter(tags=["enterprise-login"])
ADMIN = "/api/v1/platform/enterprise-login"
AUTH = "/api/v1/auth/enterprise"
PROTOCOL_ERRORS = (
    AuthlibBaseError,
    JoseError,
    httpx2.HTTPError,
    ValueError,
    TypeError,
    KeyError,
    AttributeError,
)


def stored(identity: LocalIdentity, install: Installation | None) -> dict[str, Any]:
    if install and install.enterprise_connection:
        return identity.unseal(install.enterprise_connection)
    return {}


def enabled(value: dict[str, Any]) -> EnterpriseConfig:
    if not value or not value["config"]["enabled"]:
        raise HTTPException(409, "企业登录未启用")
    return EnterpriseConfig.model_validate(value["config"])


async def settings_view(
    identity: LocalIdentity, db: AsyncSession, value: dict[str, Any]
) -> EnterpriseSettings:
    query = select(Tenant.id, Tenant.name).where(Tenant.active)
    if identity.settings.platform_edition == "community":
        query = query.where(
            Tenant.id
            == select(Installation.tenant_id).where(Installation.id == 1).scalar_subquery()
        )
    rows = (await db.execute(query.order_by(Tenant.name, Tenant.id))).all()
    return EnterpriseSettings(
        config=EnterpriseConfig.model_validate(value["config"]) if value else None,
        directory_enabled=bool(value.get("directory")),
        directory_schedule=DirectorySchedule.model_validate(
            (value.get("directory") or {}).get("schedule", {})
        ),
        directory_client_id=(value.get("directory") or {}).get("client_id"),
        redirect_uri=identity.settings.app_url + CALLBACK,
        tenants=[EnterpriseTenant(id=row.id, name=row.name) for row in rows],
    )


@router.get(ADMIN)
async def settings(request: Request, db: DB) -> EnterpriseSettings:
    await system_access(request, db)
    identity = local(request)
    return await settings_view(identity, db, stored(identity, await db.get(Installation, 1)))


async def probe(identity: LocalIdentity, config: EnterpriseConfig) -> None:
    try:
        await EnterpriseOIDC(identity.settings, config).probe()
    except PROTOCOL_ERRORS:
        raise HTTPException(
            422, "无法验证 OIDC 发现文档或签名公钥，请检查身份服务地址与签名设置"
        ) from None


@router.post(ADMIN + "/test")
async def test_connection(
    config: EnterpriseConfig, request: Request, db: DB, _: Mutation
) -> Message:
    await system_access(request, db)
    await probe(local(request), config)
    return Message(message="已验证发现文档与签名公钥")


@router.put(ADMIN)
async def save(
    payload: EnterpriseUpdate, request: Request, db: DB, _: Mutation
) -> EnterpriseSettings:
    actor = await system_access(request, db)
    identity = local(request)
    config = EnterpriseConfig.model_validate(payload.model_dump(exclude={"client_secret"}))
    if config.issuer.rstrip("/") == identity.settings.oidc_issuer.rstrip("/"):
        raise HTTPException(422, "请选择外部身份服务")
    if config.enabled:
        await probe(identity, config)
    install = await db.get(Installation, 1, with_for_update=True, populate_existing=True)
    if not install:
        raise HTTPException(409, "请先完成初始化")
    await require_system_grant(request, db, actor)
    old = stored(identity, install)
    ids = set(config.mappings.values())
    if config.preset == "casdoor" and len(ids) != len(config.mappings):
        raise HTTPException(422, "每个 Actvero 组织只能绑定一个 Casdoor 组织")
    if config.enrollment_modes.keys() - config.mappings.keys():
        raise HTTPException(422, "成员开通方式必须对应已绑定的组织")
    if (
        "enrollment_modes" not in payload.model_fields_set
        and old
        and old["config"].get("preset", "casdoor") == config.preset
        and old["config"]["issuer"] == config.issuer
    ):
        config.enrollment_modes = {
            k: v
            for k, v in old["config"].get("enrollment_modes", {}).items()
            if k in config.mappings and old["config"]["mappings"].get(k) == str(config.mappings[k])
        }
    valid = set(await db.scalars(select(Tenant.id).where(Tenant.id.in_(ids), Tenant.active)))
    if identity.settings.platform_edition == "community" and ids != {install.tenant_id}:
        raise HTTPException(422, "社区版只能映射到本实例的组织")
    if config.enabled and ids != valid:
        raise HTTPException(422, "映射目标必须为有效的组织")
    secret = payload.client_secret.get_secret_value() if payload.client_secret else None
    if (
        not secret
        and old
        and all(old["config"][k] == getattr(config, k) for k in ("issuer", "client_id"))
    ):
        secret = old["secret"]
    if not secret:
        raise HTTPException(422, "请填写此应用的客户端密钥")
    value: dict[str, Any] = {
        "secret": secret,
        "revision": str(uuid4()),
    }
    # Never carry machine credentials to a different issuer or application.
    same = bool(
        old
        and old["config"]["issuer"] == config.issuer
        and old["config"]["client_id"] == config.client_id
    )
    if not config.enabled:
        config.default_login = "local"
    elif same and "default_login" not in payload.model_fields_set:
        config.default_login = EnterpriseConfig.model_validate(old["config"]).default_login
    value["config"] = config.model_dump(mode="json")
    previous = old.get("directory") if same else None
    if payload.directory_enabled and (
        config.preset != "casdoor" or config.organization_claim != "owner"
    ):
        raise HTTPException(422, "通讯录同步需要 Casdoor 与 owner 组织字段")
    if config.preset == "casdoor" and config.organization_claim == "owner":
        if payload.directory_enabled is None and previous:
            value["directory"] = previous
        elif payload.directory_enabled:
            client = payload.directory_client_id
            directory_secret = (
                payload.directory_client_secret.get_secret_value()
                if payload.directory_client_secret
                else None
            )
            if client and not directory_secret and previous and previous.get("client_id") == client:
                directory_secret = previous.get("secret")
            if bool(client) != bool(directory_secret):
                raise HTTPException(422, "请同时填写通讯录客户端 ID 和密钥")
            value["directory"] = {"client_id": client, "secret": directory_secret}
    directory = value.get("directory")
    prior_schedule = DirectorySchedule.model_validate(
        (old.get("directory") or {}).get("schedule", {})
    )
    if not directory and payload.directory_schedule and payload.directory_schedule.enabled:
        raise HTTPException(422, "请先接入通讯录，再开启定时同步")
    schedule = DirectorySchedule()
    if directory:
        schedule = payload.directory_schedule or (
            prior_schedule if previous else DirectorySchedule()
        )
        value["directory"] = {**directory, "schedule": schedule.model_dump()}
    old_mapping = old.get("config", {}).get("mappings", {})
    previous_targets = {UUID(t) for t in old_mapping.values()} if prior_schedule.enabled else set()
    scheduled = ids if schedule.enabled else set()
    if removed := previous_targets - scheduled:
        await db.execute(
            update(Tenant).where(Tenant.id.in_(removed)).values(directory_sync_due=None)
        )
    if schedule.enabled:
        replan = (
            ids
            if not previous or schedule != prior_schedule
            else {t for owner, t in config.mappings.items() if old_mapping.get(owner) != str(t)}
        )
        if replan:
            await db.execute(
                update(Tenant)
                .where(Tenant.id.in_(replan))
                .values(directory_sync_due=schedule.next_due(now()))
            )
    install.enterprise_connection = identity.seal(value)
    await db.commit()
    return await settings_view(identity, db, value)


class EnterpriseOption(BaseModel):
    name: str | None = None
    linked: bool = False


@router.get(AUTH + "/option")
async def option(request: Request, db: DB) -> EnterpriseOption:
    identity = local(request)
    value = stored(identity, await db.get(Installation, 1))
    if not value or not value["config"]["enabled"]:
        return EnterpriseOption()
    browser = await session_for(request, db)
    linked = False
    if browser and browser.identity_id:
        _, login, _ = await authenticate(request, db)
        linked = bool(
            await db.scalar(
                select(EnterpriseIdentity.subject).where(
                    EnterpriseIdentity.local_subject == login.subject,
                    EnterpriseIdentity.issuer == value["config"]["issuer"],
                )
            )
        )
    return EnterpriseOption(name=value["config"]["name"], linked=linked)


class EnterpriseStart(BaseModel):
    ticket: SecretStr | None = Field(default=None, max_length=4096)
    password: SecretStr | None = Field(default=None, min_length=1, max_length=128)


@router.post(AUTH + "/start")
async def start(
    payload: EnterpriseStart, request: Request, db: DB, browser: Mutation
) -> PasswordAction:
    identity = local(request)
    await limit(db, address_key(request, "enterprise-login"), 30, 300)
    value = stored(identity, await db.get(Installation, 1))
    config = enabled(value)
    state, nonce, verifier = (secrets.token_urlsafe(32) for _ in range(3))
    flow: dict[str, Any] = {
        "state": digest(state),
        "revision": value["revision"],
        "nonce": nonce,
        "verifier": verifier,
        "started": now().timestamp(),
    }
    if payload.ticket is not None:
        ticket = payload.ticket.get_secret_value()
        attempt = identity.read_ticket(ticket, "login", 600)
        if attempt["password"]:
            raise HTTPException(400, "修改本地密码请使用本地账号")
        if attempt["client"] == identity.settings.web_client_id:
            if browser.login_state != digest(attempt["state"]) or not browser.login_data:
                raise HTTPException(400, "登录请求已过期")
            force = browser.requires_reauth or identity.unseal(browser.login_data).get(
                "force_login", False
            )
        else:
            # Native clients need a fresh upstream proof even when no Web session is available.
            force = True
        flow["ticket"] = ticket
    else:
        _, login, _ = await authenticate(request, db)
        await limit(db, "enterprise-link:" + digest(login.subject), 8, 300)
        account = await db.get(LocalAccount, login.subject)
        if (
            not payload.password
            or not account
            or account.temporary
            or not await identity.check(account.password_hash, payload.password.get_secret_value())
        ):
            raise HTTPException(403, "请验证当前账号的本地密码")
        flow["link"] = login.subject
        force = True
    flow["force"] = force
    try:
        url = await EnterpriseOIDC(identity.settings, config).authorize(
            state, nonce, verifier, force
        )
    except PROTOCOL_ERRORS:
        raise HTTPException(502, "暂时无法连接企业登录服务") from None
    current = await session_for(request, db, lock=True)
    if (
        not current
        or current.id != browser.id
        or current.csrf != request.headers.get("x-csrf-token")
    ):
        raise HTTPException(409, "登录会话已变化")
    current.enterprise_flow = identity.seal(flow)
    await db.commit()
    return PasswordAction(url=url)


async def provision(
    db: AsyncSession,
    identity: LocalIdentity,
    config: EnterpriseConfig,
    claims: dict[str, Any],
    link: str | None,
    *,
    directory_grant: bool = False,
) -> tuple[str, UUID]:
    group = claims.get(config.organization_claim)
    if not isinstance(group, str):
        raise HTTPException(403, "企业账号未匹配到已启用的组织")
    target = config.mappings.get(group)
    if not target or not await db.scalar(
        select(Tenant.active).where(Tenant.id == target).with_for_update(read=True)
    ):
        raise HTTPException(403, "企业账号未匹配到已启用的组织")
    if config.preset == "casdoor" and not directory_grant:
        config.directory_owner(target)
    subject = claims["sub"]
    await db.execute(
        text("SELECT pg_advisory_xact_lock(hashtext(:key))"), {"key": config.issuer + "|" + subject}
    )
    binding = await db.get(EnterpriseIdentity, (config.issuer, subject))
    if binding and link and binding.local_subject != link:
        raise HTTPException(409, "企业身份已绑定其他账号")
    allow_new = directory_grant or config.enrollment(group) == "all"
    if not binding and not link and not allow_new:
        raise HTTPException(403, "请联系组织管理员开通此成员")
    if not binding:
        if link:
            account = await db.get(LocalAccount, link, with_for_update=True)
            if (
                not account
                or not account.enabled
                or await db.scalar(
                    select(EnterpriseIdentity.subject).where(
                        EnterpriseIdentity.local_subject == link
                    )
                )
            ):
                raise HTTPException(409, "当前账号已有企业身份或已停用")
        else:
            account = LocalAccount(
                username="oidc-" + uuid4().hex,
                name=str(claims.get("name") or claims.get("preferred_username") or "企业成员")[
                    :200
                ],
            )
            db.add(account)
            await db.flush()
        binding = EnterpriseIdentity(
            issuer=config.issuer, subject=subject, local_subject=account.subject
        )
        db.add(binding)
    account = await db.get(LocalAccount, binding.local_subject)
    if not account or not account.enabled or account.temporary:
        raise HTTPException(403, "本地账号暂不可用")
    _, user = await resolve_identity(
        db,
        identity.settings.oidc_issuer,
        {
            "sub": account.subject,
            "name": account.name,
            "email": account.email,
            "email_verified": account.email_verified,
        },
    )
    if allow_new:
        await db.execute(
            insert(Membership)
            .values(
                tenant_id=target,
                user_id=user.id,
                role="member",
                status="active",
                source="enterprise",
            )
            .on_conflict_do_nothing(index_elements=["tenant_id", "user_id"])
        )
    member = await db.scalar(
        select(Membership)
        .where(Membership.tenant_id == target, Membership.user_id == user.id)
        .with_for_update()
    )
    if not member or member.status != "active" or member.source == "platform":
        raise HTTPException(403, "组织成员资格不可用")
    return account.subject, target


@router.get(CALLBACK, response_class=RedirectResponse)
async def callback(request: Request, db: DB) -> RedirectResponse:
    identity = local(request)
    browser = await session_for(request, db, lock=True)
    fail = "/login?error=callback"

    def redirect(url: str) -> RedirectResponse:
        return RedirectResponse(
            url, 303, headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}
        )

    if not browser or not browser.enterprise_flow or browser.enterprise_flow.startswith("used:"):
        return redirect(fail)
    flow = identity.unseal(browser.enterprise_flow)
    state = request.query_params.get("state", "")
    if not secrets.compare_digest(digest(state), flow["state"]):
        return redirect(fail)
    if flow.get("link"):
        fail = "/account?tab=security&enterprise=error"
    consumed = "used:" + flow["state"]
    browser.enterprise_flow = consumed
    await db.commit()
    try:
        value = stored(identity, await db.get(Installation, 1))
        config = enabled(value)
        if (
            value["revision"] != flow["revision"]
            or now().timestamp() - flow["started"] > 600
            or request.query_params.get("error")
            or request.query_params.get("iss", config.issuer) != config.issuer
        ):
            return redirect(fail)
        code = request.query_params.get("code", "")
        if not code or len(code) > 4096:
            return redirect(fail)
        claims = await EnterpriseOIDC(identity.settings, config).exchange(
            code, flow["nonce"], flow["verifier"], value["secret"]
        )
        # Only an upstream authentication during this attempt satisfies forced reauthentication.
        if (
            flow["force"]
            and not flow["started"] - 30
            <= float(claims.get("auth_time", 0))
            <= now().timestamp() + 30
        ):
            return redirect(fail)
        if flow.get("link"):
            _, login, _ = await authenticate(request, db)
            if login.subject != flow["link"]:
                return redirect(fail)
        current = await session_for(request, db, lock=True)
        if not current or current.id != browser.id or current.enterprise_flow != consumed:
            return redirect(fail)
        locked = await db.get(
            Installation, 1, with_for_update={"read": True}, populate_existing=True
        )
        if stored(identity, locked).get("revision") != flow["revision"]:
            return redirect(fail)
        if flow.get("link"):
            await provision(db, identity, config, claims, flow["link"])
            result = "/account?tab=security&enterprise=linked"
        else:
            attempt = identity.read_ticket(flow["ticket"], "login", 600)
            web = attempt["client"] == identity.settings.web_client_id
            if web and (current.login_state != digest(attempt["state"]) or not current.login_data):
                return redirect(fail)
            subject, target = await provision(db, identity, config, claims, None)
            if web and current.login_data:
                current.login_data = identity.seal(
                    {
                        **identity.unseal(current.login_data),
                        "enterprise_tenant": str(target),
                        "enterprise_auth_time": claims.get("auth_time", 0),
                    }
                )
            result = complete_login(identity, attempt, subject, now().timestamp()).url or fail
        current.enterprise_flow = None
        await db.commit()
        return redirect(result)
    except HTTPException as error:
        await db.rollback()
        if error.status_code == 403 and not flow.get("link"):
            return redirect("/login?error=enterprise_access")
        return redirect(fail)
    except PROTOCOL_ERRORS:
        await db.rollback()
        return redirect(fail)
