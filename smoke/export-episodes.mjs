import assert from 'node:assert/strict'
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createCore } from '../lib/core.js'
import { checkedPath, contains } from '../lib/paths.js'

const [mode, rootArg, dataArg, backupArg] = process.argv.slice(2)
assert.ok(mode === 'backup' || mode === 'export')
const root = checkedPath(rootArg, { kind: 'dir' })
const dataDir = checkedPath(dataArg, { kind: 'dir' })
const settingsFile = checkedPath(path.join(dataDir, 'settings-v2.json'), { kind: 'file' })
const settingsBytes = readFileSync(settingsFile)
assert.equal(path.relative(root, JSON.parse(settingsBytes).root), '')
if (mode === 'backup') {
  const backup = checkedPath(backupArg, { missing: true, kind: 'dir' })
  assert.ok(!contains(root, backup) && !contains(dataDir, backup))
  mkdirSync(backup)
  const from = checkedPath(path.join(dataDir, 'organized'), { kind: 'dir' })
  const into = path.join(backup, 'organized')
  mkdirSync(into)
  const names = readdirSync(from).filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
  for (const name of names) {
    const source = checkedPath(path.join(from, name), { kind: 'file' })
    const target = path.join(into, name)
    cpSync(source, target, { force: false, errorOnExist: true })
    assert.ok(readFileSync(source).equals(readFileSync(target)))
  }
  writeFileSync(path.join(backup, 'settings-v2.json'), settingsBytes, { flag: 'wx' })
  console.log(JSON.stringify({ backup, batches: names.length }))
} else {
  const result = createCore({ root, dataDir }).syncEpisodeMarkdown()
  console.log(JSON.stringify(result))
  if (result.issues > 0) process.exitCode = 2
}
