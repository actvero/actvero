from typing import Literal
from urllib.parse import urlsplit
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, JsonValue, field_validator

from app.core.outbound import endpoint
from app.modules.workbenches.schemas import DesktopWorkbenchPin


class ApplicationRegistration(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=100)
    origin: str = Field(max_length=500)
    enabled: bool = True
    workbenches: list[UUID] = Field(default_factory=list, max_length=500)
    mcp_services: list[UUID] = Field(default_factory=list, max_length=500)

    @field_validator("origin")
    @classmethod
    def https_origin(cls, value: str) -> str:
        parts = urlsplit(endpoint(value))
        if (
            parts.scheme != "https"
            or parts.path not in {"", "/"}
            or "\\" in value
            or "?" in value
            or "#" in value
            or "@" in parts.netloc
        ):
            raise ValueError("请输入业务后端的 HTTPS 源地址，只包含域名和可选端口")
        return value.rstrip("/")


class RegistrationUpdate(ApplicationRegistration):
    version: int = Field(ge=1)


class RegistrationView(RegistrationUpdate):
    id: UUID


class RegistrationSecret(BaseModel):
    application: RegistrationView
    secret: str


class BindingOption(BaseModel):
    id: UUID
    name: str
    application_id: UUID | None


class MemberApplicationCatalog(BaseModel):
    items: list[RegistrationView]
    workbenches: list[BindingOption]
    mcp_services: list[BindingOption]


class SecretRotation(BaseModel):
    version: int = Field(ge=1)


class AppIntrospection(BaseModel):
    token: str = Field(max_length=4096)


class AppIdentity(BaseModel):
    active: Literal[True] = True
    application_id: UUID
    user_id: UUID
    member_id: UUID
    organization_id: UUID
    name: str
    role: str
    scope: str
    resource_id: UUID
    expires_at: int


class InactiveGrant(BaseModel):
    active: Literal[False] = False


class BackendRequest(DesktopWorkbenchPin):
    method: Literal["GET", "POST", "PUT", "PATCH", "DELETE"] = "GET"
    path: str = Field(min_length=1, max_length=2048)
    body: JsonValue = None

    @field_validator("path")
    @classmethod
    def relative_path(cls, value: str) -> str:
        if (
            not value.startswith("/")
            or value.startswith("//")
            or "#" in value
            or "\\" in value
            or any(ord(c) <= 32 for c in value)
        ):
            raise ValueError("请使用以单个 / 开头的相对路径")
        return value


class BackendResponse(BaseModel):
    status: int
    data: JsonValue
