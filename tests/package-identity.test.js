/**
 * 包身份一致性（scoped 改名后）：
 *   package.json name  == cordis.patch.yml name == lib/client.js loader id
 *   PLUGIN_SOURCE_KIND  == `plugin:${package.json name}`
 *   entry id 保持 dsh-memory-evolve（用户已有 profile 配置覆盖按 id 匹配）
 *
 * 漏改任何一处都会让 DSH 加载器报 "loaded without registering" 或让
 * 注入消息的 source kind 漂移，所以在这里钉死。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PLUGIN_SOURCE_KIND } from '../lib/coi/source.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const patch = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
const client = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8')

test('package identity: scoped name is @xian-yu-zhao/dsh-memory-evolve and publishable', () => {
  assert.equal(pkg.name, '@xian-yu-zhao/dsh-memory-evolve')
  assert.equal(pkg.private, undefined, 'public npm 包不能带 private:true')
  assert.equal(pkg.publishConfig?.access, 'public')
})

test('package identity: cordis.patch.yml keeps the entry id and uses the new package name', () => {
  const m = patch.match(/- insert:\s*\n\s*- id:\s*(\S+)\s*\n\s*name:\s*['"]?([^'"\s]+)['"]?/)
  assert.ok(m, 'cordis.patch.yml 里应有一条带 id 与 name 的 insert 行')
  assert.equal(m[1], 'dsh-memory-evolve', 'entry id 必须保持不变（用户配置按 id 覆盖）')
  assert.equal(m[2], pkg.name, 'patch 的 name 必须等于 package.json 的 name')
})

test('package identity: client loader id equals the package name', () => {
  assert.ok(
    client.includes(`window.__ModuleLoader__.load({ id: ${JSON.stringify(pkg.name)}, factory:`),
    'lib/client.js 第一行的 loader id 必须等于 package.json name（否则 loaded without registering）',
  )
})

test('package identity: injection source kind is plugin:<package name>', () => {
  assert.equal(PLUGIN_SOURCE_KIND, `plugin:${pkg.name}`)
})
