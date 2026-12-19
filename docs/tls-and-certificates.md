# TLS 与证书手册

`strict` 使用系统信任链；`custom-ca` 使用指定 CA 文件；`pinned` 同时检查 hostname 和精确 SHA-256 fingerprint。SAH Client 400 的证书长期过期时，只有 `allowExpired: true` 且 fingerprint 精确匹配才允许连接。TLS session cache 已关闭，避免复用连接时拿不到 peer certificate。

`http` 可用于仅允许读取的内网 SAP ADT 服务。HTTP 不执行证书检查，也不允许任何写入操作；推荐只在 VPN 或受控内网中使用。

每个系统通过 `connection.protocol: https` 或 `connection.protocol: http` 明确选择协议，`connection.port` 使用客户实际启用的对应 ADT 端口。一份配置可同时管理两种协议。HTTP 系统仍保留统一配置所需的 `tls` 字段，通常填写 `mode: strict`，连接时会跳过 TLS 处理。完整示例见 `config/systems.example.yaml`。

证书检查失败时先运行 `mcp-sap-adt-local.cmd doctor SAH`，不要把校验改为任意跳过。`insecure` 明确是只读模式，不能用于 ADT 或业务 API 写入。
