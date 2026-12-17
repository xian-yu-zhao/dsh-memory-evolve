import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installAdvisor } from '../lib/advisor/index.js'

// This suite pins the legacy Chinese output contract; i18n.test.js covers English.
import { setLocale } from '../lib/i18n.js'
setLocale('zh')

const CONFIG = {
  advisorEnabled: true,
  advisorProvider: null,
  advisorModel: null,
  advisorSystemPrompt: '',
  advisorPanelEnabled: true,
  advisorImmuneTurns: 0,
  advisorSteerSeverities: ['nit'],
  advisorMaxMessages: 60,
  advisorMaxQueued: 32,
  advisorCallTimeoutMs: 5000,
}

/** 最小 Cordis ctx：记录 commands/webServer 注册，以及 effect 捕获的 cleanup。 */
function makeCtx() {
  const state = {
    commands: [],
    routes: [],
    effects: [],
    commandDisposeCount: 0,
    routeDisposeCount: 0,
  }
  const ctx = {
    get: () => undefined,
    logger: () => ({ debug() {}, warn() {}, info() {} }),
    on: () => () => {},
    inject: (deps, cb) => cb({
      commands: {
        register: (def) => {
          state.commands.push(def)
          return () => { state.commandDisposeCount += 1 }
        },
      },
      webServer: {
        register: (route) => {
          state.routes.push(route)
          return () => { state.routeDisposeCount += 1 }
        },
      },
      effect: (fn, label) => {
        const cleanup = fn()
        state.effects.push({ label, cleanup })
        return () => { if (typeof cleanup === 'function') cleanup() }
      },
    }),
  }
  return { ctx, state }
}

function install(ctx, dataDir) {
  return installAdvisor(ctx, { ...CONFIG }, {
    dataDir,
    logger: { debug() {}, warn() {}, info() {} },
  })
}

test('H5：dispose 释放 globalThis claim，同进程可再次 install；重复 dispose 幂等', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-advisor-lifecycle-'))
  const first = install(makeCtx().ctx, dir)
  t.after(() => {
    try { first.dispose() } catch { /* 忽略 */ }
    rmSync(dir, { recursive: true, force: true })
  })
  assert.ok(first.ctrl, '首次 install 是 reviewer')
  assert.doesNotThrow(() => first.dispose())
  assert.doesNotThrow(() => first.dispose()) // B14：幂等
  // 同进程重装（模拟插件 fiber 卸载后热重载）：claim 已释放，新实例能接管
  const second = install(makeCtx().ctx, dir)
  t.after(() => { try { second.dispose() } catch { /* 忽略 */ } })
  assert.ok(second.ctrl, 'dispose 后新实例可重新领取 claim')
  second.dispose()
})

test('H5：commands/API 的 effect 返回注销器；dispose 与 Cordis cleanup 不重复执行', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-advisor-lifecycle-'))
  const { ctx, state } = makeCtx()
  const installed = install(ctx, dir)
  t.after(() => {
    try { installed.dispose() } catch { /* 忽略 */ }
    rmSync(dir, { recursive: true, force: true })
  })
  assert.equal(state.commands.length, 1)
  assert.equal(state.routes.length, 1)
  assert.equal(state.effects.length, 2) // commands + webServer 两个 effect
  for (const { cleanup } of state.effects) assert.equal(typeof cleanup, 'function', 'effect 回调必须返回注销函数')
  installed.dispose()
  assert.equal(state.commandDisposeCount, 1)
  assert.equal(state.routeDisposeCount, 1)
  // 模拟 Cordis fiber 卸载时再次执行同一 cleanup：必须幂等
  for (const { cleanup } of state.effects) cleanup()
  assert.equal(state.commandDisposeCount, 1)
  assert.equal(state.routeDisposeCount, 1)
})
