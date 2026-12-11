# WeChat DevTools Multi-Instance

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

在 macOS 上运行多个相互隔离的微信开发者工具实例，并为不同微信开发者账号维护固定的本地 profile。

Run multiple isolated WeChat DevTools instances on macOS with account-bound profiles.

> 本项目不是腾讯或微信官方项目。使用前请确认你遵守微信开发者工具及小程序平台的相关协议。

## 功能

- 同时运行多个开发者工具根实例
- 一个微信开发者账号固定绑定一个 profile
- 独立的登录态、项目配置、插件和缓存
- 自动为第 3 个及以后实例准备扩展运行时
- 通过 CDP 切换模拟器尺寸，不使用 Computer Use
- start --background 后台启动，模拟器窗口不显示也不抢焦点
- pin false / pin reset 手动打不置顶补丁或还原原版（不自动同步）
- 每个实例拥有独立的 Automator WebSocket 端口
- 登录二维码导出与两分钟自动轮询
- 租约机制避免多个会话误用同一个 profile
- 死租约清理、登录态检查和账号指纹冲突检测
- 停止实例时自动清理可再生缓存，保留登录态和扩展运行时

## 环境要求

- macOS
- Node.js 20+
- 微信开发者工具
- 微信开发者工具内置 CLI 和 Automator

当前主要验证环境：

```text
WeChat DevTools: 2.02.2609250
Electron:        36.6.0
Node.js:         20+
```

开发者工具升级后，部分内部接口可能变化。请先运行 `doctor` 并完成一次多实例和尺寸切换验证。

## 安装

### 通过 npx skills 安装（推荐）

安装最新 Release：

```bash
npx skills add \
  https://github.com/HonLuk/wechatide-multi-instance-macos/releases/latest/download/wechatide-multi-instance-skill.zip \
  --global
```

安装指定版本：

```bash
npx skills add \
  https://github.com/HonLuk/wechatide-multi-instance-macos/releases/download/0.6.1/wechatide-multi-instance-0.6.1.zip \
  --global
```

安装后补齐运行依赖：

```bash
cd "$HOME/.agents/skills/wechatide-multi-instance"
npm ci --ignore-scripts
node scripts/wechatide-multi.mjs doctor
```

不同 agent 的全局 skills 目录可能不同；请按 `npx skills` 的实际安装位置进入目录。

### 手动下载 Release

下载 `wechatide-multi-instance-<version>.zip`，解压到 Codex skills 目录：

```bash
target="$HOME/.agents/skills/wechatide-multi-instance"
mkdir -p "$target"
unzip wechatide-multi-instance-<version>.zip \
  -d "$target"
```

安装生产依赖并检查环境：

```bash
cd "$HOME/.agents/skills/wechatide-multi-instance"
npm ci --ignore-scripts
node scripts/wechatide-multi.mjs doctor
```

发布包包含 `SKILL.md`、运行脚本和 `LICENSE`，不包含 `node_modules`、测试或构建产物。

### 从源码运行

```bash
git clone git@github.com:HonLuk/wechatide-multi-instance-macos.git
cd wechatide-multi-instance-macos
npm ci --ignore-scripts
node scripts/wechatide-multi.mjs doctor
```

## 快速开始

### 1. 检查环境

```bash
node scripts/wechatide-multi.mjs doctor --json
node scripts/wechatide-multi.mjs profile list --json
```

### 2. 添加账号 profile

每个 profile 绑定一个微信开发者账号。账号名称只是本地标识，不会上传到远端。

```bash
node scripts/wechatide-multi.mjs profile add \
  --account "开发账号 A" \
  --project "/absolute/path/to/miniprogram" \
  --device 390x844@3
```

输出示例：

```text
已绑定账号 开发账号 A → profile-002
```

同一账号重复执行 `profile add` 会返回已有 profile，不会创建第二个。

### 3. 首次登录

启动待登录 profile：

```bash
node scripts/wechatide-multi.mjs start profile-002 \
  --project "/absolute/path/to/miniprogram" \
  --device 390x844@3 \
  --json
```

首次启动通常会返回 `loginRequired`。导出并打开二维码：

```bash
node scripts/wechatide-multi.mjs qr profile-002 --open
```

使用绑定的微信账号扫码。二维码命令会持续轮询最多两分钟，不需要反复询问是否扫码。

如果桌面出现“微信快捷登录”，请本人核对账号后手动确认。本项目不会自动点击该按钮，避免确认到错误的微信账号。

登录完成后再次启动：

```bash
node scripts/wechatide-multi.mjs start profile-002 \
  --project "/absolute/path/to/miniprogram" \
  --device 390x844@3 \
  --json
```

### 4. 验证实例

```bash
node scripts/wechatide-multi.mjs verify profile-002 --json
```

输出包含当前页面、模拟器尺寸和 `systemInfo`。

### 5. 获取自动化连接信息

```bash
node scripts/wechatide-multi.mjs env profile-002 --json
```

或直接导出 shell 环境变量：

```bash
node scripts/wechatide-multi.mjs env profile-002 --shell
```

Automator WebSocket 地址：

```text
ws://127.0.0.1:<automation-port>
```

### 6. 释放 profile

```bash
node scripts/wechatide-multi.mjs stop profile-002
```

`stop` 会停止 skill 启动的实例、释放租约并清理可再生缓存，但保留 profile 和登录态。下次启动同一 profile 不需要重新扫码。需要保留编译缓存以加快下次启动时：

```bash
node scripts/wechatide-multi.mjs stop profile-002 --keep-cache
```

## 多实例

未执行 `extend` 时，macOS 默认有 **2 个免扩展直接席位**。这不是总实例上限。

启动第 3 个托管实例时，`start` 会为需要的账号 profile 自动准备扩展运行时。也可以手工执行：

```bash
node scripts/wechatide-multi.mjs extend profile-003
```

已验证的实例数量：

```text
4 个根实例同时运行
独立 CDP
独立 Automator
独立 minicode 端口
```

扩展运行时包含 profile 级 `app.asar` 和 `app.asar.unpacked`，通常额外占用数百 MB 逻辑空间。使用 APFS 时可能通过 clone 减少实际磁盘复制。

## 缓存清理

先查看预计可释放空间：

```bash
node scripts/wechatide-multi.mjs profile cache clean profile-002 --dry-run
```

确认后执行：

```bash
node scripts/wechatide-multi.mjs profile cache clean profile-002
```

清理范围：

- Chromium 的 `Cache`、`Code Cache`、`GPUCache` 和 shader cache
- `WeappCompileCache`、trace 和模拟器 API 传输缓存
- `WeappApplication` 下的旧安装包
- `WeappLog`、编辑器日志和 `Crashpad`

不会删除登录态、Cookies、`WeappLocalData`、项目配置、插件或 `WeappCode` 扩展运行时。命令只接受已停止且无租约的 profile。输出大小按文件逻辑大小统计，APFS clone 的实际物理释放可能更少。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `doctor` | 检查环境、进程容量和 profile 池 |
| `profile list` | 查看账号绑定、登录状态和租约 |
| `profile add` | 添加账号 profile |
| `profile remove` | 删除未使用的 profile |
| `profile cache clean` | 清理已停止 profile 的可再生缓存 |
| `start` | 租用 profile 并启动实例；--background 不抢焦点 |
| `stop` | 停止实例、释放租约并清理缓存 |
| `status` | 查看进程、端口和登录状态 |
| `verify` | 校验当前页面和设备尺寸 |
| `env` | 输出实例端口和项目信息 |
| `qr` | 导出登录二维码并轮询登录 |
| `extend` | 手工准备扩展运行时 |
| `pin` | false 打不置顶补丁 / reset 还原置顶原版 |

查看完整参数：

```bash
node scripts/wechatide-multi.mjs --help
```

## 自动选择 profile

不指定 profile 名称时，会优先复用当前任务自己的租约，否则选择一个空闲 profile：

```bash
node scripts/wechatide-multi.mjs start \
  --project "/absolute/path/to/miniprogram" \
  --device 390x844@3 \
  --json
```

使用指定账号：

```bash
node scripts/wechatide-multi.mjs start \
  --account "开发账号 A" \
  --project "/absolute/path/to/miniprogram" \
  --device 390x844@3 \
  --json
```

## 设备尺寸

尺寸格式：

```text
<width>x<height>@<device-pixel-ratio>
```

示例：

```bash
node scripts/wechatide-multi.mjs start profile-002 \
  --project "/absolute/path/to/miniprogram" \
  --device 360x640@3
```

也可以使用开发者工具支持的设备名称。尺寸切换通过实例 CDP 调用开发者工具内部 Redux action，不依赖系统鼠标或 Computer Use。

## 数据目录

隔离实例、profile、registry、CLI home、锁和二维码统一存放于：

```text
~/.wechatide-multi-instance/
```

目录结构：

```text
~/.wechatide-multi-instance/
├── instances/
├── cli-homes/
├── locks/
├── login-qrs/
└── instances.json
```

删除该目录会清除全部隔离 profile，但不会删除微信开发者工具本身的默认数据目录。

不要把 profile 目录提交到 Git，也不要放进云盘或其他自动同步目录。

## 安全与隐私

- 账号身份校验只保存截断后的 SHA-256 指纹。
- 不保存原始 `openid`、ticket、Cookie 或签名。
- CDP 和 Automator 只监听 loopback。
- 不支持绕过登录、复制 ticket 或伪造账号权限。
- 登录二维码出现在本地预览文件中，使用后应注意清理。
- 远程预览、上传和云开发仍受微信账号及 AppID 权限控制。

## 已知限制

- 只支持 macOS。
- 同一个微信账号不应绑定多个 profile。多个 profile 同时登录同一账号可能导致 ticket 竞争。
- 同一 AppID 的预览、上传、构建 npm 和云开发操作建议串行。
- 多实例依赖开发者工具内部参数、CLI 行为和 React-Redux 结构，升级后需要重新验证。
- 不是所有外部启动的实例都有 CDP。没有 CDP 时无法自动切换设备尺寸。
- 扩展运行时与开发者工具版本相关，升级后可能需要重新准备。
- 本项目不提供 Computer Use 鼠标回退。

## 故障排查

遇到启动、登录、端口、扩展运行时或尺寸切换问题时：

```bash
node scripts/wechatide-multi.mjs doctor --json
node scripts/wechatide-multi.mjs status --json
```

更多症状和处理方法见：

- [故障速查](references/troubleshooting.md)

## 开发

```bash
npm run check
npm test
npm run build
```

构建产物：

```text
dist/wechatide-multi-instance-<version>.zip
```

测试覆盖：

- profile 租约和账号绑定
- 账号指纹
- CDP 设备切换
- 登录二维码状态识别
- 扩展运行时端口补丁
- 实例容量计算
- profile 缓存清理边界和 dry-run

## 项目结构

```text
.
├── SKILL.md
├── agents/
├── references/
├── scripts/
├── test/
├── docs/
├── package.json
└── package-lock.json
```

## 贡献

- 提交前运行 `npm run check` 和 `npm test`
- 涉及开发者工具内部行为的改动，请附上实际版本和复现结果
- 不要提交 profile、登录二维码、Cookie、Token 或任何账号私密信息
- 新增兼容逻辑时请说明适用的开发者工具版本

## 致谢与参考

本项目的设计受益于以下开源项目的验证结果、故障记录和工程思路：

- [Ethanxegg/wechatide-multi-instance](https://github.com/Ethanxegg/wechatide-multi-instance)：独立安装副本、独立 profile 和账号隔离实践，并验证了同一微信账号跨 DevTools 客户端登录的冲突。
- [Jiyuu-c/wechat-miniapp-devtools](https://github.com/Jiyuu-c/wechat-miniapp-devtools)：多个 Agent 通过租约和队列共享 DevTools/Automator 的模型。
- [weapp-vite/weapp-vite](https://github.com/weapp-vite/weapp-vite)：多版本、多安装目录和 CLI 登录态处理；明确避免复制 ticket、Cookie 和账号数据。
- [WaterTian/wechat-devtools-mcp](https://github.com/WaterTian/wechat-devtools-mcp)：单 daemon、IDE 端口冲突和通过 macOS LaunchServices 保留 GUI 登录态的实践。
- [Sumkor/wechat-devtools](https://github.com/Sumkor/wechat-devtools)：macOS Electron CDP、Automator 以及单根实例租约思路。
- [Nightwalk2001/MiniHeadless](https://github.com/Nightwalk2001/MiniHeadless)：集中 ticket owner、session 锁和同账号 headless 多会话的探索。本项目只参考其结论，没有内嵌 MiniHeadless。
- [mileson/weapp-devtools-mcp](https://github.com/mileson/weapp-devtools-mcp)：DevTools ticket 参数和账号身份边界的研究参考。

以上项目均采用 MIT License。本项目只借鉴架构思路、公开行为和测试结论，没有直接复制上述项目的源代码；依赖库仍分别遵循各自许可证。

同时感谢微信开发者工具提供的 CLI、CDP 和 Automator 能力。

本项目与腾讯、微信团队无隶属或官方关联。

## License

[MIT](LICENSE) © 2026 [HonLuk](https://github.com/HonLuk)
