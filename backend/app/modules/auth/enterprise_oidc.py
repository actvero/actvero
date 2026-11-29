"""Authorization-code OIDC for administrator-configured enterprise connections."""

import base64
from typing import Any, Literal
from urllib.parse import quote_plus, urlencode
from uuid import UUID

import httpx2
from authlib.oidc.core import CodeIDToken
from fastapi import HTTPException
from joserfc import jwt
from joserfc.jwk import KeySet
from pydantic import BaseModel, Field, SecretStr, field_validator

from app.core.config import Settings
from app.core.outbound import PinnedTransport, endpoint, origin, resolve
from app.modules.auth.provider import pkce
from app.modules.departments.directory_schedule import DirectorySchedule

EnrollmentMode = Literal["selected", "all"]


class EnterpriseConfig(BaseModel):
    preset: Literal["casdoor", "oidc"] = "casdoor"
    name: str = Field(default="Casdoor", min_length=1, max_length=60)
    issuer: str = Field(min_length=1, max_length=500)
    client_id: str = Field(min_length=1, max_length=255)
    organization_claim: str = Field(default="owner", pattern=r"^[A-Za-z][A-Za-z0-9_.-]{0,99}$")
    mappings: dict[str, UUID] = Field(min_length=1, max_length=500)
    enrollment_modes: dict[str, EnrollmentMode] = Field(default_factory=dict, max_length=500)
    enabled: bool = False
    default_login: Literal["local", "enterprise"] = "local"

    def enrollment(self, owner: str) -> EnrollmentMode:
        return self.enrollment_modes.get(owner, "selected") if self.preset == "casdoor" else "all"

    def directory_owner(self, tenant: UUID) -> str:
        owners = [owner for owner, target in self.mappings.items() if target == tenant]
        if not owners:
            raise HTTPException(403, "当前组织尚未绑定 Casdoor 组织")
        if len(owners) != 1:
            raise HTTPException(409, "请在身份与登录设置中为当前组织保留一个 Casdoor 组织")
        return owners[0]

    @field_validator("issuer")
    @classmethod
    def issuer_url(cls, value: str) -> str:
        endpoint(value)
        if any(c in value for c in ("\\", "@", "#", "?")):
            raise ValueError("签发地址无效")
        return value

    @field_validator("mappings")
    @classmethod
    def organizations(cls, value: dict[str, UUID]) -> dict[str, UUID]:
        if any(not k or k.strip() != k or len(k) > 255 for k in value):
            raise ValueError("外部组织标识无效")
        return value


class EnterpriseUpdate(EnterpriseConfig):
    directory_enabled: bool | None = None
    directory_schedule: DirectorySchedule | None = None
    directory_client_id: str | None = Field(default=None, min_length=1, max_length=255)
    directory_client_secret: SecretStr | None = Field(default=None, min_length=1, max_length=2048)
    client_secret: SecretStr | None = Field(default=None, min_length=1, max_length=2048)


class EnterpriseTenant(BaseModel):
    id: UUID
    name: str


class EnterpriseSettings(BaseModel):
    directory_enabled: bool = False
    directory_schedule: DirectorySchedule = Field(default_factory=DirectorySchedule)
    directory_client_id: str | None = None
    config: EnterpriseConfig | None
    redirect_uri: str
    tenants: list[EnterpriseTenant]


CALLBACK = "/api/v1/auth/enterprise/callback"


class EnterpriseOIDC:
    def __init__(self, settings: Settings, config: EnterpriseConfig):
        self.settings = settings
        self.config = config

    def http(self, *, max_bytes: int = 256_000) -> httpx2.AsyncClient:
        transport = PinnedTransport(
            self.config.issuer,
            lambda url: resolve(url, self.settings.identity_allowed_private_origins),
            max_bytes=max_bytes,
        )
        return httpx2.AsyncClient(
            transport=transport, trust_env=False, follow_redirects=False, timeout=8
        )

    async def metadata(self, http: httpx2.AsyncClient) -> dict[str, Any]:
        r = await http.get(self.config.issuer.rstrip("/") + "/.well-known/openid-configuration")
        r.raise_for_status()
        doc = r.json()
        if not isinstance(doc, dict) or doc.get("issuer") != self.config.issuer:
            raise ValueError("issuer mismatch")
        for key in ("authorization_endpoint", "token_endpoint", "jwks_uri"):
            url = endpoint(doc[key])
            if "\\" in url or origin(url) != origin(self.config.issuer):
                raise ValueError("endpoint origin mismatch")
        return doc

    async def keys(self, http: httpx2.AsyncClient, url: str) -> KeySet:
        result = await http.get(url)
        result.raise_for_status()
        keys = result.json()["keys"]
        usable = [
            k
            for k in keys
            if k.get("kty") == "RSA"
            and k.get("use", "sig") == "sig"
            and k.get("alg", "RS256") == "RS256"
            and "d" not in k
        ]
        if not usable:
            raise ValueError("no signing keys")
        return KeySet.import_key_set({"keys": usable})

    async def probe(self) -> None:
        async with self.http() as http:
            doc = await self.metadata(http)
            await self.keys(http, doc["jwks_uri"])

    async def authorize(self, state: str, nonce: str, verifier: str, force: bool) -> str:
        async with self.http() as http:
            doc = await self.metadata(http)
        return (
            str(doc["authorization_endpoint"])
            + "?"
            + urlencode(
                {
                    "client_id": self.config.client_id,
                    "redirect_uri": self.settings.app_url + CALLBACK,
                    "scope": "openid profile",
                    "response_type": "code",
                    "state": state,
                    "nonce": nonce,
                    "code_challenge": pkce(verifier),
                    "code_challenge_method": "S256",
                    **({"prompt": "login", "max_age": "0"} if force else {}),
                }
            )
        )

    async def exchange(self, code: str, nonce: str, verifier: str, secret: str) -> dict[str, Any]:
        async with self.http() as http:
            doc = await self.metadata(http)
            form = {
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": self.settings.app_url + CALLBACK,
                "code_verifier": verifier,
            }
            methods = doc.get("token_endpoint_auth_methods_supported", ["client_secret_basic"])
            auth_headers = {}
            if "client_secret_basic" in methods:
                auth_headers["Authorization"] = "Basic " + base64.b64encode(
                    (quote_plus(self.config.client_id) + ":" + quote_plus(secret)).encode()
                ).decode("ascii")
            elif "client_secret_post" in methods:
                form.update(client_id=self.config.client_id, client_secret=secret)
            else:
                raise ValueError("unsupported token endpoint authentication")
            response = await http.post(doc["token_endpoint"], data=form, headers=auth_headers)
            response.raise_for_status()
            tokens = response.json()
            keys = await self.keys(http, doc["jwks_uri"])
        decoded = jwt.decode(tokens["id_token"], keys, algorithms=["RS256"])
        claims = CodeIDToken(
            decoded.claims,
            decoded.header,
            options={
                "iss": {"essential": True, "value": self.config.issuer},
                "aud": {"essential": True, "value": self.config.client_id},
            },
            params={
                "nonce": nonce,
                "client_id": self.config.client_id,
                "access_token": tokens.get("access_token"),
            },
        )
        claims.validate(leeway=30)
        sub = claims.get("sub")
        if (
            not isinstance(sub, str)
            or not 0 < len(sub) <= 255
            or claims.get("nonce") != nonce
            or claims.get("azp", self.config.client_id) != self.config.client_id
            or (
                isinstance(claims["aud"], list) and len(claims["aud"]) > 1 and not claims.get("azp")
            )
        ):
            raise ValueError("invalid identity")
        if self.config.preset == "casdoor" and (
            claims.get("tokenType", "id-token") != "id-token"
            or claims.get("isForbidden")
            or claims.get("isDeleted")
        ):
            raise HTTPException(403, "企业账号不可用")
        return dict(claims)
