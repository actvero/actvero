"""FastAPI 业务后端接入示例。环境变量由应用部署者配置。"""

import os
from typing import Annotated
from urllib.parse import urlsplit
from uuid import UUID

import httpx
from fastapi import Depends, HTTPException
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, ValidationError


class Member(BaseModel):
    application_id: UUID
    user_id: UUID
    organization_id: UUID
    member_id: UUID
    resource_id: UUID
    name: str
    role: str
    scope: str


bearer = HTTPBearer(auto_error=False)


def require_member(scope: str):
    url = os.environ["ACTVERO_INTROSPECTION_URL"]
    if urlsplit(url).scheme != "https":
        raise ValueError("请配置 Actvero 验证地址的 HTTPS 入口")
    app_id = UUID(os.environ["ACTVERO_APPLICATION_ID"])
    secret = os.environ["ACTVERO_APPLICATION_SECRET"]

    async def verify(
        auth: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
    ) -> Member:
        if not auth or auth.scheme.lower() != "bearer":
            raise HTTPException(401, "需要成员凭据")
        try:
            async with httpx.AsyncClient(
                timeout=5, trust_env=False, follow_redirects=False
            ) as client:
                response = await client.post(
                    url,
                    headers={"Authorization": f"Bearer {secret}"},
                    json={"token": auth.credentials},
                )
                response.raise_for_status()
                data = response.json()
            if data.get("active") is not True:
                raise HTTPException(401, "成员身份已失效")
            member = Member.model_validate(data)
        except (httpx.HTTPError, ValidationError, ValueError, AttributeError):
            raise HTTPException(503, "暂时无法验证成员身份") from None
        if member.application_id != app_id or member.scope != scope:
            raise HTTPException(403, "此成员凭据不适用于当前操作")
        return member

    return verify
