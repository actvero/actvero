"""Read the mapped Casdoor organization's directory through its service identity."""

import asyncio
from collections.abc import AsyncIterator
from dataclasses import dataclass
from graphlib import CycleError, TopologicalSorter
from typing import Any

import httpx2
from fastapi import HTTPException

from app.modules.auth.enterprise_oidc import EnterpriseOIDC

PAGE_SIZE = 50


@dataclass(frozen=True)
class DirectoryGroup:
    name: str
    parent: str | None


@dataclass(frozen=True)
class DirectoryPerson:
    name: str
    disabled: bool
    groups: frozenset[str]
    username: str


@dataclass(frozen=True)
class Directory:
    groups: dict[str, DirectoryGroup]
    people: dict[str, DirectoryPerson]


def invalid() -> HTTPException:
    return HTTPException(502, "Casdoor 通讯录不完整、组织不匹配或标识重复，请核对后重试")


def string(value: Any, limit: int) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > limit:
        raise invalid()
    return value


async def pages(
    http: httpx2.AsyncClient, url: str, owner: str, token: str
) -> AsyncIterator[dict[str, Any]]:
    seen = 0
    page = 1
    total = None
    while total is None or seen < total:
        response = await http.get(
            url,
            params={
                "owner": owner,
                "p": page,
                "pageSize": PAGE_SIZE,
                "sortField": "name",
                "sortOrder": "ascend",
            },
            headers={"Authorization": "Bearer " + token},
        )
        response.raise_for_status()
        data = response.json()
        if not isinstance(data, dict) or data.get("status") != "ok":
            raise HTTPException(502, "Casdoor 未授权读取通讯录，请检查服务应用的数据权限")
        rows = data.get("data")
        count = data.get("data2")
        if "data" in data and rows is None and count == 0:
            rows = []
        if (
            type(count) is not int
            or count < 0
            or (total is not None and total != count)
            or not isinstance(rows, list)
            or len(rows) != min(PAGE_SIZE, count - seen)
        ):
            raise invalid()
        total = count
        for row in rows:
            if not isinstance(row, dict) or row.get("owner") != owner:
                raise invalid()
            yield row
        seen += len(rows)
        page += 1


async def read_directory(
    oidc: EnterpriseOIDC, owner: str, client_id: str, secret: str
) -> Directory:
    base = oidc.config.issuer.rstrip("/") + "/api/"
    groups: dict[str, DirectoryGroup] = {}
    parents: dict[str, list[str]] = {}
    disabled_groups: set[str] = set()
    people: dict[str, DirectoryPerson] = {}
    try:
        async with asyncio.timeout(90), oidc.http(max_bytes=4_000_000) as http:
            doc = await oidc.metadata(http)
            token_response = await http.post(
                doc["token_endpoint"],
                auth=(client_id, secret),
                data={"grant_type": "client_credentials"},
            )
            token_response.raise_for_status()
            body = token_response.json()
            token = body.get("access_token") if isinstance(body, dict) else None
            if not isinstance(token, str) or not token:
                raise HTTPException(502, "Casdoor 未签发服务令牌，请检查通讯录客户端凭据")
            async for record in pages(http, base + "get-groups", owner, token):
                key = string(record.get("name"), 100)
                if key in parents:
                    raise invalid()
                parent = record.get("parentId")
                # Casdoor uses the organization name as the parent of a top-level group.
                parents[key] = [string(parent, 100)] if parent and parent != owner else []
                if record.get("isEnabled") is False:
                    disabled_groups.add(key)
                if str(record.get("type", "")).casefold() == "department":
                    groups[key] = DirectoryGroup(
                        string(record.get("displayName") or key, 100).strip(), None
                    )
            # Some deployments mix ordinary groups with department nodes in the same tree.
            nearest: dict[str, str | None] = {}
            for key in TopologicalSorter(parents).static_order():
                if key not in parents:
                    raise invalid()
                parent = parents[key][0] if parents[key] else None
                ancestor = nearest.get(parent) if parent else None
                if parent in disabled_groups:
                    disabled_groups.add(key)
                if key in disabled_groups:
                    groups.pop(key, None)
                if key in groups:
                    groups[key] = DirectoryGroup(groups[key].name, ancestor)
                nearest[key] = key if key in groups else ancestor
            async for record in pages(http, base + "get-users", owner, token):
                subject = string(record.get("id"), 255)
                if (
                    subject in people
                    or type(record.get("isForbidden")) is not bool
                    or type(record.get("isDeleted", False)) is not bool
                    or "groups" not in record
                ):
                    raise invalid()
                affiliations = record["groups"] if record["groups"] is not None else []
                if not isinstance(affiliations, list):
                    raise invalid()
                departments = set()
                for item in affiliations:
                    key = string(item, 356).removeprefix(owner + "/")
                    if key not in parents or item != owner + "/" + key:
                        raise invalid()
                    if key in groups:
                        departments.add(key)
                people[subject] = DirectoryPerson(
                    string(record.get("displayName") or record.get("name"), 200).strip(),
                    record["isForbidden"] or record.get("isDeleted", False),
                    frozenset(departments),
                    string(record.get("name") or subject, 255),
                )
    except CycleError:
        raise HTTPException(422, "Casdoor 部门包含循环层级") from None
    except (httpx2.HTTPError, TimeoutError, ValueError, KeyError, TypeError) as exc:
        raise HTTPException(
            502, "读取 Casdoor 通讯录失败，请检查服务应用授权、网络和组织标识"
        ) from exc
    return Directory(groups, people)
