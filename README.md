# Local SSH Reload

自己维护的 VS Code 本地扩展，无第三方依赖、无遥测、不调用 shell、
不读取 SSH 配置或密钥、不主动建立额外 SSH 连接。
源码全部包含在 VSIX 中；当前通过本地 VSIX 安装，尚未发布到 Marketplace。

## 开发环境

- VS Code 1.85 或更新版本。
- Node.js 18 或更新版本（运行测试；扩展运行时由 VS Code 提供）。
- Python 3（生成 VSIX 安装包）。
- 无需安装 npm 依赖。

## 项目结构

```text
extension.js          扩展入口、连接检测、状态管理与重载
policy.js             重载策略、冷却时间和次数限制
logger.js             JSONL 日志、路径配置与轮转
tunnel.js             当前窗口日志检测与旧 SSH 隧道识别、结束
package.json          扩展清单、配置项和开发命令
package.py            无依赖 VSIX 打包脚本
test/                 恢复策略、模拟扩展和日志测试
```

## 安装

1. 禁用之前安装的 RemoteAutoReload，避免两个扩展同时重载。
2. 运行 `Extensions: Install from VSIX...`，选择 `local-ssh-reload-0.3.0.vsix`。
   安装到本机，不要安装到远端。
3. Reload Window 一次以启用扩展。扩展在启用的 SSH 窗口启动时自动将本机用户设置
   `window.dialogStyle` 设为 `custom`，已是 `custom` 时不重复写入。

## 行为与限制

- 只在 Remote SSH 窗口工作，每轮检查后等待 5 秒。
- 使用 VS Code `workspace.fs.stat` 检查当前远程目录的元数据，不读取内容。
- 连续 3 轮探测收到 `Unavailable` 或 `Unknown` 错误，或等待超过 10 秒后，
  自动执行 Reload Window。持续挂起约 40 秒触发重载，同一目录最多有一个探测挂起。
- 有未保存编辑器或已知的活动调试会话时暂缓重载。
- macOS/Linux 下，默认读取当前窗口的 renderer.log 和 Remote-SSH 输出日志。
  如果 Extension Host 连续重连失败或 SSH 解析持续等待至少 90 秒，再连续检查 3 轮仍未恢复，
  即使远程文件探测正常，也会尝试重建 SSH 隧道。
  通过 Remote-SSH 日志的 SOCKS 端口和本机 `/bin/ps` 的参数、父子关系定位 SSH 进程，
  发送 SIGTERM 前重新核对身份、连接状态和未保存/调试状态，再重载窗口。
  仅支持 Remote-SSH 的 Local Server Mode，日志或进程无法匹配时会等待并记录原因。
  这依赖 VS Code 内部日志格式，后续版本可能需要适配。
  设置 `localSshReload.recoverStalledTunnel: false` 可关闭此功能。
- 重建隧道会中断共用该 SSH 连接的其他 VS Code 窗口及端口转发。
  隧道恢复与普通重载共用下面的冷却时间和次数限制。
- 不能探测终端内任务是否适合重载；重载仍可能中断任务、端口转发和会话。
- 每个工作区 15 分钟内最多重载 3 次，两次至少间隔 60 秒，计数跨重载保存。
  达到上限后等待旧记录过期，不无限快速重载。
- 启动后首次探测连接成功，以及检测到断线后恢复成功时，自动收起底部面板一次。
  Output、Terminal、Problems 等面板都会收起。之后手动打开的面板会保持打开，
  直到下次恢复连接。设置 `localSshReload.hidePanelOnReconnect: false` 可关闭。
- 不测试 SSH 可达性，因此网络仍断开时也可能尝试重载；上限约束这个行为。
- 启动时自动设置本机用户级 `window.dialogStyle: custom`，不修改远端或项目设置。
  这会影响该用户配置中的所有 VS Code 窗口；卸载扩展后保留此设置。
  扩展被 `localSshReload.enabled: false` 关闭时不自动修改。
  写入失败会记录异常并提示手动设置，连接检测继续运行；不会为此强制重载。
  已存在的原生弹窗仍需手动关闭一次。
- 文件 API 返回其他错误时会等待。如果 VS Code 重载时仍在等待旧远程连接断开，
  需要在 VS Code 的弹窗里点击 Reload Anyway。
- 扩展需要本地 extension host 仍能响应；只支持受信任的工作区。
- VS Code 扩展本身没有细粒度权限沙箱；以上描述是代码实际行为，而非系统权限限制。

命令面板可运行 `Local SSH Reload: Pause`、`Resume`、`Show Log`。
暂停只作用于当前窗口生命周期。要持久关闭，设置
`"localSshReload.enabled": false` 或禁用扩展。

## 日志

本机用户设置示例：

```json
{
  "localSshReload.logFilePath": "~/Library/Logs/local-ssh-reload/reconnect.jsonl",
  "localSshReload.logLevel": "debug"
}
```

其他系统的日志路径示例（替换用户名）：

```json
// Linux
"localSshReload.logFilePath": "~/.local/state/local-ssh-reload/reconnect.jsonl"
```

```json
// Windows：使用正斜杠避免 JSON 反斜杠转义
"localSshReload.logFilePath": "C:/Users/your-user/AppData/Local/local-ssh-reload/reconnect.jsonl"
```

Windows 也支持 `~/` 前缀；不展开 `%LOCALAPPDATA%`、`$HOME` 等环境变量。
留空使用 VS Code 提供的默认日志目录，可免去各系统路径配置。

- 日志同时写入输出面板 `Local SSH Reload` 和本机文件，格式为 JSONL，每行一条。
- `logFilePath` 是文件路径，支持绝对路径与 `~/`；自动创建父目录。
  留空使用 VS Code 为扩展提供的日志目录，具体路径见 `log.configured` 记录。
  相对路径会报错并关闭文件日志。配置修改立即生效，无需重载。
- 默认 `debug` 记录每轮检测、耗时、目录 URI、原始异常代码/消息/堆栈、
  连续失败次数、重载决策、未保存/调试状态、次数限制、配置变化、暂停/恢复、启动/退出。
  `info` 仅记录状态和重要操作；也可选 `warn`、`error`、`off`。
- 每条包含 UTC 时间、会话 ID 和进程 ID，便于关联重载前后的不同会话。
- 单文件约 5 MiB 后轮转，保留一个 `.1` 备份；新建文件权限为 `0600`，
  已有文件权限保持原样。多窗口建议使用不同的日志文件：同路径会混写，轮转不支持跨进程锁。
- 写入失败在输出面板报错，文件写入暂停；修改日志配置可重试。
  文件写入异步排队，重载前最多等待 1 秒刷盘，文件系统卡住不会阻止恢复。
  崩溃或超出刷盘期限可能丢失最后几条日志。
- 日志不记录文件内容、私钥或环境变量，但包含主机/目录以及原始错误文本；分享前请检查。

## 验证与打包

```sh
npm test
python3 package.py
```

不需要 `npm install`。测试覆盖恢复策略与模拟 VS Code API 行为；真实掉线与弹窗
仍需要在 VS Code 中验证。安装包使用标准 VSIX ZIP 结构，无安装脚本。

在项目目录运行命令，安装包生成在同目录。`*.vsix` 和日志文件已被 Git 忽略。
也可用 `npm run package` 打包。

本地调试可运行：

```sh
code --extensionDevelopmentPath="$PWD"
```

在打开的 Extension Development Host 中连接 SSH 主机，查看
`Local SSH Reload: Show Log`，验证断线检测、恢复及日志文件写入。

## 许可证

本项目采用 [MIT License](LICENSE)，许可证同时包含在 VSIX 安装包内。
