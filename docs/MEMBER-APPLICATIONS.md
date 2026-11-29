# 应用成员鉴权

组织管理员在「组织管理 → 应用」登记业务后端。工作台开发者和 MCP 服务开发者可让已登录的成员通过 Actvero 访问这个后端。后端取得当前组织、成员和调用来源，用这些信息隔离数据并检查业务权限。成员可通过本地账号或组织配置的 Casdoor 登录 Actvero。

## 登记后端

1. 准备 Actvero 服务端能访问的专用 HTTPS 源地址，例如 `https://business.example.com`。同一源下的路径属于同一应用信任范围。内网地址由部署者按现有 MCP 私网来源配置放行。
2. 在「应用」选择「登记应用」，填写名称和后端源地址。关联本组织的工作台。要关联 MCP，请先创建远程 MCP 服务，认证方式选「应用成员身份」，服务地址须与业务后端同源。
3. 保存后，将应用 ID、身份验证地址、服务端密钥写入后端的环境变量。密钥只显示一次。「轮换密钥」后立即更新后端配置。
4. 在 MCP 管理页刷新工具目录、确认开放的能力并启用服务。工作台沿用其发布和成员可见范围。

## 验证每个请求

Actvero 向业务后端发送 `Authorization: Bearer <短时成员凭据>`。后端将该凭据放在 JSON 字段 `token` 中，向登记时显示的 `POST /api/v1/applications/introspect` 验证地址请求身份。这个请求的 Authorization Bearer 使用应用自己的服务端密钥。仅对返回 `active: true` 且应用 ID 和调用范围匹配的请求执行业务操作。验证失败或服务不可用时拒绝请求。每次操作都验证，成员或资源撤权后即生效。凭据有效期为两分钟。

验证结果提供 `organization_id`、`member_id`、`user_id`、`name`、`role`、`scope`、`resource_id` 和过期时间。数据库查询应使用验证结果中的组织 ID。组织角色表示该成员在 Actvero 中的角色。审批、账簿、记录所有权等业务权限仍由后端检查。MCP 的目录发现使用 `mcp:discover`，实际调用使用 `mcp:invoke`，业务后端须按操作区分权限并允许调用流程中的协议初始化与目录读取。

[FastAPI 接入模块](../integrations/member-app/actvero_auth.py)使用 `ACTVERO_INTROSPECTION_URL`、`ACTVERO_APPLICATION_ID` 和 `ACTVERO_APPLICATION_SECRET`。将模块放入业务后端，安装 FastAPI、Pydantic 2 和 httpx 即可引入。

```python
from typing import Annotated
from fastapi import Depends, FastAPI
from actvero_auth import Member, require_member

app = FastAPI()

@app.get("/api/me")
async def me(member: Annotated[Member, Depends(require_member("workbench:read"))]):
    return {"organization": member.organization_id, "name": member.name}
```

## 工作台发起请求

在已安装的平台发布版本中，客户端组件调用 `await workbench.backend({ path: '/api/me' })`。结果包含业务 HTTP 状态码 `status` 和 JSON 正文 `data`。需要修改数据时传入 `method` 和 JSON `body`。GET 使用 `workbench:read`，POST、PUT、PATCH 和 DELETE 使用 `workbench:write`。授权或传输失败会抛出异常。只支持同源相对路径和 JSON，每个请求和响应正文上限为 1 MiB。业务操作失败时请按返回状态处理。

工作台和 MCP 可以关联同一个登记应用。组织切换后按新组织的关联和成员资格访问。MCP 成员鉴权适用于交互式成员会话，后台健康探测没有成员上下文。外部系统以自身身份调用 Actvero 能力请使用[系统集成](APPLICATION-INTEGRATIONS.md)。

已有 Odoo 网页继续使用其配置的 Casdoor 登录流程和 Odoo 会话。要在 Odoo 的业务 API 中使用上述成员凭据，需要相应的服务端适配。
