---
name: wechatide-multi-instance
description: "在 macOS 上维护账号绑定的本地 profile 池，为不同微信开发者账号固定 profile，并按需租用、释放多个微信开发者工具实例。仅在需要并行独立根进程时使用；普通单实例操作交给 wechatide-skill。"
metadata:
  short-description: macOS 微信开发者工具多实例与独立自动化端口
  platform: macOS
---

# 微信开发者工具多实例

## 目标

让多个 Codex 会话分别控制独立的微信开发者工具根实例，同时把 profile 当作固定账号身份长期维护：一个微信开发者账号绑定一个 profile，同一账号不重复创建。

不适用：

- 只开多个项目窗口。
- 不用于微信开发者工具内部的“多账号调试”简易窗口。profile 池会绑定多个微信开发者账号，但一个 profile 只保存一个主登录身份。
- Windows 或 Linux。
- 普通单实例编译、预览、上传、云开发。

## 与 wechatide-skill 的关系

本 skill 不依赖、不复制、不运行时调用 `wechatide-skill`。

`wechatide-skill` 只面向默认单实例和默认 CLI profile，没有“选择第几个开发者工具实例”的参数。多实例运行时，再调用 `wechatide` 可能连到错误实例，因此：

1. 用 `wechatide-skill` 安装、更新或理解单实例能力时，可以单独使用它。
2. 一旦启动本 skill 的多个实例，只能用本 skill 的显式端口和接口操作对应实例。
3. 不要把两个 skill 同时指向同一个项目窗口或同一个 Automator 端口。

## 安装

推荐使用 Release 包安装：

```bash
npx skills add \
  https://github.com/HonLuk/wechatide-multi-instance-macos/releases/latest/download/wechatide-multi-instance-skill.zip \
  --global
```

发布包不包含 `node_modules`。进入安装目录后安装锁定的生产依赖：

```bash
cd <skill-root>
npm ci --ignore-scripts
node scripts/wechatide-multi.mjs doctor
```

依赖 Node.js 20+。当前实现基于 macOS 上 Electron 版微信开发者工具，已按 `2.02.2609250` / Electron `36.6.0` 验证。

维护方在仓库根目录执行 `npm run build`，会生成 `dist/wechatide-multi-instance-<version>.zip`。压缩包顶层目录固定为 `wechatide-multi-instance/`，包含 `SKILL.md`、运行脚本、参考资料和依赖清单，不包含 `node_modules`、测试或构建产物。

## 数据目录

隔离实例、registry、CLI home、锁和二维码统一放在：

```text
~/.wechatide-multi-instance/
```

删除该目录会清除所有隔离 profile，但不会删除主账号预留槽对应的原生开发者工具数据。

## Profile 池

先检查环境和现有 profile：

```bash
node scripts/wechatide-multi.mjs doctor --json
node scripts/wechatide-multi.mjs profile list --json
```

使用规则：

- 池为空时停止，不自动创建 profile；引导用户用 `profile add --account <账号名>` 添加账号。
- 账号已经绑定 profile 时，`profile add` 直接返回原 profile，不新增第二个。
- 没有空闲 profile 时停止，提示等待释放或添加另一个微信账号的 profile。
- `start` 只租用已绑定账号的 profile，并检查登录状态。
- `stop` 只释放租约，保留账号绑定、profile 目录和登录态。
- `doctor` 维护现有池，不创建账号 profile。
- `profile-001` 是主账号预留槽。目标已由普通方式打开时，`start profile-001` 会先接管并重启它，再继续后续操作。

### 添加账号 profile

```bash
node scripts/wechatide-multi.mjs profile add \
  --account "账号 A" \
  --background \
  --project /absolute/miniapp/path \
  --device 390x844@3
```

账号 key 会做大小写和全半角归一化。`账号 A`、`account a` 这类同 key 不会重复创建。输出包含固定的 `profile-00x`。

旧 profile 尚未绑定账号时：

```bash
node scripts/wechatide-multi.mjs profile bind profile-001 --account "账号 A"
```

### 首次登录账号

新绑定 profile 状态为 `pending`：

```bash
node scripts/wechatide-multi.mjs start profile-001 --project /absolute/miniapp/path --json
node scripts/wechatide-multi.mjs qr profile-001 --open
```

`qr --open` 会打开二维码，并在同一个命令内轮询登录状态最多 2 分钟。用户必须使用绑定账号扫码；检测到已经扫码时不会刷新或替换二维码。

新 profile 偶尔会在启动时直接落入缓存的账号确认页。此时 `qr --open` 会点击“使用其他头像、昵称或账号”切回扫码入口，但不会点击“微信快捷登录”，避免误选缓存账号。

扫码后如果桌面出现“微信快捷登录”，必须由用户核对页面显示的账号并手动确认。脚本不得点击该按钮，也不得根据缓存账号替用户完成登录。登录成功后命令会关闭二维码预览；超时则保留预览并返回 `loginRequired`。

执行 `qr --open` 时保持命令运行，不要每十几秒问用户“扫码了吗”。命令会在以下状态变化时输出提示：

- `qr_ready`：等待扫码。
- `scan_pending`：已扫码，等待手机端确认。
- `awaiting_confirmation`：需要用户手动核对并确认桌面显示的账号。
- `login_completed`：登录页已关闭，正在等待 IDE 启动。

只有命令在 2 分钟超时退出后才需要再次询问用户。登录成功后可继续执行同一个 `start`。

登录完成后再次执行同一个 `start profile-001`。成功后：

- `authStatus=verified`
- `identityStatus=verified`
- 记录账号指纹哈希，不保存 openid、ticket 或 Cookie

如果实际登录账号与已有指纹不符，或同一指纹出现在另一个 profile，状态改为 `conflict`，禁止继续租用。

### 租用和释放

代理发起的 `start` 默认带 `--background`，不要裸启：lite 窗口不显示、不抢焦点、不动鼠标，Automator 照常工作。仅首次登录需要用户在桌面确认、或用户明确要求看窗口/手动调试时才不用 `--background`。

自动选择一个空闲账号 profile：

```bash
node scripts/wechatide-multi.mjs start \
  --background \
  --project /absolute/miniapp/path \
  --device 390x844@3 \
  --json
```

指定账号：

```bash
node scripts/wechatide-multi.mjs start \
  --account "账号 A" \
  --background \
  --project /absolute/miniapp/path \
  --device 390x844@3 \
  --json
```

`--background` 会同步无头补丁并传 `WDT_HIDE_LITE=1`，lite 窗口不显示也不激活；结束时脚本还会把前台恢复到启动前记录的窗口。不带 `--background` 的普通启动窗口会到前台，只在需要用户看窗口或登录确认时用。置顶模式不自动同步：用独立命令 pin false 打不置顶补丁、pin reset 还原原版（也可写 --pin false / --pin reset）；start 带 --pin false|reset 时在启动前同步，不带时包保持上次状态。

任务结束必须释放：

```bash
node scripts/wechatide-multi.mjs stop profile-001
```

`stop` 停止实例、释放租约，并清理可再生缓存。需要保留编译缓存以加快下次启动时：

```bash
node scripts/wechatide-multi.mjs stop profile-001 --keep-cache
```

`--owner` 可显式指定；省略时依次使用 `CODEX_THREAD_ID`、`CODEX_SESSION_ID`。当前 owner 已有活动租约时，重复无名 `start` 继续使用同一 profile。

### 维护

```bash
node scripts/wechatide-multi.mjs profile list
node scripts/wechatide-multi.mjs profile remove profile-001
node scripts/wechatide-multi.mjs profile cache clean profile-002 --dry-run
node scripts/wechatide-multi.mjs profile cache clean profile-002
node scripts/wechatide-multi.mjs doctor
```

删除前必须先停止并释放 profile。`doctor` 直接删除实际失效且无租约的过期 profile，主账号预留槽除外。

`profile cache clean` 只处理已停止且无租约的 profile。它清理 Chromium 缓存、编译缓存、旧更新包、崩溃报告和运行日志；保留登录态、Cookies、项目配置、插件、`WeappLocalData` 和 `WeappCode` 扩展运行时。`--dry-run` 只统计可释放空间，不删除文件。统计值是文件逻辑大小，APFS clone 对应的实际物理释放可能更少。

## 显式实例与清理

原有手工实例名继续兼容。`add <name>` 只创建不属于账号池的手工实例；`profile-00x` 必须通过 `profile add` 管理。普通启动的开发者工具也占用默认 2 个免扩展直接席位。`2` 不是总上限，第 3 个显式实例仍需要逐台 `extend`。

`start` 会先清理根进程已经退出的死租约。`doctor` 默认执行同样的死租约清理，不再需要 `--reap`。

只有显式传入 `--stale` 才清理仍在运行但租约超时的实例；省略时间时默认 24 小时：

```bash
node scripts/wechatide-multi.mjs doctor --stale
node scripts/wechatide-multi.mjs doctor --stale 8h
```

登录实际失效的 `profile-00x` 会标记为 `expired`。空闲且已停止的过期 profile 由 `doctor` 直接删除，避免继续占用池。账号绑定冲突的 profile 标记为 `conflict`，必须人工处理后删除或改绑。

登录态复用边界：

- 同一个 profile 停止后再次启动会复用已有登录态，不需要重新扫码。
- 每个 profile 固定一个微信开发者账号。不同 profile 应登录不同微信号；同账号多 profile 会竞争 DevTools ticket。
- 新 profile 需要独立登录一次。当前版本没有可安全复用的共享 token；复制完整 profile 仍会返回 `login=false` / `code 10`。

启动成功后，每个会话只使用自己的输出：

```bash
node scripts/wechatide-multi.mjs env <name> --shell
node scripts/wechatide-multi.mjs verify <name> --json
```

`env` 会给出实例的 IDE HTTP 端口、CDP 端口、Automator 端口和项目路径。页面自动化连接对应的 `ws://127.0.0.1:<automation-port>`。

切换模拟器尺寸不需要 Computer Use：

```bash
node scripts/wechatide-multi.mjs start <name> --device 360x640@3
node scripts/wechatide-multi.mjs verify <name> --json
```

`start` 通过 CDP 获取项目页面的 Redux store，派发 `TOOLBAR_ADD_DEVICE` 或 `TOOLBAR_SELECT_DEVICE`。lite 页没有 `window.store` 时，脚本会从 React-Redux context 取 store。`verify` 比对 `screenWidth`、`screenHeight`。

停止：

```bash
node scripts/wechatide-multi.mjs stop <name>
node scripts/wechatide-multi.mjs stop <name> --keep-cache
```

`stop` 只停止 skill 启动的实例，不删除 profile。默认清理可再生缓存，`--keep-cache` 可跳过。对 `register` 登记的外部实例只释放租约，不关闭用户窗口。仍在运行的原生外部实例不会清理缓存。

## 实例分配

- 实例目录和身份由 skill 统一维护，不需要用户手工切换。
- 实例名和 profile 路径必须一一对应；不要为同一项目或进程登记两个别名。
- IDE 服务端口在开发者工具启动后生成，脚本从 profile 的 `Default/.ide` 自动发现。
- CLI 通过每实例独立 `HOME` 软链接路由，避免读取默认 profile。
- Automator 端口必须唯一，并与 IDE HTTP 端口分开。
- 每个托管实例启动时带独立 loopback CDP 端口。

不要并发执行同一项目的两个 `start`；脚本用项目锁串行化配置步骤。

## 当前限制

- 不执行 `extend` 时，默认有 **2 个免扩展直接席位**，包括用户已经打开的普通实例；这不是总实例上限。
- 已有普通单实例时，最多只有一台新增托管实例能直接启动；追加更多实例必须给超出默认名额的每台实例执行 `extend`。
- 执行 `extend` 后，可为更多实例分配独立的 minicode 主/回退端口；当前已在 `2.02.2609250` 实测 4 个根实例同时运行和独立 Automator。
- 未打补丁的第 3 个实例在当前版本可能仍然启动，但 minicode 会在 `32123/33233` 冲突后停止监听。此时不能把它算作完整实例。
- 每增加一个扩展实例，会额外使用约 224 MB 的 `app.asar` 和约 182 MB 的 `.unpacked`。优先使用 APFS clone；逻辑空间会增加，实际占用取决于文件系统和缓存。
- 同一微信号在多个实例上调用云开发、远程预览或上传时，可能争用 AppID `access_token`。本地模拟器页面可并行；预览、上传、云开发应串行，或给实例使用不同且有权限的微信号。
- 同一微信号在多个 profile 同时登录或刷新 DevTools ticket 时也可能出现 `code 10` / `ticket-refresh 40030`。并行前应先确认各 profile `login=true`，发现失效按新 profile 重新登录。
- 实例管理依赖开发者工具内部参数、React-Redux store 和 `TOOLBAR_*` action，升级微信开发者工具后必须重新执行 `doctor`、多实例 smoke test 和尺寸验证。
- 动态设备切换依赖托管实例启动时的 CDP 端口。没有 CDP 的外部实例只能登记端口，不能使用 `--device`。
- 不提供 Computer Use 回退。CDP 切换失败时如实报告，不用鼠标模拟掩盖失败。

开始排查前先读 [references/troubleshooting.md](references/troubleshooting.md)。
