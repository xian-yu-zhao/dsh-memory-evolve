/**
 * tests/sync-repo-safety.test.js — 同步链路 H2/H3 安全回归
 *
 * H2：setup 在目标项目记忆目录尚未 init 时，绝不能因 git 的祖先仓库发现而
 * 读写 `<memoryDir>/.git`（全局记忆仓库）等祖先仓库的 remote。覆盖：
 *   - isRepoRoot / readLocalOriginUrlSync 只认目标目录自身；
 *   - setup（显式本地共享库 url）遇到「祖先仓库 + 目标目录残留但无 .git」时
 *     不改祖先 origin，目标目录按正常流程 init 并绑定自己的 origin。
 * H3：git 失败/超时输出、超时命令行、status/API 回显的 URL 统一脱敏：
 *   - runGit 返回的 stderr 与超时说明不含 token / userinfo，但保留诊断信息；
 *   - stdout 逐字节不变（成功路径解析不受影响）；
 *   - redactSensitive 覆盖 URL userinfo、SCP token@host、查询串 token、token 字面量；
 *   - syncStatusSync / handleCommand status 回显的 originUrl 脱敏。
 *
 * 全部使用本地临时 git 仓库，不依赖真实网络。
 */
import { mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  NETWORK_TIMEOUT_MS, ensureMemoryRepo, isRepoRoot, readLocalOriginUrlSync,
  redactSensitive, runGit,
} from '../lib/sync/repo.js'
import { handleCommand, syncStatusSync } from '../lib/sync/index.js'
import { resolveProjectId } from '../lib/sync/identity.js'
import { setLocale } from '../lib/i18n.js'

// 断言沿用中文输出契约（与 sync-index.test.js 一致）。
setLocale('zh')

function gitAvailable() {
  try {
    return spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0
  } catch {
    return false
  }
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-sync-safety-'))
}

function clean(dir) {
  rmSync(dir, { recursive: true, force: true })
}

function git(dir, args) {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} 失败：${r.stderr}`)
  return String(r.stdout ?? '').trim()
}

function mockRuntime(syncEnabled) {
  const state = { syncEnabled }
  return {
    getRuntime: () => ({ ...state }),
    applyRuntimePatch: (patch) => { Object.assign(state, patch) },
  }
}

const skip = !gitAvailable()
const ANCESTOR_ORIGIN = 'https://ancestor.example/organization/shared-memory.git'
// 合法形态的 GitHub PAT（20+ 位）——用于断言它绝不会出现在返回文本里。
const SECRET = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'

/** 永不被关闭的子进程（等价于孙进程占着管道，close 不触发）。 */
class StuckChild extends EventEmitter {
  constructor() {
    super()
    this.pid = undefined
    this.stdout = new Readable({ read() {} })
    this.stderr = new Readable({ read() {} })
    this.signals = []
  }

  kill(signal) {
    this.signals.push(signal)
    return true
  }
}

/** 可以喂 stdout/stderr 并 close 的假子进程。 */
function makeChild() {
  const child = new EventEmitter()
  child.pid = undefined
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.signals = []
  child.kill = (signal) => { child.signals.push(signal); return true }
  return child
}

/* ---------------- H2：仓库根守卫 ---------------- */

test('isRepoRoot / readLocalOriginUrlSync：只认目标目录自身，绝不回退祖先仓库', { skip }, () => {
  const root = tempDir()
  try {
    const ancestor = join(root, 'ancestor')
    mkdirSync(ancestor, { recursive: true })
    git(ancestor, ['init', '-q', '-b', 'main'])
    git(ancestor, ['remote', 'add', 'origin', ANCESTOR_ORIGIN])
    const child = join(ancestor, 'projects', 'p1')
    mkdirSync(child, { recursive: true })

    // 祖先仓库本身：是仓库根，能读到自己的 origin
    assert.equal(isRepoRoot(ancestor), true)
    assert.equal(readLocalOriginUrlSync(ancestor), ANCESTOR_ORIGIN)

    // 子目录自身无 .git：不能把祖先仓库当成自己（旧实现会读到祖先 origin）
    assert.equal(isRepoRoot(child), false)
    assert.equal(readLocalOriginUrlSync(child), null)

    // 不存在的目录
    assert.equal(isRepoRoot(join(root, 'absent')), false)
    assert.equal(readLocalOriginUrlSync(join(root, 'absent')), null)

    // 子目录自己 init 后是独立仓库根；它没有 origin → null，而不是祖先的 origin
    git(child, ['init', '-q', '-b', 'main'])
    assert.equal(isRepoRoot(child), true)
    assert.equal(readLocalOriginUrlSync(child), null)
  } finally {
    clean(root)
  }
})

test('setup：目标记忆目录未 init 且位于祖先仓库内时，不改写祖先 origin', { skip }, async () => {
  const root = tempDir()
  try {
    // 祖先仓库 = 记忆根目录（全局记忆仓库），已有 origin
    const memoryDir = join(root, 'memories')
    mkdirSync(memoryDir, { recursive: true })
    git(memoryDir, ['init', '-q', '-b', 'main'])
    git(memoryDir, ['remote', 'add', 'origin', ANCESTOR_ORIGIN])

    // 显式共享记忆仓库（本地裸库，离线可用，不依赖真实网络）
    const bare = join(root, 'shared-bare.git')
    mkdirSync(bare, { recursive: true })
    git(bare, ['init', '-q', '--bare'])

    const cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })
    git(cwd, ['init', '-q', '-b', 'main'])
    git(cwd, ['remote', 'add', 'origin', 'https://example.com/acme/alpha.git'])

    const identity = resolveProjectId(cwd)
    // 模拟上次失败的 setup 留下的目标目录：存在但没有自己的 .git，位于
    // memoryDir/.git 这个祖先仓库内 → 旧实现会命中祖先仓库的 origin。
    const target = join(memoryDir, 'projects', identity.id)
    mkdirSync(target, { recursive: true })
    assert.equal(isRepoRoot(target), false)
    assert.equal(readLocalOriginUrlSync(target), null)

    const rt = mockRuntime(true)
    const outcome = await handleCommand('setup', [bare], cwd, { config: { memoryDir }, ...rt })
    assert.equal(outcome.kind, 'success', outcome.text)

    // 关键断言：祖先仓库（全局记忆仓库）的 origin 原样未动
    assert.equal(git(memoryDir, ['config', '--local', '--get', 'remote.origin.url']), ANCESTOR_ORIGIN)

    // 目标目录按正常流程初始化，并绑定自己的 origin
    assert.equal(isRepoRoot(target), true)
    assert.equal(git(target, ['config', '--local', '--get', 'remote.origin.url']), bare)
  } finally {
    clean(root)
  }
})

/* ---------------- H3：脱敏 ---------------- */

test('redactSensitive：URL userinfo / SCP token / 查询串 / 字面量脱敏，普通诊断不变', () => {
  const withPass = redactSensitive(`fatal: unable to access 'https://user:${SECRET}@github.com/acme/repo.git/': 403`)
  assert.ok(!withPass.includes(SECRET), 'token 不得保留')
  assert.ok(!withPass.includes('user:'), 'URL userinfo 不得保留')
  assert.match(withPass, /github\.com\/acme\/repo\.git/, 'host/path 保留用于定位')
  assert.match(withPass, /403/, '诊断信息保留')

  // 无 scheme 的 user:pass@host
  const bareUserInfo = redactSensitive(`remote https://x-access-token:${SECRET}@github.com/acme/repo.git`)
  assert.ok(!bareUserInfo.includes(SECRET))
  assert.match(bareUserInfo, /github\.com\/acme\/repo\.git/)

  // SCP 形态 token@host:path（普通 git@ 用户名保留）
  assert.equal(redactSensitive('git@github.com:acme/repo.git'), 'git@github.com:acme/repo.git')
  const scpToken = redactSensitive(`${SECRET}@github.com:acme/repo.git`)
  assert.ok(!scpToken.includes(SECRET))
  assert.match(scpToken, /^(\*\*\*@github\.com:acme\/repo\.git)$/)

  // 查询串 token 参数
  const query = redactSensitive(`https://github.com/acme/repo.git?access_token=${SECRET}`)
  assert.ok(!query.includes(SECRET))
  assert.match(query, /access_token=\*\*\*/)

  // 独立 token 字面量
  assert.equal(redactSensitive(`authorization failed for ${SECRET}`), 'authorization failed for ***')
  assert.equal(redactSensitive('Authorization: Bearer abcdef1234567890'), 'Authorization: Bearer ***')

  // 普通诊断原样保留
  assert.equal(
    redactSensitive("fatal: couldn't find remote ref refs/heads/main"),
    "fatal: couldn't find remote ref refs/heads/main",
  )
  // 幂等
  const once = redactSensitive(`fatal: ${withPass}`)
  assert.equal(redactSensitive(once), once)
})

test('runGit：失败 stderr 里的凭据脱敏，stdout 与诊断信息逐字节保留', async () => {
  const child = makeChild()
  const pending = runGit('/nonexistent', ['ls-remote', `https://user:${SECRET}@github.com/acme/repo.git`], {
    spawnFn: () => {
      setImmediate(() => {
        child.stdout.write('refs ok\n')
        child.stderr.write(`fatal: unable to access 'https://user:${SECRET}@github.com/acme/repo.git/': The requested URL returned error: 403\n`)
        child.emit('close', 128)
      })
      return child
    },
  })
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.code, 128)
  // stdout 用于解析，必须原样（脱敏只作用在 stderr/错误文本）
  assert.equal(result.stdout, 'refs ok\n')
  assert.ok(!result.stderr.includes(SECRET), 'stderr 不得泄漏 token')
  assert.ok(!result.stderr.includes('user:'), 'stderr 不得保留 userinfo')
  assert.match(result.stderr, /github\.com\/acme\/repo\.git/, 'host/path 保留')
  assert.match(result.stderr, /403/, '诊断信息保留')
})

test('runGit：超时消息脱敏 URL 凭据，同时保留命令行诊断', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const child = new StuckChild()
    const call = runGit('/nonexistent', ['ls-remote', `https://x-access-token:${SECRET}@github.com/acme/repo.git`], {
      network: true,
      spawnFn: () => child,
    })
    mock.timers.tick(NETWORK_TIMEOUT_MS)
    const result = await call
    assert.equal(result.ok, false)
    assert.equal(result.code, null)
    assert.match(result.stderr, /\[超时\]/)
    assert.ok(result.stderr.includes('ls-remote'), '超时说明保留命令行，便于定位')
    assert.ok(result.stderr.includes('github.com/acme/repo.git'), '保留 host/path')
    assert.ok(!result.stderr.includes(SECRET), '超时说明不得泄漏 token')
    assert.ok(!result.stderr.includes('x-access-token'), '超时说明不得泄漏 userinfo')
  } finally {
    mock.timers.reset()
  }
})

test('syncStatusSync / status：origin 回显脱敏，token 不进入 API/UI 文本', { skip }, async () => {
  const root = tempDir()
  try {
    const bare = join(root, 'bare.git')
    mkdirSync(bare, { recursive: true })
    git(bare, ['init', '-q', '--bare'])

    const cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })
    git(cwd, ['init', '-q', '-b', 'main'])
    git(cwd, ['remote', 'add', 'origin', 'https://example.com/acme/alpha.git'])
    const identity = resolveProjectId(cwd)
    const memoryDir = join(root, 'memories')
    const dir = join(memoryDir, 'projects', identity.id)
    const boot = await ensureMemoryRepo({
      dir, memoryDir, cwd, projectId: identity.id, displayName: identity.displayName,
      remoteUrl: bare, remoteBranch: 'dsh-shared/memory',
    })
    assert.equal(boot.ok, true)

    // 模拟 legacy 仓库：.git/config 里的 origin 带凭据（旧版/手工配置可能留下）
    git(dir, ['config', '--local', 'remote.origin.url', `https://x-access-token:${SECRET}@example.com/acme/alpha.git`])

    const status = syncStatusSync({ memoryDir }, cwd)
    assert.equal(status.initialized, true)
    assert.equal(status.originUrl, 'https://example.com/acme/alpha.git')
    assert.ok(!JSON.stringify(status).includes(SECRET), 'status 对象不得包含 token')

    const rt = mockRuntime(true)
    const outcome = await handleCommand('status', [], cwd, { config: { memoryDir }, ...rt })
    assert.equal(outcome.kind, 'success')
    assert.ok(!outcome.text.includes(SECRET), 'status 文本不得包含 token')
    assert.ok(outcome.text.includes('https://example.com/acme/alpha.git'))
  } finally {
    clean(root)
  }
})
