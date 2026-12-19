# mcp-sap-adt-local

本项目是本地运行的 SAP ADT + allowlisted OData MCP server。它保留旧的 `mcp-sap-assistant`，使用独立的 MCP 名称和独立配置，不包含试用期、激活码、机器码或远程 license 校验。

## macOS

macOS 使用系统 Keychain 保存随机 AES-256 密钥，SAP 密码只以 AES-GCM 密文写入
`~/Library/Application Support/mcp-sap-adt-local/credentials.json`。密码不写入 YAML、日志或 MCP 返回值。

需要 Node.js 20.18.1 或更新版本。克隆仓库后，在项目目录执行：

```bash
git clone https://github.com/xfxzy/mcp-sap-adt-local-private.git
cd mcp-sap-adt-local-private
cp config/systems.example.yaml config/systems.yaml
cp config/business-apis.example.yaml config/business-apis.yaml
npm ci
npm run check
npm run build
npm install --global .
```

编辑 `config/systems.yaml`，填入自己的 SAP 主机、客户端和账号，并按连接协议配置 TLS 与访问权限。然后在终端保存密码并检查连接：

```bash
mcp-sap-adt-local login <系统ID> --config config/systems.yaml
mcp-sap-adt-local doctor <系统ID> --config config/systems.yaml
```

Codex 配置 `~/.codex/config.toml`：

```toml
[mcp_servers.mcp-sap-adt-local]
command = "mcp-sap-adt-local"
args = ["serve"]

[mcp_servers.mcp-sap-adt-local.env]
MCP_SAP_SYSTEMS_CONFIG = "/完整路径/mcp-sap-adt-local/config/systems.yaml"
MCP_SAP_BUSINESS_APIS_CONFIG = "/完整路径/mcp-sap-adt-local/config/business-apis.yaml"
```

修改系统配置或安装包后，完全退出并重新打开 Codex 以重载 MCP。Windows 安装步骤见下文。

## 快速开始（Windows）

```powershell
git clone https://github.com/xfxzy/mcp-sap-adt-local-private.git
cd mcp-sap-adt-local-private
Copy-Item config/systems.example.yaml config/systems.yaml
Copy-Item config/business-apis.example.yaml config/business-apis.yaml
npm.cmd ci
.\scripts\install-local.ps1
.\scripts\register-codex.ps1
```

配置系统：`config/systems.yaml`。配置标准 OData API：`config/business-apis.yaml`。Windows 密码通过 DPAPI 凭据存储，不写入 YAML、日志或 MCP 返回值。

```powershell
mcp-sap-adt-local.cmd login SAH
mcp-sap-adt-local.cmd list-systems
mcp-sap-adt-local.cmd doctor SAH
mcp-sap-adt-local.cmd logout SAH
mcp-sap-adt-local.cmd trust-certificate SAH
mcp-sap-adt-local.cmd install-skills
```

旧服务器配置 `[mcp_servers.mcp-sap-assistant]` 不会被删除。注册后重启 Codex desktop，新的 server 名称是 `mcp-sap-adt-local`。

## 能力边界

- SAP 连接支持 HTTP 和 HTTPS，可在同一份 `config/systems.yaml` 中为每个客户分别设置 `connection.protocol` 和 `connection.port`。
- HTTPS 使用该系统的 TLS 策略；HTTP 支持只读查询，两个写入开关必须为 `false`。
- `config/systems.example.yaml` 提供两种协议的完整配置示例；端口填写客户实际启用的 ADT HTTP/HTTPS 端口。
- Windows 和 macOS 均支持核心 ADT、OData 与 ABAP 调试功能。SAP WebGUI 查询需要 Python 3.11+、Google Chrome 和 Playwright。桌面 SAP GUI 会话读取与截图目前仅支持 macOS SAP GUI for Java。

- 16 个既有只读工具，以及 `list_business_apis`、`inspect_business_api`、`read_business_entity`。
- Z/Y 程序只能按 prepare -> apply -> verify 流程创建、修改、激活和验证。
- 标准 OData 主数据按管理员 allowlist 读取和修改；每次写入都要求精确计划和 `approveWrite: true`，带 ETag 并独立回读。
- 生产系统强制只读；不支持直接写标准表、任意 URL、generic DELETE、标准对象修改、transport release。

详细操作见 `docs/install-and-operations.md`、`docs/tls-and-certificates.md`、`docs/read-tools.md`、`docs/zy-development.md`、`docs/odata-business-manual.md` 和 `docs/migration-and-rollback.md`。
