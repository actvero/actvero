"""Account operations shared by built-in and legacy authentication."""

import base64
import hashlib
import json
from abc import ABC, abstractmethod
from typing import Any, cast

from cryptography.fernet import Fernet
from fastapi import HTTPException

from app.core.config import Settings


def pkce(verifier: str) -> str:
    return base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")


class AccountProvider(ABC):
    def __init__(self, settings: Settings) -> None:
        self.settings = settings

    def cipher(self) -> Fernet:
        secret = self.settings.session_encryption_key
        if secret is None:
            raise HTTPException(503, "会话加密尚未配置，请联系部署维护人员")
        return Fernet(secret.get_secret_value().encode())

    def seal(self, value: dict[str, Any]) -> str:
        return self.cipher().encrypt(json.dumps(value).encode()).decode()

    def unseal(self, value: str) -> dict[str, Any]:
        return cast(dict[str, Any], json.loads(self.cipher().decrypt(value.encode())))

    async def create_initial_user(
        self, email: str, name: str, password: str, registration_marker: str
    ) -> str:
        subject, _ = await self.create_managed_user(
            email, name, password, registration_marker, "actvero_setup", temporary=False
        )
        return subject

    async def create_member_user(
        self, email: str, name: str, password: str, marker: str
    ) -> tuple[str, bool]:
        return await self.create_managed_user(
            email, name, password, marker, "actvero_member", temporary=True
        )

    async def create_invited_user(self, email: str, name: str, password: str, marker: str) -> str:
        subject, _ = await self.create_managed_user(
            email,
            name,
            password,
            marker,
            "actvero_invitation",
            temporary=False,
            email_verified=True,
        )
        return subject

    @abstractmethod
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
    ) -> tuple[str, bool]: ...
