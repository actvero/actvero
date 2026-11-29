import asyncio
import json

import httpx2
from fastapi import HTTPException, Request

from app.modules.applications import authority
from app.modules.applications.schemas import BackendRequest, BackendResponse
from app.modules.auth.service import DB, provider
from app.modules.desktop.resources import WORKBENCH_CONFIG, authorize
from app.modules.mcp.network import client_factory


async def backend(body: BackendRequest, request: Request, db: DB) -> BackendResponse:
    actor = await authorize(request, db, WORKBENCH_CONFIG)
    board = await authority.workbench(db, actor, body.workbench_id, body.version_id, body.sha256)
    if not board:
        raise HTTPException(403, "当前成员无权使用此工作台版本")
    app = await authority.active_app(db, actor, board.member_application_id)
    scope = "workbench:read" if body.method == "GET" else "workbench:write"
    grant = authority.issue(
        request, app, actor, scope, board.id, release=str(body.version_id), sha=body.sha256
    )
    if body.method == "GET" and body.body is not None:
        raise HTTPException(422, "GET 请求不能携带正文")
    try:
        content = (
            json.dumps(body.body, ensure_ascii=False, allow_nan=False).encode()
            if body.body is not None
            else None
        )
    except (ValueError, RecursionError) as exc:
        raise HTTPException(422, "应用请求须使用有效 JSON") from exc
    if content and len(content) > 1024 * 1024:
        raise HTTPException(413, "请求正文超过 1 MiB")
    headers = {
        "Authorization": "Bearer " + grant,
        "Accept": "application/json",
        "Accept-Encoding": "identity",
    }
    if content is not None:
        headers["Content-Type"] = "application/json"
    factory = client_factory(app.origin, provider(request).settings)
    try:
        async with asyncio.timeout(20), factory() as client:
            async with client.stream(
                body.method, app.origin + body.path, headers=headers, content=content
            ) as upstream:
                if 300 <= upstream.status_code < 400:
                    raise HTTPException(502, "应用后端返回重定向，请检查应用地址")
                if upstream.headers.get("content-encoding", "identity") != "identity":
                    raise HTTPException(502, "应用后端须返回未压缩的 JSON")
                data = bytearray()
                async for chunk in upstream.aiter_bytes():
                    data.extend(chunk)
                    if len(data) > 1024 * 1024:
                        raise HTTPException(502, "应用响应超过 1 MiB")
                if not data:
                    return BackendResponse(status=upstream.status_code, data=None)
                # A diagnostic endpoint must never echo its authorization header to the renderer.
                value = json.loads(data)
                if grant in json.dumps(value, allow_nan=False):
                    raise HTTPException(502, "应用响应包含身份凭据")
                return BackendResponse(status=upstream.status_code, data=value)
    except (TimeoutError, httpx2.HTTPError, ValueError, RecursionError) as exc:
        raise HTTPException(502, "应用后端超时或未返回有效 JSON") from exc
