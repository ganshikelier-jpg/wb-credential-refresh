---
name: wb-credential-refresh
description: WorkBuddy 凭据刷新（PC 桌面版 → 手机 DSH Go）。用户说"WB登录掉了/凭据过期/重新导入密钥/手机DSH掉登录/更新wb token"时使用：解密 PC 端 WorkBuddy 加密登录态，转换成手机 DSH Go 的 dsh-connect-workbuddy 插件可读的明文 auth JSON，通过 adb 推送到手机、重启 App 并归档备份。
whenToUse: 手机 DSH Go 的 dsh-connect-workbuddy 插件显示未登录、token 被拒、或凭据过期时；或 PC 端 WorkBuddy 重新登录后需要同步到手机时
---

# WorkBuddy 凭据刷新（PC → 手机 DSH Go）

> **手机端必须先安装 DSH Go 和 `dsh-connect-workbuddy` 插件**（把 WorkBuddy 模型接入 DSH 的插件，npm 包名 `dsh-connect-workbuddy`）。
> 本 skill 只是「手机端迁移 / 凭据同步」这一步：把 PC 端 WorkBuddy 桌面版的登录态解密、转格式后推给手机插件，**不包含插件本体**。

手机 DSH Go 的 `dsh-connect-workbuddy` 插件读的是**明文** auth JSON，而 WorkBuddy 桌面版 5.6.0+ 把凭据文件里的 token 字段加密成了（`$wbEncrypted` 信封）。本技能负责：**解密 → 转格式 → 推到手机 → 重启 App → 归档备份**。

**不要手写 token、不要找别的工具、不要改插件源码**——跑脚本即可。脚本全程只打印 domain / 昵称 / 到期时间，不会打印 token。

## 一键入口

脚本：`scripts/wb-cred-refresh.mjs`

```bash
node scripts/wb-cred-refresh.mjs [选项]
```

| 选项 | 含义 |
| --- | --- |
| （无） | 全流程：解密 → 转换 → 推送 → 重启手机 App → 归档 |
| `--check` | 只检查环境：打印自动探测到的 WorkBuddy / adb / 认证目录，不解密不连手机 |
| `--dry-run` | 只解密转换到临时目录，不碰手机（先验证 token 是否有效） |
| `--no-restart` | 推送但不重启手机 App |
| `--key-only` | 只打印 atRestSecretKey（排障用） |
| `--no-archive` | 不保存明文归档 |
| `--wb <path>` | 指定 `WorkBuddy-app.exe` 路径（默认自动探测；也可设 `WB_EXE`） |
| `--adb <path>` | 指定 `adb.exe` 路径（默认自动探测；也可设 `ADB`） |
| `--package <pkg>` | 手机 DSH Go 包名（默认自动探测；也可设 `DSH_GO_PACKAGE`） |
| `--phone-dir <dir>` | 手机凭据目录（默认 `/sdcard/Download/wbauth`） |
| `--archive-dir <dir>` | 明文归档目录（默认 `~/Documents/wb-credential-refresh-archive`） |
| `-h, --help` | 帮助 |

Node.js 18+ 即可（脚本只用内置模块）。Windows 上如果 PATH 里没有 node，可用任意已安装的 Node 绝对路径来跑同一个脚本。

## 用户话语 → 动作

| 用户说 | 执行 |
| --- | --- |
| "WB 登录掉了" / "凭据过期了" / "重新导入密钥" / "手机掉登录了" | 全流程 |
| "先看看 token 还有效吗" / "别动手机" | `--dry-run` |
| "只推不重启" | `--no-restart` |
| "帮我取一下密钥" | `--key-only` |
| "环境对不对/怎么找不到 WorkBuddy" | `--check` |

**前置条件**：用户必须先在 **PC 上打开并登录 WorkBuddy 桌面版**。脚本读的是 PC 的登录态，PC 没登录就无解。手机需已安装 DSH Go + `dsh-connect-workbuddy` 插件，并打开 USB 调试、授权本机 adb。

## 执行流程

1. **先确认环境与 PC 端已登录**：`--check` 看探测结果；`--dry-run` 跑一次，它会打印每个区的 domain / 昵称 / token 到期时间。
   - 报「token 已过期」→ 让用户去 PC 桌面版重新登录，别往下走。
   - 报「解出来没有 accessToken」→ 桌面版没登录，或登录态没落盘（重新登录后等几秒再试）。
   - 找不到 WorkBuddy → 让用户确认 WorkBuddy 桌面版在运行，或传 `--wb "<...>\WorkBuddy-app.exe"`。
2. **确认手机连上**：`adb devices` 要有 `device`（不是 `offline`/空）；找不到 adb 就传 `--adb` 或设 `ADB` 环境变量。
3. 跑全流程。
4. **验证**（脚本最后会打印命令，需在手机 DSH 会话里执行）：
   ```bash
   adb push <workDir>/verify.sh /sdcard/wbver.sh
   # 手机 DSH 会话里发消息：sh /sdcard/wbver.sh
   adb pull /sdcard/wbver.txt && cat wbver.txt
   ```
   期望：CN signed in / Global signed in / Local accounts 各 1。
5. 收尾删临时文件：删除临时目录 `<tmp>/wb-cred-refresh`（`%TEMP%\wb-cred-refresh`），手机上 `rm -f /sdcard/wbver.sh /sdcard/wbver.txt`。

## 默认约定与自动探测

| 项 | 说明 |
| --- | --- |
| WorkBuddy 可执行文件 | 自动探测：运行中的 WorkBuddy / WorkBuddyAI 进程路径（优先国内版 `WorkBuddy-app.exe`，其次 `WorkBuddyAI-app.exe`，同类里选版本号最高的）→ 常见安装目录；找不到用 `--wb` / `WB_EXE` 指定 |
| 取密钥方式 | 用 WorkBuddy 自带 Electron，`ELECTRON_RUN_AS_NODE=1` 跑 `-e` 脚本调 `process._linkedBinding("electron_browser_workbuddy_storage").loggerGet()`，从返回 JSON 读 `atRestSecretKey`（随版本轮换，所以每次现取，不写死） |
| PC 凭据目录 | `%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\` |
| CN 凭据文件 | `workbuddy-desktop.info` |
| Global 凭据文件 | `workbuddy-desktop-ai.info` |
| 手机凭据目录 | `/sdcard/Download/wbauth/`（`--phone-dir` 可改） |
| 手机插件读的路径 | 插件设置项「认证文件」= `/sdcard/Download/wbauth/workbuddy-desktop.info` |
| 手机 vault | `/root/.dsh/workbuddy-vault/{cn,global}/<accountId>.json` |
| 手机包名 | 自动从 `adb shell pm list packages` 里找（默认 `io.github.ccch1mneyyy.dsh_app`，`--package` 可覆盖） |
| 归档目录 | 默认 `~/Documents/wb-credential-refresh-archive`（`--archive-dir` 可改，`--no-archive` 跳过）；里面是明文凭据，别传网盘/git |
| 临时目录 | `<系统临时目录>/wb-cred-refresh`（`%TEMP%\wb-cred-refresh`） |

## 解密算法（脚本已实现，改脚本时才看）

```
密钥 = sha256(atRestSecretKey 的 UTF-8 字节)  → 32 字节
算法 = aes-256-gcm, authTagLength 16
AAD  = "WB-AAD\0" + [1] + lenPrefixed("WBEV1") + lenPrefixed("sym-v1")
     + uint32BE(suite) + lenPrefixed(keyId) + [2,0,0]
     （lenPrefixed = 4 字节 BE 长度 + UTF-8 字节）
```

信封格式：`{"suite":1,"keyId":"<hex>","nonce":"<b64,12B>","authTag":"<b64,16B>","ciphertext":"<b64>"}`

输出格式（手机插件 `parseWorkBuddyAuth` 认的）：

```json
{
  "auth": { "accessToken":"…", "refreshToken":"…", "tokenType":"Bearer",
            "expiresAt":<秒>, "refreshExpiresAt":<秒>, "domain":"www.workbuddy.cn" },
  "account": { "uid":"…", "uin":"…", "nickname":"…" }
}
```

⚠️ `expiresAt` 是**秒**（不是毫秒）。国际版文件里可能是毫秒，插件的 `expiryToMs` 会自适应，但统一写秒最稳。

## 注意事项

- **手机端必须先装好 DSH Go + `dsh-connect-workbuddy` 插件**；没装插件推了也没人读。
- **手机 `/root` adb 读不到**（无 root）。要操作 vault 只能写 shell 脚本推到 `/sdcard/`，在手机 DSH 会话里执行。
- **手机 DSH 会话执行 shell 可能会弹权限面板** → 选择「本对话都允许」。
- **旧凭据会留在 vault 里**：新凭据推进去后 `Local accounts` 可能变 2。用户要求时才删旧的（`/root/.dsh/workbuddy-vault/<region>/<旧accountId>.json`）。
- **不要把 token 打印到聊天**。脚本只打印 domain / 昵称 / 到期时间。
- 凭据是明文真凭据，可能长期有效。归档目录、临时目录里的明文文件不要传网盘、不要提交 git。
- 插件到期前会自动续期，**正常情况下不需要跑本技能**，只在掉登录 / 换账号 / PC 重新登录后同步时用。
- 插件卡片自带「导出账号 / 导入账号」可以作为手动替代路线。

## 故障排查

| 现象 | 原因 / 处理 |
| --- | --- |
| `No such binding was linked` | 用的不是 WorkBuddy 的 Electron。脚本默认用探测到的 `WorkBuddy-app.exe`；手动指定时确认是 `WorkBuddy-app.exe` / `WorkBuddyAI-app.exe`，不是 DSH 或系统 node |
| `解出来没有 accessToken` | PC 桌面版没登录，或登录态只在内存里没落盘。重新登录后等几秒 |
| `token 已过期` | PC 端 token 本身过期了，去桌面版重新登录 |
| `找不到 WorkBuddy-app.exe` | 先打开 WorkBuddy 桌面版；或 `--wb "<完整路径>"` / 设 `WB_EXE`；也可设 `WB_ROOT` 指向安装目录 |
| `找不到 adb.exe` | 安装 Android platform-tools 并加入 PATH，或 `--adb "<路径>"` / 设 `ADB` |
| `没有已连接的 adb 设备` | 解锁手机、确认 USB 调试、允许本机调试；必要时 `adb kill-server && adb start-server` |
| 推送成功但插件仍未登录 | 忘了重启 App（去掉 `--no-restart` 重跑，或手动重启）；或插件「认证文件」设置项指向了别的路径 |
| `Local accounts: 2` | 旧凭据还在 vault，正常。要清就删旧 accountId 的 json |
