# 故障速查

## 先判断当前容量

执行：

```bash
node scripts/wechatide-multi.mjs doctor --json
```

`rootInstances` 统计普通启动和本 skill 托管的全部开发者工具根进程，不统计 Renderer、GPU、MCP stdio 或 CLI Node 进程。

| 模式 | 当前根实例 | 默认免扩展直启规则 |
| --- | --- | --- |
| 默认 | `0` | 最多 2 个托管实例 |
| 默认 | `1` | 1 个额外实例可直接启动；追加更多时，超出该名额的实例先 `extend` |
| 默认 | `2` | 未扩展的目标实例先 `extend` 或停止一个；已扩展实例可直接启动 |
| 扩展 | 不限 | 每个新增实例先 `extend`，并分配唯一 minicode 端口 |

默认有 2 个免扩展直接席位，原因是 Stable 版内置 minicode 服务通常先试 `32123`，再回退 `33233`。这不是总实例上限：已有普通实例时，它已经占用 `32123`；一台新增实例可使用回退端口，其余实例要用 `extend` 生成带有独立端口的 profile 级运行时。扩展实例验证通过后同样是完整、独立实例。

操作顺序按[选择启动场景](../SKILL.md#选择启动场景)执行。已有普通实例不在注册表中，不能对它执行 `start` 或 `stop`。

## 高优先级禁止项

- 多实例运行时，不要直接执行不带实例 HOME 路由的 `wechatide` 或 `cli auto`。目标 `.ide` 不存在时，CLI 可能拉起默认实例，造成第 3 个根进程或连错实例。
- 用户不需要手工启动第二份主账号实例；执行 `start profile-001` 会处理已有窗口的接管与重启。
- 不要给两个实例分配同一个 Automator 端口。
- 自动分配的 `profile-00x` 用完必须执行 `stop`；下次任务才能安全复用。
- 不要在已有两个根实例时直接启动未扩展实例；先执行 `extend`。
- 不要把 CDP 或 Automator 端口暴露到 `0.0.0.0`、局域网或公网。
- 不要用 Computer Use 作为自动回退。

## 错误与症状

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `开发者工具进程未启动或已退出` | profile 冲突、参数错误、进程启动后退出 | 检查 `--user-data-dir` 是否唯一、是否超过 2 个根实例，再看该实例日志 |
| `当前已经有 2 个开发者工具根实例` | 目标实例还没有扩展运行时 | 停止不需要的实例，或对目标执行 `extend` |
| `尚未生成 IDE 服务端口` | 仍在登录页、服务端口未开启、启动尚未完成 | 先完成扫码；登录后确认 `Default/.ide-status` 为 `On` |
| `尚未登录微信开发者工具` / `loginRequired` | 新 profile 没有登录态 | 执行 `qr <name> --open`；命令会打开二维码并轮询最多 2 分钟 |
| 登录页已加载但看不到扫码窗口 | 开发者工具 CLI 启动时预热了隐藏 entrance 窗口 | 执行 `qr <name> --open` 打开二维码；不要重启或调用默认 `wechatide` |
| 新 profile 直接显示上次缓存的账号确认页 | 登录 webview 复用了本机快捷登录界面，不代表本次已扫码 | 执行 `qr <name> --open`；脚本会切回扫码入口，不会点“微信快捷登录” |
| 已扫码后桌面出现“微信快捷登录” | 手机扫码成功，但还需确认桌面当前选择的账号 | 用户本人核对账号并手动确认；不要重新扫码，脚本也不得自动点击 |
| `qr --open` 运行超过 2 分钟仍未成功 | 用户未完成扫码、手机确认或桌面账号确认 | 二维码预览会保留；完成缺失步骤后重跑 `start`，不要重新创建 profile |
| 使用 `profile-001` 时普通 App 已经打开 | 普通启动没有 skill 所需的控制通道 | 直接执行 `start profile-001`；skill 会正常退出旧进程并重新接管，不要手工维护第二份窗口 |
| 克隆已登录 profile 后仍返回 `login=false` / `code 10` | 登录态不能通过复制 profile 可靠迁移 | 不要继续复制 ticket 或 profile；为每个新 profile 首次登录，之后重启同一 profile |
| 同账号多个 profile 出现 `ticket-refresh 40030` 或 `code 10` | DevTools ticket 刷新可能互相竞争，或登录未完整落盘 | 停止不需要的同账号实例，只保留目标 profile 完成登录；不要靠复制或重放 ticket |
| `profile 池为空` | `start` 不再自动创建账号 profile | 引导用户执行 `profile add --account <账号名>`，再用账号扫码登录 |
| `账号 ... 已绑定 profile-...` | 同一账号 key 已存在 | 直接复用原 profile；不要删除原绑定再创建重复账号 |
| `存在未绑定账号的 profile` | 旧 profile 缺少账号绑定 | 执行 `profile bind <profile> --account <账号名>` 或移除该 profile |
| `账号身份冲突` | 实际登录 openid 与绑定账号指纹不符，或同账号出现在两个 profile | 停止并释放 profile；确认正确账号后 `profile bind --force`，或删除错误 profile |
| `CLI 服务端口未开启` | 安全设置关闭了服务端口 | 在该实例中打开“设置 → 安全设置 → 服务端口” |
| `cli auto` 退出码为 0，但端口没起来 | CLI 可能把内部错误仍以 0 返回 | 检查输出中的 `[error]`、`APPID_ERROR`、`✖`；脚本已识别这些失败，不要只看退出码 |
| `APPID_ERROR` / `不存在此 AppID` | AppID 无效或登录账号无权限 | 换有开发者/体验成员权限的账号；不要改 AppID 硬试 |
| `Automator 已连接，但没有可用页面` | 项目仍在编译、登录失效、页面尚未创建 | 只查看 `currentPage` 和编译日志；不要立刻重启整套实例 |
| `找不到项目的 Electron 页面 target` | CDP 未开启、项目未打开、路径不一致 | 确认托管实例有 CDP；`/json/list` 中 `projectpath` 与目标绝对路径完全一致 |
| `IDE Redux store unavailable` | 尚未登录、页面还没 ready，或 React 内部结构不兼容 | 完成登录并等项目页出现；新版工具要重新验证 `#simulator-toolbar-device` fiber 路径 |
| `device not found` | 指定了当前设备列表里不存在的内置设备名 | 使用 `390x844@3` 自定义格式，或先按实际设备名确认 |
| `实例没有可用的 CDP 端口` | 外部登记实例启动时没开 CDP | 用本 skill 启动托管实例，或重新启动外部实例并加 loopback CDP 端口 |
| CDP 端口返回别的网页 | 端口被 Chrome 或其他 Electron 应用占用 | 不要附着；选择新端口并重新启动托管实例 |
| `项目正在被另一个多实例命令处理` | 同一项目的另一个 `start` 持锁 | 等待前一个命令结束；锁超过 5 分钟才视为陈旧 |
| 不同实例名显示同一个 `rootPid` | 旧版用路径前缀匹配进程，`crm05` 会误命中 `crm05-main` | 升级到 `0.1.5+`；不要据此停止重复实例，先重新执行 `status` 核对 |
| `profile-00x` 已被另一个 owner 占用 | 该 profile 仍绑定未释放租约 | 原任务执行 `stop profile-00x`；owner 失联时先运行默认 `doctor` 清死租约 |
| 无名 `start` 总是新建 profile | 旧 profile 不是 `verified`，或待登录租约 owner 不同 | 查看 `status --json` 的 `profilePool`、`authStatus` 和 `lease`，不要强行共享 |
| 活跃任务超过 24 小时需要清理 | `doctor` 默认不会停止仍运行的进程 | 显式运行 `doctor --stale` 或 `doctor --stale 8h` |
| profile 占用空间过大 | 安装包、编译产物、Chromium 缓存和日志会持续累积 | 执行 `profile cache clean <profile> --dry-run` 查看，再执行清理；后续 `stop` 默认自动清理 |
| 清理缓存提示 profile 正在运行或仍有租约 | 运行中的 Chromium 缓存不能安全删除 | 先执行 `stop <profile>`；stop 会释放租约并清理 |
| CLI 始终连接旧端口 | profile 中的 `Default/.ide` 仍是崩溃前的值 | 确认目标进程和端口；更新失败时只重启对应实例，不要清默认 profile |
| `实例 ... 是登记的外部实例` | 对 `register` 的外部实例执行停止 | 只能由用户关闭；脚本故意不碰外部实例 |
| `实例 ... 未能正常退出` | IDE 没有响应 `quit` | 先确认没有未保存内容，再加 `--force` |
| 第 3 台启动但 minicode 日志报 `33233 EADDRINUSE` | 当前版本停止重试，但 CLI 和 Automator 仍可运行 | 本地页面可继续；需要完整能力时停止实例并执行 `extend` |
| `extend` 后 `cli auto` 卡住，backend utility 立即退出 | 只复制了 `app.asar`，漏掉 `app.asar.unpacked` | 停止实例，删除错误的扩展版本目录后重新执行 `extend` |

## 远程能力冲突

同一 AppID 可能争用微信全局 `access_token`，常见错误：

```text
invalid credential, access_token is invalid or not latest
```

这不会因为 profile 隔离而消失。

- 两个本地模拟器可以并行。
- 预览、上传、`build-npm`、云开发、云函数部署应串行。
- 需要并行真实身份时，每个实例使用不同且有目标 AppID 权限的微信号。
- 若只为本地 UI 验证，不要让两个会话同时执行远程操作。
- 业务角色通常由小程序内部登录处理，不需要使用开发者工具的“多账号调试”。但多个官方根实例并行时，每个实例的主 DevTools 登录通常需要使用不同微信账号，避免 ticket 互相失效。

## 端口排障

端口职责：

| 端口 | 判断方式 |
| --- | --- |
| IDE HTTP | 启动后从 `Default/.ide` 读取，监听只代表 CLI 服务在 |
| CDP | `curl http://127.0.0.1:<cdp>/json/list` 必须返回 target |
| Automator | `ws://127.0.0.1:<auto>` 握手成功且 `currentPage().path` 非空 |
| minicode | 工具内部使用，不是 CLI 服务端口或 Automator 端口 |

`--ide-http-port` 不作为可靠目标。macOS 实测可能被忽略并生成随机端口。

## 窗口和尺寸

- `cli auto` 当前保证打开 `liteMode`，只保留模拟器。
- 首次登录若只看到 `微信登录` CDP target、没有可见窗口，使用 `qr <name> --open`；它会打开唯一文件名的新图并轮询登录状态最多 2 分钟。已扫码后不会再次刷新二维码。桌面出现“微信快捷登录”时必须由用户手动核对并确认，脚本不得代点。登录成功后关闭预览，不要用 Computer Use 找隐藏窗口。
- 本 skill 不提供 `fullMode` 切换；需要完整编辑器界面时必须另做验证，不能假设 `--device` 会切换窗口形态。
- 尺寸切换依赖当前版本内部的 `window.store` 和 `TOOLBAR_*` action，属于版本敏感能力。
- 已在测试实例中真实切换 `350x700@3`、`360x640@3`、`370x740@3`，Automator `systemInfo` 回读一致。
- 项目路径存在符号链接时，CDP target 中的 `projectpath` 可能与输入路径不同。使用真实绝对路径。

## 性能

- 每个繁忙实例通常占 1–4 GB RSS，并会因项目、插件和编译器继续增长。
- 每个 profile 有独立缓存、插件、日志和模拟器数据。
- `stop` 默认清理可再生缓存；需要保留编译缓存时加 `--keep-cache`。
- 内存不足时先停止一个实例，不要通过提高超时掩盖卡顿。
- profile 不应当放进仓库或同步盘。

## 开发与自动化边界

- 多个会话各自使用独立 worktree 更安全，能避免同名分支、构建产物和未保存文件互相覆盖。
- 同一个项目绝对路径可以启动多个独立根进程，但各实例会编译同一份源码和产物；不要假设代码编辑也隔离。
- Automator 的页面动作按端口串行执行。一个实例一个端口，不并发发送页面动作。
- 不要把默认实例的 ticket、cookie 或 profile 自动复制给托管实例。
