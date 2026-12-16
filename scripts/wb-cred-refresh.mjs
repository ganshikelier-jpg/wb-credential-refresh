#!/usr/bin/env node
/**
 * WorkBuddy 凭据刷新：PC 桌面版登录态 → 手机 DSH Go 插件可读的明文 auth 文件
 *
 * 背景：WorkBuddy 桌面版 5.6.0+ 把凭据文件里的 token 字段加密成 `$wbEncrypted` 信封，
 * 而手机 DSH Go 上的 dsh-connect-workbuddy 插件读的是明文 auth JSON。本脚本负责：
 *   解密（向 WorkBuddy 现取 atRestSecretKey）→ 转格式 → adb 推送 → 重启 App → 归档备份
 *
 * 用法：
 *   node scripts/wb-cred-refresh.mjs                 全流程：解密 + 转换 + 推送 + 重启 + 归档
 *   node scripts/wb-cred-refresh.mjs --dry-run       只解密转换到临时目录，不碰手机
 *   node scripts/wb-cred-refresh.mjs --no-restart    推送但不重启手机 App
 *   node scripts/wb-cred-refresh.mjs --key-only      只打印 atRestSecretKey（排障用）
 *   node scripts/wb-cred-refresh.mjs --no-archive    不保存明文归档
 *   node scripts/wb-cred-refresh.mjs --check         只检查环境（自动探测结果），不解密不连手机
 *
 * 可选参数（不传则自动探测）：
 *   --wb <path>          WorkBuddy-app.exe 完整路径（或设环境变量 WB_EXE）
 *   --adb <path>         adb.exe 完整路径（或设环境变量 ADB）
 *   --package <pkg>      手机 DSH Go 包名（或设环境变量 DSH_GO_PACKAGE）
 *   --phone-dir <dir>    手机凭据目录（默认 /sdcard/Download/wbauth）
 *   --archive-dir <dir>  明文归档目录（默认 用户目录/Documents/wb-credential-refresh-archive）
 *
 * 所有日志只打印 domain / 昵称 / 到期时间，绝不打印 token 本身。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'

const HELP = `WorkBuddy 凭据刷新（PC → 手机 DSH Go）

用法：
  node scripts/wb-cred-refresh.mjs [选项]

选项：
  --dry-run            只解密转换到临时目录，不碰手机（先验证 token 是否有效）
  --no-restart         推送后不重启手机 App
  --key-only           只打印 atRestSecretKey（排障用）
  --no-archive         不保存明文归档
  --wb <path>          WorkBuddy-app.exe 路径（默认自动探测；也可设 WB_EXE）
  --adb <path>         adb 路径（默认自动探测；也可设 ADB）
  --package <pkg>      手机 DSH Go 包名（默认自动探测）
  --phone-dir <dir>    手机凭据目录（默认 /sdcard/Download/wbauth）
  --archive-dir <dir>  明文归档目录（默认 用户目录/Documents/wb-credential-refresh-archive）
  --check              只检查环境（打印探测到的 WorkBuddy / adb / 认证目录），不解密不连手机
  -h, --help           显示本帮助

注意：手机端必须先安装 DSH Go 以及 dsh-connect-workbuddy 插件。`

// ---------- 参数 ----------
const argv = process.argv.slice(2)
const opts = { dryRun: false, noRestart: false, keyOnly: false, noArchive: false, check: false }
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--dry-run') opts.dryRun = true
  else if (a === '--no-restart') opts.noRestart = true
  else if (a === '--key-only') opts.keyOnly = true
  else if (a === '--no-archive') opts.noArchive = true
  else if (a === '--check') opts.check = true
  else if (a === '-h' || a === '--help') opts.help = true
  else if (a === '--wb') opts.wbExe = argv[++i]
  else if (a === '--adb') opts.adb = argv[++i]
  else if (a === '--package') opts.pkg = argv[++i]
  else if (a === '--phone-dir') opts.phoneAuthDir = argv[++i]
  else if (a === '--archive-dir') opts.archiveDir = argv[++i]
  else {
    console.error(`未知参数：${a}（用 --help 查看用法）`)
    process.exit(2)
  }
}
if (opts.help) { console.log(HELP); process.exit(0) }

// ---------- 配置（能自动探测的都自动探测，其余给可用默认值） ----------
const DEFAULT_PHONE_DIR = '/sdcard/Download/wbauth'
const DEFAULT_PACKAGE = 'io.github.ccch1mneyyy.dsh_app'

const CFG = {
  wbExe: '',
  authDir: path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    'CodeBuddyExtension', 'Data', 'Public', 'auth'),
  adb: '',
  phoneAuthDir: opts.phoneAuthDir || DEFAULT_PHONE_DIR,
  pkg: '',
  archiveDir: opts.archiveDir || path.join(os.homedir(), 'Documents', 'wb-credential-refresh-archive'),
  workDir: path.join(os.tmpdir(), 'wb-cred-refresh'),
}

const FILES = [
  { src: 'workbuddy-desktop.info',    dst: 'workbuddy-desktop.info',    label: 'CN 国内版' },
  { src: 'workbuddy-desktop-ai.info', dst: 'workbuddy-desktop-ai.info', label: 'Global 国际版' },
]

function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

function runCapture(exe, args, options = {}) {
  try {
    const r = spawnSync(exe, args, { encoding: 'utf8', timeout: 30000, windowsHide: true, ...options })
    return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim(), status: r.status }
  } catch (e) {
    return { ok: false, out: '', err: String(e && e.message ? e.message : e), status: -1 }
  }
}

// ---------- 自动探测 WorkBuddy-app.exe ----------
function candidateWorkBuddyExesUnder(root) {
  const out = []
  if (!root || !fs.existsSync(root)) return out
  try {
    const st = fs.statSync(root)
    if (st.isFile()) { if (/WorkBuddy(AI)?(-app)?\.exe$/i.test(root)) out.push(root); return out }
  } catch (e) { return out }
  // root 本身可能就是一个版本目录（...\versions\5.13.1）
  for (const exeName of ['WorkBuddy-app.exe', 'WorkBuddyAI-app.exe']) {
    const exe = path.join(root, exeName)
    if (fs.existsSync(exe)) out.push(exe)
  }
  const addVersions = (base) => {
    const versions = path.join(base, 'versions')
    if (!fs.existsSync(versions)) return
    for (const name of fs.readdirSync(versions)) {
      for (const exeName of ['WorkBuddy-app.exe', 'WorkBuddyAI-app.exe']) {
        const exe = path.join(versions, name, exeName)
        if (fs.existsSync(exe)) out.push(exe)
      }
    }
  }
  addVersions(root)
  for (const sub of ['WorkBuddy', 'WorkBuddyAI', 'WorkBuddy AI', 'workbuddy', 'WorkBuddy CN', 'WorkBuddyCN']) {
    addVersions(path.join(root, sub))
  }
  // 两层的常见布局：<root>\<任意子目录>\versions\<ver>\WorkBuddy-app.exe
  try {
    for (const name of fs.readdirSync(root)) {
      const sub = path.join(root, name)
      try { if (fs.statSync(sub).isDirectory()) addVersions(sub) } catch (e) {}
    }
  } catch (e) {}
  return out
}

/** 优先 WorkBuddy-app.exe（国内版），其次 WorkBuddyAI-app.exe；同类型里版本号越高越优先 */
function pickNewestExe(list) {
  const unique = [...new Set(list)].filter(p => /WorkBuddy(AI)?-app\.exe$/i.test(p))
  const rank = (p) => (/WorkBuddy-app\.exe$/i.test(p) ? 1 : 0)
  const version = (p) => {
    const m = p.match(/[\\/]versions[\\/]([^\\/]+)[\\/]/i)
    return m ? m[1] : ''
  }
  unique.sort((a, b) => rank(b) - rank(a) || version(b).localeCompare(version(a), undefined, { numeric: true }))
  return unique[0] || ''
}

/** 从正在运行的 WorkBuddy / WorkBuddyAI 进程反推可执行文件（装在自定义路径时最可靠） */
function runningWorkBuddyExe() {
  if (process.platform !== 'win32') return ''
  const ps = runCapture('powershell.exe', [
    '-NoProfile', '-Command',
    "Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.ProcessName -like '*WorkBuddy*' } | Select-Object -ExpandProperty Path -Unique",
  ])
  if (!ps.ok || !ps.out) return ''
  const found = []
  for (const raw of ps.out.split(/\r?\n/)) {
    const p = raw.trim()
    if (!p || !fs.existsSync(p)) continue
    if (/WorkBuddy(AI)?-app\.exe$/i.test(p)) { found.push(p); continue }
    // 进程可能是 <root>\WorkBuddy.exe 或 ...\versions\5.13.1\WorkBuddyAI-app.exe：去它附近找 *-app.exe
    found.push(...candidateWorkBuddyExesUnder(path.dirname(p)))
  }
  return pickNewestExe(found)
}

function resolveWorkBuddyExe() {
  const explicit = opts.wbExe || process.env.WB_EXE || process.env.WORKBUDDY_EXE
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error('指定的 WorkBuddy 可执行文件不存在：' + explicit)
    return explicit
  }
  const fromProc = runningWorkBuddyExe()
  if (fromProc) return fromProc
  const local = process.env.LOCALAPPDATA || ''
  const roaming = process.env.APPDATA || ''
  const pf = process.env.ProgramFiles || ''
  const pf86 = process.env['ProgramFiles(x86)'] || ''
  const roots = [
    process.env.WB_ROOT,
    local && path.join(local, 'Programs', 'WorkBuddy'),
    local && path.join(local, 'Programs', 'WorkBuddy AI'),
    local && path.join(local, 'Programs', 'WorkBuddyAI'),
    local && path.join(local, 'Programs', 'workbuddy'),
    local && path.join(local, 'WorkBuddy'),
    local && path.join(local, 'WorkBuddy AI'),
    roaming && path.join(roaming, 'WorkBuddy'),
    pf && path.join(pf, 'WorkBuddy'),
    pf86 && path.join(pf86, 'WorkBuddy'),
    'C:\\Program Files\\WorkBuddy',
  ].filter(Boolean)
  const found = []
  for (const root of roots) found.push(...candidateWorkBuddyExesUnder(root))
  const picked = pickNewestExe(found)
  if (picked) return picked
  throw new Error('找不到 WorkBuddy-app.exe。请先打开并登录 PC 端 WorkBuddy 桌面版；若装在自定义路径，请加 --wb "<完整路径>" 或设置环境变量 WB_EXE')
}

function resolveAdb() {
  const explicit = opts.adb || process.env.ADB || process.env.ADB_PATH
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error('指定的 adb 不存在：' + explicit)
    return explicit
  }
  const whereCmd = process.platform === 'win32' ? 'where' : 'which'
  const onPath = runCapture(whereCmd, ['adb'])
  if (onPath.ok && onPath.out) {
    const first = onPath.out.split(/\r?\n/).map(s => s.trim()).find(Boolean)
    if (first && fs.existsSync(first)) return first
  }
  const local = process.env.LOCALAPPDATA || ''
  const candidates = [
    process.env.ANDROID_HOME && path.join(process.env.ANDROID_HOME, 'platform-tools', 'adb.exe'),
    process.env.ANDROID_SDK_ROOT && path.join(process.env.ANDROID_SDK_ROOT, 'platform-tools', 'adb.exe'),
    local && path.join(local, 'Android', 'Sdk', 'platform-tools', 'adb.exe'),
    path.join(os.homedir(), 'platform-tools', 'adb.exe'),
    path.join(os.homedir(), 'Downloads', 'platform-tools', 'adb.exe'),
    local && path.join(local, 'Microsoft', 'WinGet', 'Links', 'adb.exe'),
    'C:\\ProgramData\\chocolatey\\bin\\adb.exe',
    'C:\\platform-tools\\adb.exe',
    'D:\\platform-tools\\adb.exe',
    'C:\\Android\\platform-tools\\adb.exe',
  ].filter(Boolean)
  for (const c of candidates) if (fs.existsSync(c)) return c
  throw new Error('找不到 adb.exe。请安装 Android platform-tools 并加入 PATH，或用 --adb "<路径>" / 环境变量 ADB 指定')
}

// ---------- 1. 取 atRestSecretKey ----------
function atRestKey() {
  const helper = 'process.stdout.write(String(process._linkedBinding("electron_browser_workbuddy_storage").loggerGet()))'
  const r = spawnSync(CFG.wbExe, ['-e', helper], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8', timeout: 120000, windowsHide: true,
  })
  const out = (r.stdout || '').trim()
  if (!out) throw new Error('取 atRestSecretKey 失败：' + ((r.stderr || 'no output').slice(0, 300)))
  let payload
  try { payload = JSON.parse(out) } catch { throw new Error('atRestSecretKey 输出不是 JSON：' + out.slice(0, 200)) }
  if (!payload.atRestSecretKey) throw new Error('输出里没有 atRestSecretKey 字段')
  return payload.atRestSecretKey
}

// ---------- 2. 解密 ----------
const lp = (s) => { const b = Buffer.from(s, 'utf8'); const l = Buffer.alloc(4); l.writeUInt32BE(b.length, 0); return Buffer.concat([l, b]) }
function buildAad(suite, keyId) {
  const u32 = Buffer.alloc(4); u32.writeUInt32BE(suite >>> 0, 0)
  return Buffer.concat([
    Buffer.from('WB-AAD\0', 'binary'),
    Buffer.from([1]),
    lp('WBEV1'), lp('sym-v1'), u32, lp(keyId),
    Buffer.from([2, 0, 0]),
  ])
}
function makeOpener(secret) {
  const key = crypto.createHash('sha256').update(secret, 'utf8').digest()
  return function open(field) {
    if (!field || typeof field !== 'object' || field.$wbEncrypted !== 1) return field
    const env = JSON.parse(Buffer.from(field.envelope, 'base64').toString('utf8'))
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.nonce, 'base64'), { authTagLength: 16 })
    d.setAAD(buildAad(env.suite, env.keyId))
    d.setAuthTag(Buffer.from(env.authTag, 'base64'))
    return Buffer.concat([d.update(Buffer.from(env.ciphertext, 'base64')), d.final()]).toString('utf8')
  }
}

// ---------- 3. 转成手机插件格式 ----------
function convert(open, file, label) {
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
  const a = doc.auth || doc
  const id = doc.account || doc
  const g = (o, k) => (o && o[k] !== undefined ? open(o[k]) : undefined)
  const plain = {
    auth: {
      accessToken: g(a, 'accessToken'),
      refreshToken: g(a, 'refreshToken'),
      tokenType: g(a, 'tokenType') || 'Bearer',
      expiresAt: g(a, 'expiresAt') || 0,
      refreshExpiresAt: g(a, 'refreshExpiresAt') || 0,
      domain: g(a, 'domain') || '',
    },
    account: { uid: g(id, 'uid') || '', uin: g(id, 'uin') || '', nickname: g(id, 'nickname') || '' },
  }
  if (!plain.auth.accessToken) throw new Error(label + ' 解出来没有 accessToken（PC 端可能没登录或登录态没落盘，请先在 WorkBuddy 桌面版登录后等几秒）')
  const jwt = JSON.parse(Buffer.from(plain.auth.accessToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
  const expIso = new Date(jwt.exp * 1000).toISOString()
  if (jwt.exp * 1000 < Date.now()) throw new Error(label + ' 的 token 已过期（' + expIso + '），请先在 WorkBuddy 桌面版重新登录')
  return { plain, expIso, domain: plain.auth.domain, uid: plain.account.uid, nickname: plain.account.nickname }
}

// ---------- 4. adb ----------
function adb(args, options = {}) {
  const r = spawnSync(CFG.adb, args, { encoding: 'utf8', timeout: 120000, windowsHide: true, ...options })
  return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() }
}
function deviceSerial() {
  const r = adb(['devices'])
  const line = r.out.split(/\r?\n/).find(l => /\tdevice$/.test(l))
  if (!line) throw new Error('没有已连接的 adb 设备。请解锁手机、确认已打开 USB 调试并允许本机调试，再执行 adb devices 检查')
  return line.split(/\t/)[0]
}
function resolvePhonePackage(serial) {
  const explicit = opts.pkg || process.env.DSH_GO_PACKAGE
  if (explicit) return explicit
  const r = adb(['-s', serial, 'shell', 'pm', 'list', 'packages'])
  if (r.ok) {
    const pkgs = r.out.split(/\r?\n/).map(l => l.replace(/^package:/, '').trim()).filter(Boolean)
    if (pkgs.includes(DEFAULT_PACKAGE)) return DEFAULT_PACKAGE
    const cand = pkgs.find(p => /dsh/i.test(p) && /app/i.test(p))
    if (cand) return cand
  }
  return DEFAULT_PACKAGE
}

const VERIFY = `#!/system/bin/sh
OUT=/sdcard/wbver.txt
{
echo "=== status ==="
dsh plugin --profile web exec dsh-connect-workbuddy status 2>&1
echo "=== vault ==="
ls -la /root/.dsh/workbuddy-vault/cn/ /root/.dsh/workbuddy-vault/global/ 2>&1
} > $OUT 2>&1
echo done
`

// ---------- main ----------
function main() {
  console.log('== WorkBuddy 凭据刷新（PC → 手机 DSH Go）==')
  if (process.platform !== 'win32') {
    throw new Error('本脚本面向 Windows 上的 WorkBuddy 桌面版（取 atRestSecretKey 依赖其 Electron 的 linked binding）')
  }
  CFG.wbExe = resolveWorkBuddyExe()
  console.log('WorkBuddy  :', CFG.wbExe)

  if (opts.check) {
    console.log('认证目录   :', CFG.authDir, fs.existsSync(CFG.authDir) ? '（存在）' : '（不存在 → 请先在 PC 端登录 WorkBuddy 桌面版）')
    for (const f of FILES) {
      const p = path.join(CFG.authDir, f.src)
      console.log('  ' + f.label + ' :', fs.existsSync(p) ? '有 ' + f.src : '无 ' + f.src)
    }
    try { CFG.adb = resolveAdb(); console.log('adb        :', CFG.adb) } catch (e) { console.log('adb        : 未找到（', e.message, '）') }
    console.log('手机凭据目录:', CFG.phoneAuthDir)
    console.log('归档目录   :', opts.noArchive ? '（--no-archive，不归档）' : CFG.archiveDir)
    console.log('临时目录   :', CFG.workDir)
    return
  }

  const secret = atRestKey()
  if (opts.keyOnly) { console.log('atRestSecretKey =', secret); return }

  const open = makeOpener(secret)
  fs.mkdirSync(CFG.workDir, { recursive: true })
  const staged = []

  for (const f of FILES) {
    const src = path.join(CFG.authDir, f.src)
    if (!fs.existsSync(src)) { console.log('跳过 ' + f.label + '：找不到 ' + src); continue }
    const res = convert(open, src, f.label)
    const outFile = path.join(CFG.workDir, f.dst)
    fs.writeFileSync(outFile, JSON.stringify(res.plain, null, 2))
    staged.push({ ...f, outFile, ...res })
    console.log('解密 ' + f.label + '：' + res.domain + ' / ' + res.nickname + ' / 到期 ' + res.expIso)
  }
  if (staged.length === 0) throw new Error('两个凭据文件都没读到：' + CFG.authDir + '（请先在 PC 端 WorkBuddy 桌面版登录）')

  if (opts.dryRun) {
    console.log('\n--dry-run：文件已生成在 ' + CFG.workDir + '，未推送（确认无误后请删除该临时目录）')
    return
  }

  CFG.adb = resolveAdb()
  console.log('adb        :', CFG.adb)
  const serial = deviceSerial()
  console.log('设备       :', serial)
  CFG.pkg = resolvePhonePackage(serial)
  console.log('手机包名   :', CFG.pkg)

  // 备份手机上现有的
  const bakDir = path.join(CFG.workDir, 'phone-backup')
  fs.mkdirSync(bakDir, { recursive: true })
  adb(['-s', serial, 'shell', 'mkdir -p ' + CFG.phoneAuthDir])
  for (const f of FILES) adb(['-s', serial, 'pull', CFG.phoneAuthDir + '/' + f.dst, path.join(bakDir, f.dst)])

  // 推送
  for (const s of staged) {
    const r = adb(['-s', serial, 'push', s.outFile, CFG.phoneAuthDir + '/' + s.dst])
    if (!r.ok) throw new Error('推送 ' + s.dst + ' 失败：' + r.err)
    console.log('已推送 ' + s.dst)
  }

  // 归档一份（默认保存明文凭据，介意的话加 --no-archive 或指定 --archive-dir）
  if (!opts.noArchive) {
    try {
      fs.mkdirSync(CFG.archiveDir, { recursive: true })
      for (const s of staged) fs.copyFileSync(s.outFile, path.join(CFG.archiveDir, s.dst))
      console.log('已归档到 ' + CFG.archiveDir + '（明文凭据，请勿上传网盘/git）')
    } catch (e) { console.log('归档跳过：' + e.message) }
  }

  if (opts.noRestart) { console.log('\n--no-restart：请手动重启手机 DSH Go 后验证'); return }

  console.log('\n重启手机 DSH Go…')
  adb(['-s', serial, 'shell', 'am force-stop ' + CFG.pkg])
  sleep(2000)
  adb(['-s', serial, 'shell', 'monkey -p ' + CFG.pkg + ' -c android.intent.category.LAUNCHER 1'])
  sleep(12000)

  console.log('\n== 下一步：验证（需在手机 DSH 会话里执行）==')
  console.log('  verify.sh 已备好：' + path.join(CFG.workDir, 'verify.sh'))
  console.log('  1) adb push ' + path.join(CFG.workDir, 'verify.sh') + ' /sdcard/wbver.sh')
  console.log('  2) 手机 DSH 会话里发：sh /sdcard/wbver.sh')
  console.log('  3) adb pull /sdcard/wbver.txt 查看结果')
  console.log('  期望看到：CN signed in / Global signed in / Local accounts 各 1')
  console.log('  收尾：删除临时目录 ' + CFG.workDir + '，手机上 rm -f /sdcard/wbver.sh /sdcard/wbver.txt')
}

try {
  fs.mkdirSync(CFG.workDir, { recursive: true })
  fs.writeFileSync(path.join(CFG.workDir, 'verify.sh'), VERIFY)
  main()
} catch (e) {
  console.error('\n[失败] ' + (e && e.message ? e.message : e))
  process.exitCode = 1
}
