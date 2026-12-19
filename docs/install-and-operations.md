# 安装与启动手册

## 0. 支持平台

- Windows 10/11：使用当前 Windows 用户的 DPAPI 保护 SAP 凭据。
- macOS：使用登录 Keychain 中的随机 AES-256 密钥保护 SAP 凭据文件。
- 两个平台共用 `config/systems.yaml`、`config/business-apis.yaml`、MCP 工具和三个 SAP skills；Windows DPAPI 密文不能直接复制到 macOS。

## 1. 安装依赖

在项目目录执行 `npm.cmd ci`、`npm.cmd run check`、`npm.cmd run build`。完整安装脚本会先执行这些检查，再 `npm pack` 并安装生成的 tarball。

## 2. 配置 SAP 系统

首次安装时，复制 `config/systems.example.yaml` 为 `config/systems.yaml`。已有客户配置时，在现有文件的 `systems` 数组下追加新客户条目。填写每个客户的 protocol、host、port、client、username、TLS policy、访问开关和 `businessApis.enabledProfiles`。系统 ID 可配置，不限制为 SAH Client 400。

`connection.protocol` 填 `https` 或 `http`，`connection.port` 填客户提供的对应 ADT 服务端口；同一份配置可同时包含两种协议的系统。示例中的 `HTTP_CUSTOMER` 是待替换的模板，不要直接加入实际客户清单。

HTTP 客户的 `adtDevelopmentWrite` 和 `businessApiWrite` 必须均为 `false`；`tls: { mode: strict }` 字段保留，但 HTTP 不执行证书检查。HTTPS 非生产系统可打开上述写入开关。生产环境即使配置为 true 也会被 schema 拒绝。过期证书只应使用精确 SHA-256 fingerprint 的 `pinned` 模式，并保留 hostname 检查；不要使用 `insecure` 写入。

新增客户后，运行 `login <系统ID>` 保存密码，再运行 `doctor <系统ID>` 验证连接；重载 Codex 的 MCP 后，新条目即可通过 `list_systems` 查看，并用 `set_active_systems` 选择连接。

### 使用同一个 MCP 调试不同客户

在已获准调试的非生产系统条目中加入 `debugging: {}`。重载 MCP 后，`list_systems` 会标记已启用的系统。用 `set_active_systems` 选择本次系统，调用调试工具时传该系统的 `systemId`。

`abap_debug` 默认等待当前 SAP 登录账号触发指定业务动作。断点命中后，`abap_debug_session` 使用相同的 `systemId` 和返回的会话 ID 读取变量、内表和调用栈，或执行单步。调试结束时用 `action: end` 释放会话。`abap_breakpoints` 可确认清理结果。

有 ADT 执行权限的系统可以按需配置 `debugging.autoTriggers`（`http` 或 `unittest`）。`abap_debug_report` 使用 `debugging.reports` 中指定的报表、断点行号和活动源码 SHA-256，按报表默认参数启动。计算摘要前，将 CRLF 统一为 LF 并移除源码两端空白。选择屏幕和 ALV 按钮仍由对应的 SAP 业务入口触发。

调试引擎来自 [ADAM](https://github.com/ClementRingot/ADAM/tree/6bbeac90fcae95cfee34f7904a96362659d42442)，以 MIT 许可证随包提供。它复用同一个 MCP 的 SAP 连接、凭据与 TLS 配置。

### WebGUI 查询与显示报表

有 SAP WebGUI HTTPS 服务的系统，可以在现有系统条目中加入 `webgui`。重启 MCP 后，`list_systems` 会显示启用状态。SAP 账号需有对应事务码的显示权限。

Windows 和 macOS 都需要 Google Chrome 和 Python 3.11 或更高版本。一次性安装浏览器助手。

macOS：

```bash
sap_webgui_dir="$HOME/Library/Application Support/mcp-sap-adt-local/webgui"
python3 -m venv "$sap_webgui_dir/venv"
"$sap_webgui_dir/venv/bin/python" -m pip install -r scripts/webgui/requirements.txt
```

Windows PowerShell：

```powershell
$sapWebGuiDir = Join-Path $env:LOCALAPPDATA 'mcp-sap-adt-local\webgui'
py -3.11 -m venv (Join-Path $sapWebGuiDir 'venv')
& (Join-Path $sapWebGuiDir 'venv\Scripts\python.exe') -m pip install -r scripts/webgui/requirements.txt
```

```yaml
    webgui:
      language: EN
      dateFormat: "%Y/%m/%d"
      displayReports: []
```

可选登录语言为 EN、DE、IT。查询日期输入 `YYYY-MM-DD`，`dateFormat` 对应 SAP 用户的日期格式。使用自定义 CA 时，Chrome 也需信任该 CA。浏览器随工具调用启动，空闲两分钟后关闭。

- `sap_sm37_lookup` 按作业名、用户和日期找作业，命中一条时尝试读日志。省略状态时采用 SAP 初始筛选。
- `sap_slg1_lookup` 按对象、子对象、外部标识和日期找应用日志。可以传入返回的 `logNumber` 读取该日志的消息。
- `sap_spro_search` 按登录语言查找 SAP Reference IMG 的活动和所属模块。页面显示父节点时，结果也会带上父节点。
- `sap_gui_run_report` 执行 `displayReports` 中指定的非生产系统显示事务，并读取结果。选择字段重名时用返回的字段 ID。业务按钮的触发仍取决于对应业务入口。

日志与 IMG 搜索返回页面中能读取的行。查询范围大时请缩小筛选条件。浏览器操作复用 Hochfrequenz 的 [sapwebgui.mcp](https://github.com/Hochfrequenz/sapwebgui.mcp)（MIT）。

### macOS 桌面 SAP GUI

此功能仅适用于 macOS 和 SAP GUI for Java。Windows 仍可使用核心 ADT、OData 与 ABAP 调试工具，MCP 不会在 Windows 注册 `sap_desktop_gui`。

`sap_desktop_gui` 通过 SAP GUI for Java 自带的脚本编辑器操作已登录的桌面会话。安装时在项目目录编译助手，发布构建时需一并保留 `scripts/desktop-gui/bridge.js`。

```bash
sap_desktop_dir="$HOME/Library/Application Support/mcp-sap-adt-local/desktop-gui"
mkdir -p -m 700 "$sap_desktop_dir"
xcrun swiftc -O scripts/desktop-gui/launch.swift -o "$sap_desktop_dir/sap-gui-launch"
```

在所需的非生产系统条目中加入 `desktopGui: { sid: S4H }`。将 `S4H` 替换为 SAP 系统实际 SID。重载 MCP 并激活该 `systemId`。保持桌面解锁，登录匹配 SID、Client 和配置账号的 SAP GUI for Java 会话。Codex 需要 macOS 辅助功能权限，SAP 会话需要允许脚本。若修改过 Java GUI 的脚本输出目录，将 `MCP_SAP_GUI_SCRIPT_OUTPUT` 设为该目录。

先用 `sap_desktop_gui` 调用 `{"systemId":"SAH","action":{"kind":"sessions"}}`。再用返回的 `sessionId` 调用 `inspect` 获取控件 ID。`grid` 可按列读取支持脚本的 ALV 网格并返回 JSON 或 CSV。`pressToolbar` 使用 `inspect` 在网格上列出的工具栏按钮 ID。`screenshot` 通过 macOS 窗口列表与 `screencapture` 静默截取匹配的 SAP GUI 窗口（支持按 `windowTitle` 或 `windowId` 指定弹窗，支持 `outputPath` 保存原图并默认内联返回 PNG；需要「屏幕录制」权限）。按键、填字段和点按钮需填写预期事务码，关闭会话需指定 `sessionId` 并传 `confirmed: true`。

如果前台动作命中 ABAP 断点，可在动作等待期间用已有 ADT 调试工具查看调用栈并继续执行。发生超时时，先核对 SAP 界面和调试会话状态，再决定是否重试。前台控件覆盖取决于 SAP GUI for Java 和对应 SAP 事务。

## 3. 保存密码和启动

```powershell
mcp-sap-adt-local.cmd login SAH
mcp-sap-adt-local.cmd list-systems
mcp-sap-adt-local.cmd doctor SAH
mcp-sap-adt-local.cmd serve
```

密码输入是终端 raw 模式，不回显字符；输入法切换由 Windows 控制，不要把密码粘贴到日志或配置文件。

## 4. Codex 注册

运行 `scripts/register-codex.ps1`。脚本会备份已有同名条目，默认保留已有 `mcp-sap-assistant`，写入 `MCP_SAP_SYSTEMS_CONFIG` 和 `MCP_SAP_BUSINESS_APIS_CONFIG`，然后重启 Codex desktop。

macOS 使用 Codex CLI 注册 stdio MCP，command 指向 Codex 自带 Node，args 指向本地安装包的 `dist/cli/index.js serve`；环境变量仍为 `MCP_SAP_SYSTEMS_CONFIG` 和 `MCP_SAP_BUSINESS_APIS_CONFIG`。注册后用 `codex mcp get mcp-sap-adt-local` 检查，并完全退出后重开 Codex。

## 5. macOS 凭据

在终端运行本地 CLI 的 `login <系统ID>`，密码输入不回显。Keychain 项目 service 为 `mcp-sap-adt-local`，account 为 `credential-encryption-key-v1`；凭据文件权限必须为 `0600`。不要在对话、YAML、shell history 或日志中输入 SAP 密码。
