# wb-credential-refresh
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-blue)](https://github.com/the-shop/mitnc/blob/main/LICENSE)


**WorkBuddy 凭据刷新（PC 桌面版 → 手机 DSH Go）** —— 一个给 DSH（DeepSeek Harness）用的 Skill：把 PC 端 WorkBuddy 桌面版的登录凭据解密、转换成手机插件认的明文格式，并通过 adb 推送到手机里，解决手机端掉登录 / 凭据过期 / PC 重新登录后需要同步的问题。

> **⚠️ 手机端必须先安装 `dsh-connect-workbuddy` 插件**（把 WorkBuddy 模型接入 DSH 的手机端插件，npm 包 [`dsh-connect-workbuddy`](https://www.npmjs.com/package/dsh-connect-workbuddy)，GitHub：[dingminhua/dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy)）。
> 本仓库**不包含**该插件，也不修改它，只负责「PC 凭据 → 手机插件」这一步迁移。桌面端对应原项目为 [`corrinehu/dsh-workbuddy-connect`](https://github.com/corrinehu/dsh-workbuddy-connect)。

---

## 为什么需要它

- WorkBuddy 桌面版 **5.6.0+** 会把凭据文件里的 token 字段加密成 `$wbEncrypted` 信封，磁盘上不再有明文 token。
- 手机 DSH Go 上的 `dsh-connect-workbuddy` 插件读的是**明文 auth JSON**。
- 本 skill 用 WorkBuddy 自带的 Electron 现取解密密钥，把信封解开、转成插件认的格式，再 `adb push` 到手机凭据目录并重启 App。

整个流程脚本只打印域名 / 昵称 / 到期时间，**不会打印 token**。

---

## 前置条件

1. **Windows PC**，已安装并**登录** WorkBuddy 桌面版（脚本要读它的登录态）。
2. **手机已安装 DSH Go + `dsh-connect-workbuddy` 插件**（必须），插件里「认证文件」指向 `/sdcard/Download/wbauth/workbuddy-desktop.info`。
3. 手机用 USB 连接电脑，打开 USB 调试并允许本机调试（`adb devices` 能看到 `device`）。
4. 有 `adb`（Android platform-tools）；没有的话用 `--adb` 指定路径。
5. Node.js 18+（脚本只用了内置模块）。

---

## 快速开始

```bash
# 0. 克隆并进入目录
git clone https://github.com/ganshikelier-jpg/wb-credential-refresh.git
cd wb-credential-refresh

# 1. 先查环境（只读：打印自动探测到的 WorkBuddy / adb / 认证目录）
node scripts/wb-cred-refresh.mjs --check

# 2. 干跑验证：只解密转换到临时目录，不碰手机
node scripts/wb-cred-refresh.mjs --dry-run

# 3. 全流程：解密 → 转换 → adb 推送 → 重启手机 DSH Go → 归档
node scripts/wb-cred-refresh.mjs
```

验证（脚本最后会打印具体命令，需要手机 DSH 会话配合）：

```bash
adb push %TEMP%\wb-cred-refresh\verify.sh /sdcard/wbver.sh
# 在手机 DSH 会话里发： sh /sdcard/wbver.sh
adb pull /sdcard/wbver.txt && cat wbver.txt
```

期望看到：`CN signed in` / `Global signed in` / `Local accounts` 各 1。

收尾清理：

```powershell
# 删除临时目录（里面有明文凭据）
Remove-Item -Recurse -Force "$env:TEMP\wb-cred-refresh"
adb shell rm -f /sdcard/wbver.sh /sdcard/wbver.txt
```

### 常用选项

| 选项 | 含义 |
| --- | --- |
| （无） | 全流程：解密 → 转换 → 推送 → 重启手机 App → 归档 |
| `--check` | 只检查环境，不解密不连手机 |
| `--dry-run` | 只解密转换到临时目录，不碰手机 |
| `--no-restart` | 推送但不重启手机 App |
| `--key-only` | 只打印 `atRestSecretKey`（排障用） |
| `--no-archive` | 不保存明文归档 |
| `--wb <path>` | 指定 `WorkBuddy-app.exe` 路径（默认自动探测；也可设 `WB_EXE`） |
| `--adb <path>` | 指定 `adb.exe` 路径（默认自动探测；也可设 `ADB`） |
| `--package <pkg>` | 手机 DSH Go 包名（默认自动探测；也可设 `DSH_GO_PACKAGE`） |
| `--phone-dir <dir>` | 手机凭据目录（默认 `/sdcard/Download/wbauth`） |
| `--archive-dir <dir>` | 明文归档目录（默认 `~/Documents/wb-credential-refresh-archive`） |
| `-h`, `--help` | 帮助 |

---

## 自动探测规则（不用手填路径）

| 对象 | 自动探测顺序 | 覆盖方式 |
| --- | --- | --- |
| WorkBuddy 可执行文件 | 运行中的 `WorkBuddy*` 进程路径（优先国内版 `WorkBuddy-app.exe`，其次国际版 `WorkBuddyAI-app.exe`，同类取最高版本）→ 常见安装目录（`%LOCALAPPDATA%\Programs\WorkBuddy*` 等） | `--wb "<完整路径>"` 或环境变量 `WB_EXE` / `WB_ROOT` |
| 解密密钥 `atRestSecretKey` | 每次运行用 WorkBuddy 自带 Electron（`ELECTRON_RUN_AS_NODE=1`）调 `loggerGet()` 现取，不写死（会随 App 版本轮换） | — |
| PC 凭据目录 | `%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\`（CN：`workbuddy-desktop.info`；Global：`workbuddy-desktop-ai.info`） | — |
| adb | `PATH` 中的 `adb` → `ANDROID_HOME` / `ANDROID_SDK_ROOT` → `%LOCALAPPDATA%\Android\Sdk\platform-tools` → `~/platform-tools`、`~/Downloads/platform-tools`、`C:\platform-tools` 等 | `--adb "<路径>"` 或环境变量 `ADB` |
| 手机包名 | `adb shell pm list packages` 里找，优先 `io.github.ccch1mneyyy.dsh_app` | `--package <pkg>` 或 `DSH_GO_PACKAGE` |
| 归档目录 | `~/Documents/wb-credential-refresh-archive` | `--archive-dir <dir>` / `--no-archive` |

---

## 原理简述

1. 向 `WorkBuddy-app.exe`（`ELECTRON_RUN_AS_NODE=1`）执行 `-e 'process.stdout.write(String(process._linkedBinding("electron_browser_workbuddy_storage").loggerGet()))'`，拿到 `atRestSecretKey`。
2. 对凭据文件里的 `$wbEncrypted` 信封用 AES-256-GCM 解密：`密钥 = sha256(atRestSecretKey)`，AAD 由 `"WB-AAD\0" + [1] + lenPrefixed("WBEV1") + lenPrefixed("sym-v1") + uint32BE(suite) + lenPrefixed(keyId) + [2,0,0]` 拼出。
3. 转成手机插件 `parseWorkBuddyAuth` 认的结构：`{ auth: { accessToken, refreshToken, tokenType, expiresAt(秒), refreshExpiresAt(秒), domain }, account: { uid, uin, nickname } }`。
4. 备份手机旧文件 → `adb push` 到 `/sdcard/Download/wbauth/` → `am force-stop` + 启动 DSH Go → 打印验证命令。
5. 可选归档一份到本地归档目录（明文，注意保管）。

---

## ⚠️ 安全注意

- 脚本只打印域 / 昵称 / 到期时间，**不打印 token**；但临时目录和归档目录里落地的是**明文真凭据**，用完请删临时目录，不要把归档目录传到网盘或提交进 git。
- 仓库本身不包含任何 token、密钥或账号文件；`.gitignore` 已忽略归档/临时产物。
- 手机端无 root 时 adb 读不到 `/root`，操作 vault 需要写 shell 脚本推到 `/sdcard/` 在手机 DSH 会话里执行；执行 shell 可能弹权限面板，选「本对话都允许」。
- 旧凭据会留在手机 vault 里，新凭据写入后 `Local accounts` 可能显示 2 个，属正常；要清旧的需在手机里删对应 accountId 的 json。

---

## 作为 DSH Skill 使用

把整个目录复制到 DSH 的 skills 目录（例如 `~/.dsh/skills/wb-credential-refresh`）。DSH Agent 读到 `SKILL.md` 后，会在用户说「WB 登录掉了 / 凭据过期 / 手机 DSH 掉登录」时按文档执行脚本。`SKILL.md` 是本项目的 Skill 说明书，`README.md` 是你正在看的项目介绍。

---

## 排错

| 现象 | 原因 / 处理 |
| --- | --- |
| `No such binding was linked` | 用的不是 WorkBuddy 的 Electron；确认 `--wb` 指向 `WorkBuddy-app.exe` / `WorkBuddyAI-app.exe` |
| `找不到 WorkBuddy-app.exe` | 先打开 WorkBuddy 桌面版；或 `--wb` / `WB_EXE` / `WB_ROOT` 指定 |
| `解出来没有 accessToken` | PC 端没登录或登录态没落盘；重新登录后等几秒 |
| `token 已过期` | 去 PC 桌面版重新登录 |
| `找不到 adb.exe` | 装 platform-tools 加 PATH，或 `--adb` |
| `没有已连接的 adb 设备` | 解锁手机、确认 USB 调试已授权；`adb kill-server && adb start-server` |
| 推送成功但插件仍未登录 | 没重启 App（别加 `--no-restart`）；或插件「认证文件」路径不是 `/sdcard/Download/wbauth/workbuddy-desktop.info` |
| `Local accounts: 2` | 旧凭据还在 vault，正常 |

---

## 相关项目

- 手机端插件：[dingminhua/dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy)（MIT）—— **手机端必须安装**
- 桌面端原项目：[corrinehu/dsh-workbuddy-connect](https://github.com/corrinehu/dsh-workbuddy-connect) —— 本 skill 是针对它的手机版迁移过程补充
- WorkBuddy 桌面版：腾讯 WorkBuddy（国内版 / 国际版 WorkBuddy AI）

## 许可

[MIT](LICENSE)
