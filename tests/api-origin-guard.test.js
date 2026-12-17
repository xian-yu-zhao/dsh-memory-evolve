/**
 * tests/api-origin-guard.test.js — H1：写请求同源/媒体类型防护 + memory-sync 方法校验
 *
 * 契约（与 lib/api.js 的 writeRequestGuard 对应）：
 *   - 无 Origin 的外部脚本 / 旧客户端 + JSON body → 仍可写（兼容能力保留）；
 *   - Origin 存在但跨站 / Origin: null / 非法值 → 403，且不产生任何副作用；
 *   - 带 body 但 Content-Type 媒体类型不是 application/json → 415，无副作用；
 *   - 无 body 的 POST（如 approve-all）不需要 content-type，无 Origin 仍成功；
 *   - memory-sync 写端点只接受 POST，GET 不再触发 syncOps（返回 404/405）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ArchiveStore, MemoryStore, SuggestionQueue } from '../lib/store.js'
import { installApi } from '../lib/api.js'
import { TodoStore } from '../lib/todo.js'

// This suite pins the legacy Chinese output contract; i18n.test.js covers English.
import { setLocale } from '../lib/i18n.js'
setLocale('zh')

const WRITE_SYNC_PATHS = [
  'setup',
  'sync',
  'off',
  'project-enabled',
  'track',
  'resolve',
  'global-track',
  'global-sync',
  'global-remote',
]

/** Boot a real HTTP server over installApi's handler. */
async function bootApi(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-origin-guard-'))
  const store = new MemoryStore(dir)
  const archive = new ArchiveStore(dir)
  const queue = new SuggestionQueue(join(dir, 'SUGGESTIONS.jsonl'))
  const todoStore = new TodoStore(dir)
  const state = { reviewEnabled: true, reviewInterval: 10, reviewMode: 'suggest', memoryTabEnabled: true, todoEnabled: true }
  const getRuntime = () => ({ ...state })
  const updateRuntime = (patch) => {
    Object.assign(state, patch)
    return { ...state }
  }
  // 记录 memory-sync 各写端点是否被调用（用来断言 GET 不触发写操作）。
  const calls = {
    setup: [], sync: [], off: [], projectEnabled: [], track: [],
    resolve: [], globalTrack: [], globalSync: [], globalRemote: [],
  }
  const syncOps = {
    setup: async (cwd, url) => { calls.setup.push({ cwd, url }); return { kind: 'success', text: 'setup' } },
    sync: async (cwd, push) => { calls.sync.push({ cwd, push }); return { kind: 'success', text: 'sync' } },
    off: async (cwd) => { calls.off.push({ cwd }); return { kind: 'success', text: 'off' } },
    setProjectEnabled: async (cwd, enabled) => { calls.projectEnabled.push({ cwd, enabled }); return { kind: 'success', text: 'project-enabled' } },
    setTrack: async (cwd, on) => { calls.track.push({ cwd, on }); return { kind: 'success', text: 'track' } },
    resolve: async (cwd, index, choice) => { calls.resolve.push({ cwd, index, choice }); return { kind: 'success', text: 'resolve', remaining: 0 } },
    conflicts: () => [],
    migrate: () => null,
    globalStatus: () => ({ initialized: false, url: '', tracks: {}, uncommitted: 0 }),
    setGlobalTrack: async (track, on) => { calls.globalTrack.push({ track, on }); return { kind: 'success', text: 'global-track' } },
    globalSync: async (push) => { calls.globalSync.push({ push }); return { kind: 'success', text: 'global-sync' } },
    setGlobalRemote: async (url, enabled) => { calls.globalRemote.push({ url, enabled }); return { kind: 'success', text: 'global-remote' } },
  }
  const ctx = {
    webServer: {
      register: ({ handler }) => {
        ctx.handler = handler
        return () => {}
      },
    },
  }
  installApi(ctx, {
    store, archive, queue, todoStore, getRuntime, updateRuntime,
    resolveRevealTarget: () => undefined,
    revealPath: () => {},
    config: overrides.config ?? { memoryDir: dir, skillDir: join(dir, 'skills') },
    resolveCwd: (sessionId) => (sessionId === 'session-1' ? '/work/proj' : undefined),
    syncStatus: () => ({ enabled: false, initialized: false }),
    syncOps,
  })
  const server = createServer((req, res) => ctx.handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  /**
   * @param {string} method
   * @param {string} path
   * @param {{body?: unknown, headers?: Record<string, string>}} [opts]
   *   body !== undefined 时默认补 content-type: application/json（可被 headers 覆盖）。
   */
  const request = async (method, path, opts = {}) => {
    const headers = { ...(opts.headers ?? {}) }
    let body
    if (opts.body !== undefined) {
      body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)
      const hasContentType = Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')
      if (!hasContentType) headers['content-type'] = 'application/json'
    }
    const res = await fetch(base + path, { method, headers, body })
    const data = await res.json().catch(() => ({}))
    return { status: res.status, data }
  }
  return {
    base, queue, archive, store, request, dir, calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

test('无 Origin + JSON body 的外部脚本仍可写记忆（既有契约）', async () => {
  const api = await bootApi()
  try {
    const res = await api.request('POST', '/memory-evolve/api/memory/memory', {
      body: { content: '外部脚本写入的全局记忆' },
    })
    assert.equal(res.status, 200)
    assert.equal(res.data.ok, true)
    const entries = api.store.entriesOf('memory')
    assert.equal(entries.length, 1)
    assert.match(entries[0], /外部脚本写入的全局记忆/)

    // 同源浏览器：Origin 与 Host 一致 + application/json → 放行。
    const browser = await api.request('POST', '/memory-evolve/api/memory/user', {
      body: { content: '同源浏览器写入' },
      headers: { origin: api.base, 'content-type': 'application/json; charset=utf-8' },
    })
    assert.equal(browser.status, 200)
    assert.equal(api.store.entriesOf('user').length, 1)
  } finally {
    await api.close()
    rmSync(api.dir, { recursive: true, force: true })
  }
})

test('跨站 Origin → 403 且无副作用（store / queue 未变）', async () => {
  const api = await bootApi()
  try {
    api.queue.append({ time: 't', target: 'user', content: '候选记忆', reason: 'r', cwd: null })
    const evil = { origin: 'http://evil.example' }

    const approve = await api.request('POST', '/memory-evolve/api/suggestions/approve', {
      body: { indices: [1] },
      headers: evil,
    })
    assert.equal(approve.status, 403)
    assert.equal(approve.data.code, 'FORBIDDEN')
    assert.equal(api.queue.read().length, 1, '队列不应被采纳')
    assert.equal(api.store.entriesOf('user').length, 0, '不应写入主轨')

    const mem = await api.request('POST', '/memory-evolve/api/memory/memory', {
      body: { content: '不应写入' },
      headers: evil,
    })
    assert.equal(mem.status, 403)
    assert.equal(api.store.entriesOf('memory').length, 0)

    const cfg = await api.request('POST', '/memory-evolve/api/config', {
      body: { patch: { reviewInterval: 99 } },
      headers: evil,
    })
    assert.equal(cfg.status, 403)
  } finally {
    await api.close()
    rmSync(api.dir, { recursive: true, force: true })
  }
})

test('Origin: null 与非法 Origin → 403', async () => {
  const api = await bootApi()
  try {
    const nul = await api.request('POST', '/memory-evolve/api/memory/memory', {
      body: { content: 'Origin null 不应写入' },
      headers: { origin: 'null' },
    })
    assert.equal(nul.status, 403)
    assert.equal(nul.data.code, 'FORBIDDEN')
    assert.equal(api.store.entriesOf('memory').length, 0)

    const invalid = await api.request('POST', '/memory-evolve/api/memory/user', {
      body: { content: '非法 Origin 不应写入' },
      headers: { origin: 'not a valid origin' },
    })
    assert.equal(invalid.status, 403)
    assert.equal(api.store.entriesOf('user').length, 0)
  } finally {
    await api.close()
    rmSync(api.dir, { recursive: true, force: true })
  }
})

test('带 body 但非 application/json → 415 且无副作用', async () => {
  const api = await bootApi()
  try {
    const res = await api.request('POST', '/memory-evolve/api/memory/memory', {
      body: '{"content":"text/plain 不应写入"}',
      headers: { 'content-type': 'text/plain' },
    })
    assert.equal(res.status, 415)
    assert.equal(res.data.code, 'UNSUPPORTED_MEDIA_TYPE')
    assert.equal(api.store.entriesOf('memory').length, 0)

    const form = await api.request('POST', '/memory-evolve/api/memory/user', {
      body: 'content=form',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    })
    assert.equal(form.status, 415)
    assert.equal(api.store.entriesOf('user').length, 0)
  } finally {
    await api.close()
    rmSync(api.dir, { recursive: true, force: true })
  }
})

test('无 body 的 POST（approve-all）无 Origin 仍成功', async () => {
  const api = await bootApi()
  try {
    api.queue.append({ time: 't', target: 'user', content: '无请求体采纳', reason: 'r', cwd: null })
    const res = await api.request('POST', '/memory-evolve/api/suggestions/approve-all')
    assert.equal(res.status, 200)
    assert.equal(api.queue.read().length, 0)
    assert.equal(api.store.entriesOf('user').length, 1)
  } finally {
    await api.close()
    rmSync(api.dir, { recursive: true, force: true })
  }
})

test('memory-sync 写端点只接受 POST：GET 不再触发 syncOps', async () => {
  const api = await bootApi()
  try {
    for (const name of WRITE_SYNC_PATHS) {
      const res = await api.request('GET', `/memory-evolve/memory-sync/${name}?sessionId=session-1`)
      assert.ok(res.status === 404 || res.status === 405, `GET /memory-sync/${name} 应为 404/405，实际 ${res.status}`)
    }
    for (const [name, seen] of Object.entries(api.calls)) {
      assert.equal(seen.length, 0, `GET 不应触发 syncOps.${name}`)
    }
    // POST（无 Origin + JSON，外部客户端/UI 契约）仍正常。
    const setup = await api.request('POST', '/memory-evolve/memory-sync/setup', {
      body: { sessionId: 'session-1' },
    })
    assert.equal(setup.status, 200)
    assert.equal(setup.data.ok, true)
    assert.equal(api.calls.setup.length, 1)
    assert.equal(api.calls.setup[0].cwd, '/work/proj')
  } finally {
    await api.close()
    rmSync(api.dir, { recursive: true, force: true })
  }
})

test('memory-sync 跨站 Origin 写请求 → 403 且不调用 syncOps', async () => {
  const api = await bootApi()
  try {
    const res = await api.request('POST', '/memory-evolve/memory-sync/sync', {
      body: { sessionId: 'session-1' },
      headers: { origin: 'http://evil.example' },
    })
    assert.equal(res.status, 403)
    assert.equal(api.calls.sync.length, 0)

    const form = await api.request('POST', '/memory-evolve/memory-sync/sync', {
      body: 'sessionId=session-1',
      headers: { 'content-type': 'text/plain' },
    })
    assert.equal(form.status, 415)
    assert.equal(api.calls.sync.length, 0)
  } finally {
    await api.close()
    rmSync(api.dir, { recursive: true, force: true })
  }
})
