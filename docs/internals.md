# 实现依据与排障

## 已验证环境

- macOS 27.2 / Apple Silicon
- 微信开发者工具 `2.02.2609250`
- Electron `36.6.0`
- Node.js `22.22.3`
- `miniprogram-automator` `0.13.0`

2026-12-01 实测同时运行 4 个根实例：

| 实例 | minicode | Automator |
| --- | --- | --- |
| 普通实例 | `32123` | 未接管 |
| 测试实例 p2 | `33233` | `9442` |
| 测试实例 p3 | 两端口冲突，服务停止 | `9443` |
| 扩展实例 p4 | `32124` | `9444` |

p3 和 p4 均成功读取 `pages/index/index`。p3 通过 React-Redux fiber 实际切换到 `350x700@3`、`360x640@3`、`370x740@3`，`systemInfo` 与目标尺寸一致。

## 为什么可以多进程

微信开发者工具 Electron 入口调用 `app.requestSingleInstanceLock()`。Electron 的单例锁按 `app.getPath('userData')` 隔离，因此：

- 相同 profile：后启动的进程会退出并把事件交给第一个实例。
- 不同 `--user-data-dir`：两个进程可以同时取得锁并创建各自的 Chromium、渲染进程和后端服务。

macOS 用以下方式绕过 Finder 的系统单实例行为并显式传入 profile：

```bash
open -n /Applications/wechatwebdevtools.app --args \
  --cli \
  --enable-service-port \
  --user-data-dir=/absolute/profile \
  --remote-debugging-address=127.0.0.1 \
  --remote-debugging-port=9333
```

不要复制默认或已登录的托管 profile 来复用登录态。2026-12-01 实测完整克隆默认 profile 后，IDE 服务可以启动，但登录检查返回 `false`，`cli auto` 仍以 `code 10` 要求重新登录。

## 模拟器窗口默认不置顶（本机手工补丁）

lite 模式的模拟器子窗口默认是浮动层（CGWindow layer 3），会压在其他应用窗口上面。层面来源在 app.asar 里共四处：置顶状态初始值、创建窗口时的 alwaysOnTop 选项、窗口已存在时聚焦的强行置顶、pin 组件挂载时的强行置顶。

2026-12-11 本机已对 /Applications/wechatwebdevtools.app/Contents/Resources/app.asar 和现有扩展运行时 asar 做等长字节替换（每处出现次数均为 1）：

- this._alwaysOnTop=!!e.default.liteProject 改为 this._alwaysOnTop=!1 加空格填齐长度
- setAlwaysOnTop(t.default.winId,!0) 改为 setAlwaysOnTop(t.default.winId,!1)
- setAlwaysOnTop(W,!0) 改为 setAlwaysOnTop(W,!1)
- alwaysOnTop:o.always_on_top||!1 改为 alwaysOnTop:!1 加空格填齐长度

未重新签名：主程序 CodeSignature 不变，登录和钥匙串不受影响；codesign --verify 会报 sealed resource invalid，但启动和登录实测正常。新扩展运行时从已补丁的源 asar 复制，自动带这四处；开发者工具升级覆盖 /Applications 后需重打。工具栏的手动 pin 开关仍可用（调用的是运行时 setAlwaysOnTop 服务，未改）。

备份：/tmp/wdt-original-backup.app（整包 APFS clone）、/tmp/wdt-runtime-backups/（含 manifest.txt 的运行时备份）。还原方法：整包换回备份，运行时 asar 按 manifest 覆盖回原文件。

外部进程用 SkyLight 的 SLSSetWindowLevel 改层级实测无效（返回成功但层级立刻查仍为原值），不要走这条路。模式切换用 pin false / pin reset，不要手工改 asar；不带 --pin 启动时不自动同步，包保持上次切换后的状态。

## 焦点

2026-12-11 实测：open -n -j 隐藏启动能挡住启动瞬间的激活，但 cli auto 开项目窗口时 IDE 仍会短暂激活自己约 1.5 秒。start --background 用 -j 启动，并在 cli auto 期间运行本机守卫（scripts/focus-guard.swift 编译的二进制，产物按源码哈希缓存到临时目录）：IDE 一成为前台就立刻把前台还给 cli auto 前的应用，并抬起显示器1（主显示器）当前桌面最上面的窗口（实例窗口落在显示器1，恢复它能让显示器1 保持原样；按应用激活会切到该应用在其他桌面的窗口，如 Chrome 在桌面2 的 DevTools 窗口）；结束时同样仅当前台是 Electron 进程时按窗口恢复原前台应用，失败才回退为按应用激活。守卫编译或启动失败时静默降级为结束恢复，不影响启动本身。--background 启动前还会同步无头补丁（scripts/package-hide.mjs 重打包 asar，仅 lite 窗口的 show 受 WDT_HIDE_LITE 控制，普通启动显式传空值覆盖外部环境），并通过 open --env 传该变量，lite 窗口不显示也不激活；同步失败时回退到守卫恢复。



## 端口模型

端口分成四类：

| 端口 | 用途 | 是否固定 |
| --- | --- | --- |
| IDE HTTP / 升级服务 | CLI 附着工具 | 启动后动态生成 |
| CDP | Electron target、`window.store` | 本 skill 启动时指定 |
| Automator WebSocket | `miniprogram-automator` | 本 skill 显式指定 |
| minicode | 工具内部服务 | 当前版本通常 `32123` / `33233` |

macOS 上的 `--ide-http-port` 不能作为可靠判据。实测指定该参数后，工具仍会写入随机实际端口。正确来源是：

```text
<profile>/<product-hash>/Default/.ide
```

`.ide-status` 应为 `On`。脚本启动托管实例时带 `--enable-service-port`，但新 profile 通常要登录完成后才会写出这两个文件。

## 第三台以上与 minicode

当前 `2.02.2609250` 的 `MiniCodeService` 不再无限重试：

1. 先监听 `32123`。
2. 冲突时切到 `33233`。
3. `33233` 再冲突时记录 `EADDRINUSE` 并停止重试。

所以未打补丁的第 3 台可能继续启动，登录、CLI 和 Automator 也可能正常，但 minicode 不可用。不能把这种降级状态当成完整实例。

`extend` 命令会在 profile 中建立独立运行时：

```text
<profile>/<product-hash>/WeappCode/
|-- active.json
`-- versions/minicode-<main>-<fallback>/
    |-- app.asar
    |-- app.asar.unpacked/
    `-- ready
```

`app.asar` 采用等长字节替换：

- 两处 `this.currentPort=32123`
- 一处 `this.currentPort=33233`
- 一处 `32123===this.currentPort`

同时必须复制 `app.asar.unpacked`。只复制 `app.asar` 时，主进程能启动，但 backend utility 可能立即退出，`cli auto` 会一直等不到自动化端口。

## 本地数据目录

所有隔离数据默认位于：

```text
~/.wechatide-multi-instance/
  instances/
  cli-homes/
  locks/
  login-qrs/
  instances.json
```

## Profile 缓存清理

`profile cache clean <profile>` 只允许处理已停止且无租约的 profile。`stop` 在同一 profile 池锁内先停止实例，再清理缓存，最后释放租约，避免清理期间另一个会话重新租用同一个 profile。

只删除以下可再生数据：

- profile 根目录和 `Partitions/*` 下的 Chromium `Cache`、`Code Cache`、`GPUCache`、Dawn/GPU shader cache。
- `<product-hash>/WeappCache/WeappCompileCache`
- `<product-hash>/WeappCache/WeappTraceFiles`
- `<product-hash>/WeappCache/WeappSimualtorSdkApiTransferData`
- `<product-hash>/WeappCache/WeappApplication/*.pkg`
- `<product-hash>/WeappLog`
- `<product-hash>/Default/Editor/user-data/logs`
- `Crashpad`

必须保留：

- `WeappLocalData/localstorage_*.json`：账号身份指纹和登录状态依据。
- `Partitions/*/Cookies`、Local Storage、IndexedDB：WebView 登录与项目持久状态。
- `WeappPlugin`、项目配置和插件数据。
- `WeappCode`：扩展实例运行所需的 profile 级 minicode 运行时。

清理实现只接受普通目录，不跟随 profile 或缓存目录符号链接。单项目标删除失败会记录错误并继续处理其他目标；命令返回运行时错误，但不会回滚已删除的缓存。

`candidateBytes` 和 `freedBytes` 按文件逻辑大小累计。APFS clone 共享的物理块可能不会因为删除某个逻辑副本而立即释放，所以系统磁盘可用空间的增量可能更小。

`stop --keep-cache` 可跳过默认清理。仍在运行的原生外部实例只释放租约，不执行缓存清理。

## CLI 为什么需要独立 HOME

macOS CLI 把 `userDirPath` 固定在：

```text
$HOME/Library/Application Support/微信开发者工具/<product-hash>/Default
```

它不会读取另一个 `--user-data-dir` 的 profile。脚本为每个实例创建：

```text
~/.wechatide-multi-instance/cli-homes/<instance>/Library/Application Support/微信开发者工具
  -> <instance-profile>
```

调用 CLI 时设置 `HOME=<cli-home>`。不要只传 `--port`，因为 CLI 会先读取当前 HOME 的 `.ide`，端口不一致时直接退出或重新拉起默认实例。

## 设备尺寸为什么用 CDP

项目配置里的 `auto.device` 在当前版本存在，但不适合作为唯一控制面：

- 它只在 Automator 初始化阶段读取。
- 项目重新打开、状态恢复或 profile 已有工具栏状态时，可能被缓存或持久状态覆盖。
- 它不适合运行中切换。

主界面的项目页通常暴露：

```js
window.store
```

`liteMode` 项目页不一定暴露 `window.store`。`scripts/cdp-device.mjs` 会先从 `#simulator-toolbar-device` 的 React fiber 向上找 React-Redux context，再从 context 的 `memoizedValue.store` 取得真实 store。找到 URL 中 `projectpath` 与目标项目完全一致的 Electron project page 后，派发：

```js
store.dispatch({
  type: 'TOOLBAR_ADD_DEVICE',
  data: {
    name,
    width,
    height,
    dpr,
    hasNotch: false,
    safeAreaInsetBottom: 0,
    useTitleBar: false,
    useStatusBar: true,
  },
})
```

如果同名自定义设备已存在，则改派：

```js
store.dispatch({
  type: 'TOOLBAR_SELECT_DEVICE',
  data: deviceIndex,
})
```

这仍然操作 IDE 内部状态，但不使用系统鼠标、键盘或 Computer Use。已在测试实例中实测 `350x700@3`、`360x640@3`、`370x740@3` 切换与 `systemInfo` 回读。

## 新实例登录

新 profile 的启动页会显示微信扫码登录。脚本应返回 `loginRequired`，不要自动：

- 复制默认实例的 ticket。
- 复制默认或已登录实例的完整 profile。
- 关闭默认实例。
- 登录默认实例代替目标实例。
- 用 Computer Use 扫描或点击扫码窗口。
- 点击扫码后出现的“微信快捷登录”按钮；该页面可能显示与目标账号不同的缓存身份，必须由用户核对。

`qr --open` 导出并打开二维码后，会通过 CDP 每 500ms 检查登录页状态，最长 120 秒。状态分为 `qr_ready`、`scan_pending`、`awaiting_confirmation`、`logged_in` 和超时。已扫码后禁止刷新二维码，避免把成功登录的会话重置。

如果命令开始时页面已经是 `awaiting_confirmation`，不能假定用户刚完成扫码：新 profile 也可能继承本机缓存的快捷登录界面。此时 `qr --open` 只点击 `.js_switchToNormal` 回到二维码入口，不点击 `.js_quick_login_btn`。轮询开始后若页面才转为 `awaiting_confirmation`，则视为本次扫码结果，只提示用户手动确认。

登录后再次 `start`，脚本会读取新生成的 `.ide` 和 `.ide-status`。

## Native 共享 profile

`profile-001` 可以设置为 `profileMode: "native"`，其 `profileDir` 固定为：

```text
~/Library/Application Support/微信开发者工具
```

这不是复制或软链接，而是直接使用原生工具的数据目录。实现约束：

- 原生 root 通过“Electron 根进程且没有 `--user-data-dir`”识别。
- native 模式启动时省略 `--user-data-dir`，但继续传入 `--cli`、`--enable-service-port` 和 loopback CDP 端口。
- native 模式不使用每实例 CLI `HOME`，因此默认 `wechatide` 和本 skill 读取同一个 `.ide`。
- 用户手动打开的原生 root 没有 CDP。`start profile-001` 会先尝试 CLI `quit`，再依次使用 `SIGTERM` / `SIGKILL` 完成接管，随后带 CDP 重新启动。
- 单独执行 `stop profile-001` 时，如果 root 不是由本 skill 启动，只释放租约，不关闭用户窗口。
- native profile 不参与过期 profile 自动删除，也不能执行 `extend`。
- 原生目录可能有多个哈希数据子目录；`.ide` 选择最近修改的有效文件。
- native root 与其他 root 一样计入默认 2 个免扩展直接席位。

## Profile 租约池

自动实例统一命名为 `profile-001`、`profile-002`，并在 registry 中保存：

- `pool: true`
- `account` / `accountKey`：显示名和归一化唯一键
- `authStatus: pending | verified | expired | conflict`
- `identityStatus: unverified | verified | missing | conflict`
- `accountFingerprint`：openid 的截断 SHA-256，不保存原始 openid
- `lastLoginAt`、`lastVerifiedAt`、`lastUsedAt`
- `lease: { owner, project, state, acquiredAt, updatedAt }`

`profile add --account` 是唯一的账号 profile 创建入口。相同 `accountKey` 幂等返回原 profile；`start` 不再创建 profile。无名 `start` 使用 `CODEX_THREAD_ID` / `CODEX_SESSION_ID` 作为 owner，同一 owner 的待登录或活动租约优先恢复；否则选择已绑定账号的空闲 profile。

登录成功后从 profile 的 `WeappLocalData/localstorage_*.json` 选择最新有效登录记录，计算 openid 的 SHA-256 前 32 位作为 `accountFingerprint`。同一指纹已绑定其他 profile 时状态转为 `conflict`，不纳入可用池。

`stop` 停止进程、清理可再生缓存并清空 lease，不删除 profile。`stop --keep-cache` 保留缓存。`doctor` 默认只释放根进程已退出的 lease。`doctor --stale` 才处理仍运行但超过阈值的 lease；无时长参数时阈值为 24 小时。

`start` 自己也会清理死 lease，但不会清理活进程。`authStatus=expired` 且没有 lease/进程的自动 profile 会在 `doctor` 中直接删除 profile 目录和对应 CLI home，随后从 registry 删除。`conflict` 不自动删除，必须人工改绑或移除。

同一微信账号的多个 profile 在 2026-12-01 测试中出现过 `ticket-refresh 40030`：一个 profile 启动或刷新后，另一个 profile 的 DevTools ticket 可能失效。profile 进程和业务角色仍隔离，但同账号登录凭证不保证完全独立；池内 profile 使用前必须重新检查 `login=true`。

## 故障与容量

报错、症状、原因和恢复动作见 [troubleshooting.md](troubleshooting.md)。默认有 2 个免扩展直接根实例席位，这不是总上限；扩展运行时没有固定上限，受端口、内存和版本兼容性约束。

## 与上游项目的关系

- `Ethanxegg/wechatide-multi-instance` 提供了 Windows 多实例、端口和窗口形态的实证，但其 PowerShell 与 Win32 实现不能直接用于 macOS。
- `Jiyuu-c/wechat-miniapp-devtools` 说明了并行实例需要独立 IDE HTTP 端口和 Automator 端口。
- `Sumkor/wechat-devtools` 提供了 macOS Electron CDP 与 Automator 兼容连接的参考，但默认禁止额外根实例。

本 skill 只保留当前目标需要的最小实现，不引入上述项目的运行时代码。
