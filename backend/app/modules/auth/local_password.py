"""Interactive password recovery by the trusted instance operator."""

import argparse
import asyncio
from getpass import getpass

from sqlalchemy import select

from app.core.config import Settings
from app.core.database import Database
from app.modules.auth.local import hash_password
from app.modules.auth.local_models import LocalAccount
from app.modules.auth.service import now


async def reset(username: str) -> None:
    settings = Settings()
    if settings.identity_backend != "local":
        raise SystemExit("此实例未启用本地认证")
    database = Database(settings)
    try:
        password = getpass("新的临时密码：")
        if not 6 <= len(password) <= 128 or password != getpass("再次输入："):
            raise SystemExit("两次输入须一致，长度为 6 到 128 个字符")
        async with database.sessions.begin() as db:
            account = await db.scalar(
                select(LocalAccount)
                .where(
                    LocalAccount.username == username.strip().casefold(),
                    LocalAccount.enabled.is_(True),
                )
                .with_for_update()
            )
            if not account:
                raise SystemExit("本地账号不存在或已停用")
            account.password_hash = hash_password(password)
            account.temporary = True
            account.credentials_since = now()
            account.mail_nonce = None
        print("临时密码已设置，成员下次登录时须更改密码。")
    finally:
        await database.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="找回本地账号密码")
    parser.add_argument("username")
    asyncio.run(reset(parser.parse_args().username))
