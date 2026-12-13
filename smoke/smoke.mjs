import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { createCore } from '../lib/core.js'
import { createCapture, redactSecrets, textContent } from '../lib/capture.js'
import { createRoutes } from '../lib/http.js'
import { createOrganizer, shanghaiSlot, weekBounds, monthBounds } from '../lib/organize.js'
import { nudgeFor } from '../lib/nudge.js'
import { mergeHybrid } from '../lib/hybrid.js'
import { createVectors } from '../lib/vectors.js'
import { createRemoteEmbedder } from '../lib/embed-remote.js'
import { createConsolidation } from '../lib/consolidation/index.js'
import { createReader } from '../lib/consolidation/readonly.js'
import { diagnoseEpisodes, RULES_VERSION } from '../lib/consolidation/episode-scan.js'
import { hashTree } from '../lib/tree-hash.js'
import { inspectLegacyHandoff } from './legacy-handoff.mjs'

const fixture = fileURLToPath(new URL('../test-fixture/记忆库/', import.meta.url))
const fixed = Date.parse('2026-11-30T15:00:00Z')
const seed = { captureEnabled: true, organizeEnabled: true, dailySummary: false, memoryProvider: 'mock', memoryModel: 'synthetic' }
function copyFixture(t) {
  const temporary = realpathSync(os.tmpdir())
  const base = mkdtempSync(path.join(temporary, 'memex-test-'))
  const root = path.join(base, 'memory')
  const dataDir = path.join(base, 'data')
  t.after(() => {
    assert.equal(path.dirname(realpathSync(base)), temporary)
    assert.ok(path.basename(base).startsWith('memex-test-') && lstatSync(base).isDirectory())
    rmSync(base, { recursive: true })
  })
  cpSync(fixture, root, { recursive: true, errorOnExist: true })
  return { root, dataDir, base }
}
const content = (text) => [{ type: 'text', text }, { type: 'image', url: 'private-image' }]
const session = { id: 'synthetic-session' }
function start(core, turn, seq, time = fixed + 1) {
  return core.handleSessionEvent(session, { type: 'turn/start', seq, time, data: { turn } })
}
function user(core, text, seq, kind = 'user') {
  return core.handleSessionEvent(session, { type: 'user/message', seq, data: { source: { kind }, content: content(text) } })
}
function assistant(core, text, seq, turn) {
  return core.handleSessionEvent(session, { type: 'assistant/message', seq, data: { turn, message: { source: { kind: 'model' }, content: content(text) } } })
}
function end(core, turn, seq, time = fixed + 10) {
  return core.handleSessionEvent(session, { type: 'turn/end', seq, time, data: { turn, reason: 'completed' } })
}
function turn(core, input, n, seq, time = fixed + 10) {
  start(core, n, seq, time - 3)
  user(core, input, seq + 1)
  assistant(core, '收到了。', seq + 2, n)
  return end(core, n, seq + 3, time)
}
const note = (quote, title = quote) => ({ speaker: 'user', quote, title, content: quote })

function fakeStream(callback, finish = 'stop') {
  return async function* (request) {
    const text = request.messages[0].content[0].text
    assert.equal(text.split('\n', 1)[0], '[MEMEX_ORGANIZE_V1]')
    const input = JSON.parse(text.split('\n').at(-1))
    const output = JSON.stringify(callback(input, request))
    yield { type: 'text-delta', text: output }
    yield { type: 'block-end', block: { type: 'text', text: output } }
    yield { type: 'finish', reason: { kind: finish } }
  }
}

async function request(routes, method, endpoint, body, type = 'application/json') {
  const url = new URL(`http://127.0.0.1/api/memex/${endpoint}`)
  const route = routes.find((item) => item.path === url.pathname && item.methods.includes(method))
  assert.ok(route, `expected a registered route for ${method} ${url.pathname}`)
  return route.fetch(new Request(url, { method, ...(method === 'POST' ? { headers: { 'content-type': type }, body: JSON.stringify(body) } : {}) }))
}

test('explicit directories and persisted consent delimit each instance', (t) => {
  const paths = copyFixture(t)
  assert.throws(() => createCore(), /绝对路径/)
  assert.throws(() => createCore({ root: paths.root, dataDir: path.join(paths.root, 'data') }), /分开/)
  assert.throws(() => createCore({ ...paths, seed: { organizeEnabled: true } }), /provider 和 model/)
  const core = createCore({ ...paths, now: () => fixed })
  assert.equal(core.settings.captureEnabled, false)
  assert.equal(core.status().journalRecords, 1)
  assert.equal(turn(core, '未启用时的发言', 0, 0), null)
  core.storeSettings(seed)
  const captured = turn(core, '吃了蓝莓松饼。', 1, 4)
  assert.ok(captured)
  const reopened = createCore({ ...paths, seed: { captureEnabled: false }, now: () => fixed })
  assert.equal(reopened.settings.captureEnabled, true)
  assert.deepEqual(reopened.pendingJournal(fixed + 20).records.map((record) => record.id), [captured.id])
  const anotherRoot = path.join(paths.base, 'other-memory')
  mkdirSync(anotherRoot)
  assert.throws(() => createCore({ ...paths, root: anotherRoot }), /绑定到了其他记忆库/)
  core.storeSettings({ organizeEnabled: false })
  assert.deepEqual(core.pendingJournal(fixed + 20).records, [])
  core.storeSettings({ organizeEnabled: true })
  assert.deepEqual(core.pendingJournal(fixed + 20).records.map((record) => record.id), [captured.id])
  core.storeSettings({ memoryModel: 'different' })
  assert.deepEqual(core.pendingJournal(fixed + 20).records, [])
})

test('captures one text journal record per real turn and retries a failed write without merging', () => {
  const stored = []
  let fail = true
  const capture = createCapture({ now: () => fixed, currentPolicy: () => ({ captureEnabled: true, captureId: 'mock', organizeEpoch: 'mock' }),
    persist(record) { if (fail) throw new Error('injected disk failure'); stored.push(record) } })
  assert.equal(textContent({ content: content('可见') }), '可见')
  assert.match(redactSecrets('api_key=sk-12345678901234567890'), /REDACTED/)
  start(capture, 0, 0)
  user(capture, '今天烤了蓝莓松饼。', 2)
  assistant(capture, '第一步。', 3, 0)
  assistant(capture, '第二步。', 4, 0)
  assistant(capture, '第二步。', 4, 0)
  assert.equal(end(capture, 0, 5), null)
  assert.equal(capture.status().pendingWrites, 1)
  start(capture, 1, 6)
  user(capture, '还换了书桌灯泡。', 7, 'user-rpc')
  assistant(capture, '第二轮。', 8, 1)
  fail = false
  end(capture, 1, 9)
  capture.flushSession(session.id)
  assert.deepEqual(stored.map((record) => record.turn), [0, 1])
  assert.equal(stored[0].startSeq, 0)
  assert.equal(stored[0].assistant, '第一步。\n第二步。')
  assert.equal(stored[1].user, '还换了书桌灯泡。')
  assert.ok(!JSON.stringify(stored).includes('private-image'))
  assert.equal(capture.status().pendingWrites, 0)
  start(capture, 2, 10)
  user(capture, '仅系统发言', 11, 'system')
  assistant(capture, '跳过系统轮。', 12, 2)
  end(capture, 2, 13)
  assert.equal(stored.length, 2)
})

test('organizes only consented records, preserves all items and commits the batch once', async (t) => {
  const paths = copyFixture(t)
  const now = () => fixed + 20
  const core = createCore({ ...paths, now: () => fixed, seed })
  const rec = turn(core, '吃了蓝莓松饼。书桌灯泡换好了。api_key=sk-12345678901234567890', 0, 0)
  assert.ok(rec)
  assert.ok(!rec.user.includes('12345678901234567890'))
  assert.throws(() => core.commitOrganized(rec, [note('不是原话')]), /引用无法/)
  assert.equal(core.status().episodeCount, 0)
  const replies = [note('吃了蓝莓松饼。'), note('书桌灯泡换好了。')]
  for (let index = 0; index < 55; index++) replies.push(note('书桌灯泡换好了。', `项目 ${index}`))
  let calls = 0
  const organizer = createOrganizer({ core, now, stream: fakeStream((input, route) => {
    calls++
    assert.equal(route.provider, 'mock')
    assert.equal(route.model, 'synthetic')
    assert.equal(input.user, rec.user)
    return replies
  }) })
  assert.deepEqual(await organizer.run(), { ok: true, processed: 1, episodes: 57 })
  assert.equal(calls, 1)
  assert.equal(core.status().episodeCount, 57)
  assert.ok(core.search('咖喱饭').some((hit) => hit.type === 'node'))
  assert.deepEqual(core.search('蓝莓松饼', { includeEpisodes: false }), [])
  assert.ok(core.search('蓝莓松饼').some((item) => item.type === 'episode'))
  const [hit] = core.search('蓝莓松饼', { includeEpisodes: true })
  assert.equal(core.readEpisode(hit.id).sourceId, rec.id)
  assert.equal(core.readEpisode(hit.id).quote, '吃了蓝莓松饼。')
  assert.deepEqual(core.commitOrganized(rec, replies.toReversed()), [])
  mkdirSync(path.join(paths.root, '02-事'))
  writeFileSync(path.join(paths.root, '02-事', '记忆库.md'), '# 记忆库\n')
  const restarted = createCore({ ...paths, now, seed })
  assert.deepEqual(restarted.pendingJournal(now()).records, [])
  assert.equal(restarted.status().episodeCount, 57)
  const legacyProjection = path.join(paths.root, '02-事', '自动记事', `${restarted.readEpisode(hit.id).date} ${rec.id}.markdown`)
  assert.equal(existsSync(legacyProjection), false)
  assert.deepEqual(restarted.syncEpisodeMarkdown(), { published: 57, skipped: 0, issues: 0 })
  const nodeDir = path.join(paths.root, '02-事')
  const autoNodes = () => readdirSync(nodeDir).filter((name) => name.endsWith('.md') && name !== '_目录.md' && name !== '记忆库.md')
  assert.equal(autoNodes().length, 57)
  const snack = readFileSync(path.join(nodeDir, autoNodes().find((name) => name.includes('蓝莓松饼'))), 'utf8')
  assert.ok(snack.includes(rec.id) && snack.includes('吃了蓝莓松饼。'))
  assert.ok(snack.includes('origin: memex-auto'))
  assert.equal(existsSync(legacyProjection), false)
  assert.deepEqual(restarted.syncEpisodeMarkdown(), { published: 0, skipped: 0, issues: 0 })
  const lamp = path.join(nodeDir, autoNodes().find((name) => name.includes('书桌灯泡')))
  const edited = readFileSync(lamp, 'utf8').replace('origin: memex-auto\n', '')
  writeFileSync(lamp, edited)
  assert.deepEqual(restarted.syncEpisodeMarkdown({ all: true }), { published: 0, skipped: 57, issues: 0 })
  assert.equal(readFileSync(lamp, 'utf8'), edited)
})

test('routes only explicitly supported categories and leaves legacy and user-edited files alone', (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed, seed })
  const rec = turn(core, '阿榆负责灯具维护。更换灯泡前要关电，换后已通电验证。顺路吃了饭。', 0, 0)
  mkdirSync(path.join(paths.root, '02-事'))
  writeFileSync(path.join(paths.root, '02-事', '记忆库.md'), '# 记忆库\n')
  const result = core.commitOrganized(rec, [
    { ...note('阿榆负责灯具维护。'), branch: 'person', nodeTitle: '阿榆' },
    { ...note('更换灯泡前要关电，换后已通电验证。'), branch: 'skill', nodeTitle: '更换灯泡' },
    { ...note('顺路吃了饭。'), branch: '../../elsewhere' },
  ])
  assert.deepEqual(result.map(({ branch }) => branch), ['person', 'skill', undefined])
  core.syncEpisodeMarkdown()
  const file = (branch, name) => path.join(paths.root, branch, name)
  assert.match(readFileSync(file('01-人', '阿榆.md'), 'utf8'), /阿榆负责灯具维护/)
  assert.match(readFileSync(file('01-人', '_目录.md'), 'utf8'), /阿榆\.md/)
  assert.doesNotMatch(readFileSync(file('01-人', '阿榆.md'), 'utf8'), /通电验证|顺路吃了饭/)
  assert.match(readFileSync(file('07-技能', '更换灯泡.md'), 'utf8'), /通电验证/)
  const eventNode = readdirSync(path.join(paths.root, '02-事')).find((name) => name.endsWith('.md') && name.includes(result[0].date))
  assert.ok(eventNode, 'missing formal event node for the unclassified note')
  assert.match(readFileSync(path.join(paths.root, '02-事', eventNode), 'utf8'), /顺路吃了饭/)
  assert.equal(existsSync(file('03-物', '_目录.md')), false)
  assert.equal(core.syncEpisodeMarkdown().issues, 0)
  writeFileSync(file('07-技能', '更换灯泡.md'), '手写文件不能覆盖')
  assert.equal(core.syncEpisodeMarkdown().issues, 0)
  assert.equal(readFileSync(file('07-技能', '更换灯泡.md'), 'utf8'), '手写文件不能覆盖')
  const original = '---\ntitle: 阿榆\nkind: fact\nstatus: active\n---\n\n# 原人物档案\n'
  writeFileSync(file('01-人', '阿榆.md'), original)
  writeFileSync(path.join(paths.root, '_tombstones.json'), JSON.stringify({ 更换灯泡: '先前删除' }))
  assert.equal(core.syncEpisodeMarkdown({ all: true }).issues, 0)
  const updated = readFileSync(file('01-人', '阿榆.md'), 'utf8')
  assert.ok(updated.startsWith(original))
  assert.match(updated, /补记[\s\S]*阿榆负责灯具维护/)
  core.syncEpisodeMarkdown()
  assert.equal(readFileSync(file('01-人', '阿榆.md'), 'utf8'), updated)
})

test('search falls back to partial matches and counts repeated organizer failures', (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed, seed })
  const rec = turn(core, '书桌灯泡换好了，灯罩有点歪。', 0, 0)
  core.commitOrganized(rec, [note('书桌灯泡换好了，灯罩有点歪。')])
  const full = core.searchDetailed('灯泡灯罩有点歪不歪')
  assert.equal(full.relaxed, false)
  assert.ok(full.hits.some((item) => item.type === 'episode'))
  const relaxed = core.searchDetailed('我记得那次灯罩歪不歪的事情')
  assert.ok(relaxed.hits.some((item) => item.type === 'episode'))
  const ranked = core.search('咖喱饭')
  assert.equal(ranked[0].path, '01-人/咖喱饭.md')
  assert.ok(ranked.length <= 8)
  assert.ok(ranked.every((hit) => hit.score > 0))
  assert.equal(core.searchDetailed('zzzz不存在zzzz').hits.length, 0)
  assert.equal(core.status().organizeFailures, 0)
  core.markOrganizeFailure('模型超时')
  core.markOrganizeFailure('模型超时')
  assert.equal(core.status().organizeFailures, 2)
  assert.equal(core.status().lastOrganizeFailure, '模型超时')
  assert.equal(core.status().lastOrganizeFailure, '模型超时')
  core.markOrganizeRun({ slot: null, processed: 1, episodes: 1 })
  assert.equal(core.status().organizeFailures, 0)
  assert.equal(core.status().lastOrganizeFailure, null)
})

test('scheduled slots use Beijing time and failed output leaves sources pending', async (t) => {
  const paths = copyFixture(t)
  let time = Date.parse('2026-11-30T15:59:58Z')
  const now = () => time
  const core = createCore({ ...paths, now, seed })
  time += 1
  const rec = turn(core, '换好了灯泡。', 0, 0, time)
  assert.equal(shanghaiSlot(time), Date.parse('2026-11-30T08:00:00Z'))
  let stream = fakeStream(() => [note('换好了灯泡。')], 'length')
  const organizer = createOrganizer({ core, now, stream: (args) => stream(args) })
  assert.equal(await organizer.tick(), null)
  time += 2000
  assert.equal(shanghaiSlot(time), Date.parse('2026-11-30T16:00:00Z'))
  assert.equal((await organizer.tick()).ok, false)
  assert.equal(core.lastScheduledSlot, null)
  assert.equal(core.status().episodeCount, 0)
  assert.deepEqual(core.pendingJournal(time).records.map((record) => record.id), [rec.id])
  stream = fakeStream(() => [note('换好了灯泡。')])
  assert.deepEqual(await organizer.run(), { ok: true, processed: 1, episodes: 1 })
  assert.equal(await organizer.tick(), null)
  time += 8 * 3600000
  assert.deepEqual(await organizer.tick(), { ok: true, processed: 0, episodes: 0 })
  assert.equal(core.lastScheduledSlot, shanghaiSlot(time))
  assert.equal(await organizer.tick(), null)
})

test('damaged history stays in place and does not receive an implicit checkpoint', async (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed, seed })
  const rec = turn(core, '写完了记录。', 0, 0)
  const file = path.join(core.journalDir, '2026-11-30.jsonl')
  const previous = readFileSync(file, 'utf8')
  const damaged = `${previous}{ bad json\n`
  writeFileSync(file, damaged)
  assert.equal(core.status().corruptJournalRows, 1)
  const organizer = createOrganizer({ core, now: () => fixed + 20, stream: fakeStream(() => [note(rec.user)]) })
  const result = await organizer.run()
  assert.equal(result.ok, false)
  assert.equal(result.episodes, 1)
  assert.equal(core.status().lastOrganizeAt, null)
  assert.equal(readFileSync(file, 'utf8'), damaged)
  assert.deepEqual(core.pendingJournal(fixed + 20).records, [])
})

test('decay preview binds file bytes, keeps pinned nodes and backs up before archiving', (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed })
  const file = path.join(paths.root, '01-人', '咖喱饭.md')
  const pinned = path.join(paths.root, '01-人', '置顶样本.md')
  const keep = readFileSync(pinned, 'utf8')
  const before = readFileSync(file, 'utf8').replace('0.6', '0.298').replaceAll('2026-11-29', '2026-09-01').replaceAll('\n', '\r\n')
  writeFileSync(file, before)
  const plan = core.decayPlan()
  assert.equal(plan.count, 1)
  assert.equal(plan.archived, 1)
  assert.equal(readFileSync(file, 'utf8'), before)
  assert.throws(() => core.applyDecay('a'.repeat(64)), /预览已变化/)
  const changed = before + '追加正文\r\n'
  writeFileSync(file, changed)
  assert.throws(() => core.applyDecay(plan.planId), /预览已变化/)
  const fresh = core.decayPlan()
  const result = core.applyDecay(fresh.planId)
  assert.equal(result.count, 1)
  const manifest = JSON.parse(readFileSync(path.join(result.backupDir, 'manifest.json'), 'utf8'))
  assert.equal(manifest.files[0].path, '01-人/咖喱饭.md')
  assert.equal(readFileSync(path.join(result.backupDir, manifest.files[0].backup), 'utf8'), changed)
  assert.ok(readFileSync(file, 'utf8').endsWith(changed.slice(changed.indexOf('\r\n---\r\n'))))
  assert.match(readFileSync(file, 'utf8'), /status: archived/)
  assert.equal(readFileSync(pinned, 'utf8'), keep)
  assert.equal(core.decayPlan().count, 0)
  assert.deepEqual(core.search('咖喱饭'), [])
})

test('node reader rejects traversal and directory links', (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed })
  const outside = path.join(paths.base, 'outside')
  mkdirSync(outside)
  writeFileSync(path.join(outside, '不该读.md'), '跳过这个文件。')
  symlinkSync(outside, path.join(paths.root, '01-人', '联接'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => core.readNode('01-人/联接/不该读.md'))
  assert.throws(() => core.readNode('01-人/../../不该读.md'))
  assert.deepEqual(core.search('不该读'), [])
  assert.equal(core.status().nodeCount, 2)
})

test('settings and decay API exercise the actual Connection routes', async (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed })
  const organizer = createOrganizer({ core, now: () => fixed, stream: fakeStream(() => []) })
  const listed = []
  const llm = {
    listProviders: () => [{ id: 'mock', name: 'Mock', extra: 'internal' }, { id: 'other', name: 'Other' }],
    listModels: async (provider) => {
      listed.push(provider)
      if (provider === 'other') throw new Error('internal adapter detail')
      return [
        { id: 'synthetic', name: 'Synthetic', inputModalities: ['text'], extra: 'internal' },
        { id: 'images', name: 'Images', inputModalities: ['image'] },
      ]
    },
  }
  const routes = createRoutes({ core, organizer, llm })
  const get = (endpoint) => request(routes, 'GET', endpoint)
  assert.deepEqual((await (await get('providers')).json()).providers, [{ id: 'mock', name: 'Mock' }, { id: 'other', name: 'Other' }])
  assert.deepEqual((await (await get('models?provider=mock')).json()).models, [{ id: 'synthetic', name: 'Synthetic' }])
  assert.equal((await get('models?provider=missing')).status, 404)
  const failedCatalog = await get('models?provider=other')
  assert.equal(failedCatalog.status, 500)
  assert.doesNotMatch(await failedCatalog.text(), /internal adapter detail/)
  assert.deepEqual(listed, ['mock', 'other'])
  const post = (endpoint, body, type) => request(routes, 'POST', endpoint, body, type)
  assert.equal((await post('settings', { settings: { organizeEnabled: true } })).status, 400)
  assert.equal((await post('settings', { settings: seed }, 'text/plain')).status, 415)
  assert.equal((await post('settings', { settings: seed })).status, 200)
  const status = await (await get('status')).json()
  assert.equal(status.settings.organizeEnabled, true)
  assert.equal(status.journalRecords, 1)
  const { hits } = await (await get(`search?q=${encodeURIComponent('咖喱饭')}`)).json()
  const { text } = await (await get(`read?path=${encodeURIComponent(hits[0].path)}`)).json()
  assert.match(text, /今天吃咖喱饭/)
  const plan = await (await get('decay-plan')).json()
  assert.ok(plan.count >= 1)
  assert.equal((await post('decay-apply', { planId: plan.planId })).status, 400)
  assert.equal((await post('decay-apply', { confirm: true, planId: 'a'.repeat(64) })).status, 409)
  const applied = await post('decay-apply', { confirm: true, planId: plan.planId })
  assert.equal(applied.status, 200)
  assert.ok((await applied.json()).count >= 1)
})

test('legacy handoff counts every pending turn and fails on ambiguous or damaged data', (t) => {
  const { root } = copyFixture(t)
  const directory = path.join(root, 'journal')
  const journal = path.join(directory, '2026-11-29.jsonl')
  const checkpoint = path.join(directory, '.pick_state.json')
  const source = (id, ts, v = 1) => ({ v, id, ts, session: 'synthetic-handoff', turn: 1,
    user: '仅供交接测试的流水正文。', assistant: '收到。' })
  const rows = [source('closed', fixed), source('pending-first', fixed + 1),
    source('pending-second', fixed + 1), source('final', fixed + 2), source('unified', fixed + 3, 2)]
  const writeRows = (values, extra = '') => writeFileSync(journal, values.map((row) => JSON.stringify(row)).join('\n') + '\n' + extra)
  const saveWatermark = (lastTs) => writeFileSync(checkpoint, JSON.stringify({ lastTs }))
  const script = fileURLToPath(new URL('./legacy-handoff.mjs', import.meta.url))
  const gate = (exitCode) => {
    const outcome = spawnSync(process.execPath, [script, root, '--require-drained'], { encoding: 'utf8', timeout: 10000 })
    assert.equal(outcome.error, undefined)
    assert.equal(outcome.status, exitCode, outcome.stderr)
    assert.doesNotMatch(outcome.stdout + outcome.stderr, /仅供交接测试的流水正文|pending-first/)
    return JSON.parse(outcome.stdout)
  }

  writeRows(rows)
  saveWatermark(fixed)
  const before = [readFileSync(journal), readFileSync(checkpoint)]
  const pending = gate(2)
  assert.equal(pending.legacy.pending, 3)
  assert.equal(pending.legacy.atWatermark, 1)
  assert.equal(pending.legacy.earliestPendingAt, new Date(fixed + 1).toISOString())
  assert.equal(pending.unified.afterLegacyWatermark, 1)
  assert.equal(pending.legacyQueueDrained, false)
  assert.deepEqual([readFileSync(journal), readFileSync(checkpoint)], before)

  keepOnlySameTimeBoundary()
  const tied = gate(2)
  assert.equal(tied.legacy.pending, 0)
  assert.equal(tied.legacy.atWatermark, 2)
  assert.equal(tied.watermarkNeedsReview, true)

  writeRows(rows)
  saveWatermark(fixed + 2)
  const drained = gate(0)
  assert.equal(drained.legacyQueueDrained, true)
  assert.equal(drained.unified.total, 1)
  assert.notEqual(drained.snapshotSha256, pending.snapshotSha256)
  assert.equal(inspectLegacyHandoff(root).snapshotSha256, drained.snapshotSha256)

  writeRows([...rows, rows[0], { ...rows[0], user: '同 ID 但不同内容。' }], '{broken}\n')
  const damaged = gate(2)
  assert.equal(damaged.identicalDuplicates, 1)
  assert.deepEqual(damaged.firstIssues.map(({ issue }) => issue), ['conflicting-id', 'invalid-journal-row'])
  assert.equal(damaged.legacyQueueDrained, false)

  function keepOnlySameTimeBoundary() {
    writeRows(rows.filter((row) => row.id !== 'final'))
    saveWatermark(fixed + 1)
  }
})

test('batches several turns into one model call, merges near-duplicate notes and logs misses', async (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed, seed })
  const first = turn(core, '书桌灯泡换好了，灯罩有点歪。', 0, 0, fixed + 10)
  const second = turn(core, '书桌灯泡换好了，灯罩还是歪。', 1, 10, fixed + 20)
  assert.ok(first && second && first.id !== second.id)
  let calls = 0
  const stream = async function* (request) {
    calls++
    const text = request.messages[0].content[0].text
    assert.ok(text.includes('[流水 1]') && text.includes('[流水 2]'))
    const output = JSON.stringify([
      { source: 1, items: [{ speaker: 'user', title: '换书桌灯泡', content: '书桌灯泡换好了，灯罩有点歪。', quote: '书桌灯泡换好了，灯罩有点歪。' }] },
      { source: 2, items: [{ speaker: 'user', title: '灯罩还是歪', content: '书桌灯泡换好了，灯罩还是歪。', quote: '书桌灯泡换好了，灯罩还是歪。' }] },
    ])
    yield { type: 'text-delta', text: output }
    yield { type: 'block-end', block: { type: 'text', text: output } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const organizer = createOrganizer({ core, now: () => fixed + 20, stream })
  assert.deepEqual(await organizer.run(), { ok: true, processed: 2, episodes: 1 })
  assert.equal(calls, 1)
  assert.equal(core.status().episodeCount, 1)
  const merged = JSON.parse(readFileSync(path.join(paths.dataDir, 'organized', `${first.id}.json`), 'utf8'))
  assert.equal(merged.items[0].merged.length, 1)
  assert.equal(merged.items[0].merged[0].quote, '书桌灯泡换好了，灯罩还是歪。')
  const before = core.status().missCount
  assert.equal(core.searchDetailed('蝴蝶结发卡zzz').hits.length, 0)
  assert.equal(core.status().missCount, before + 1)
})

test('publishes formal nodes with occurrence date, summary and keywords', (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed, seed })
  const rec = turn(core, '换好了书桌灯泡，灯罩有点歪。', 0, 0)
  mkdirSync(path.join(paths.root, '02-事'))
  writeFileSync(path.join(paths.root, '02-事', '记忆库.md'), '# 记忆库\n')
  core.commitOrganized(rec, [{ ...note('换好了书桌灯泡，灯罩有点歪。'), branch: 'object', nodeTitle: '书桌灯泡' }])
  core.syncEpisodeMarkdown()
  const text = readFileSync(path.join(paths.root, '03-物', '书桌灯泡.md'), 'utf8')
  assert.match(text, /occurred_at: 2026-11-30/)
  assert.match(text, /updated_at: /)
  assert.match(text, /confidence: unconfirmed/)
  assert.match(text, /summary: /)
  assert.match(text, /keywords: \[/)
})

test('links a revised 04-我 node to the judgement it supersedes', (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed, seed })
  mkdirSync(path.join(paths.root, '04-我'), { recursive: true })
  mkdirSync(path.join(paths.root, '02-事'), { recursive: true })
  writeFileSync(path.join(paths.root, '02-事', '记忆库.md'), '# 记忆库\n')
  writeFileSync(path.join(paths.root, '04-我', '怕打雷声.md'), '---\ntitle: 怕打雷声\nkind: reflection\nstatus: active\n---\n\n# 怕打雷声\n')
  const rec = turn(core, '助手现在觉得怕打雷声这件事没那么怕了。', 0, 0)
  core.commitOrganized(rec, [{ ...note('助手现在觉得怕打雷声这件事没那么怕了。'), branch: 'self', nodeTitle: '怕打雷声这件事' }])
  core.syncEpisodeMarkdown()
  const text = readFileSync(path.join(paths.root, '04-我', '怕打雷声这件事.md'), 'utf8')
  assert.match(text, /supersedes: 怕打雷声/)
  assert.match(text, /修订了原节点/)
})

test('nudges the model to search when the question mentions the past', () => {
  assert.match(nudgeFor('还记得上次那个键盘吗'), /memex_search/)
  assert.equal(nudgeFor('今天吃什么'), '')
  assert.match(nudgeFor('以前你是不是很怕打雷'), /提到了过去/)
})

test('writes confidence, refreshes updated_at on append and publishes a daily summary', async (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed, seed: { ...seed, dailySummary: true } })
  mkdirSync(path.join(paths.root, '02-事'), { recursive: true })
  writeFileSync(path.join(paths.root, '02-事', '记忆库.md'), '# 记忆库\n')
  const first = turn(core, '书桌灯泡换好了。', 0, 0, fixed + 10)
  core.commitOrganized(first, [{ ...note('书桌灯泡换好了。'), branch: 'object', nodeTitle: '书桌灯泡', confidence: 'stated' }])
  const second = turn(core, '书桌灯泡又坏了。', 1, 10, fixed + 20)
  core.commitOrganized(second, [{ ...note('书桌灯泡又坏了。'), branch: 'object', nodeTitle: '书桌灯泡', confidence: 'inferred' }])
  core.syncEpisodeMarkdown()
  const text = readFileSync(path.join(paths.root, '03-物', '书桌灯泡.md'), 'utf8')
  assert.match(text, /confidence: (?:stated|inferred)/)
  assert.match(text, /updated_at: /)
  assert.match(text, /· 补记/)
  const third = turn(core, '换了灯泡。', 2, 20, fixed + 30)
  assert.ok(third)
  const stream = async function* (request) {
    const prompt = request.messages[0].content[0].text
    const out = prompt.startsWith('[MEMEX_SUMMARY_V1]')
      ? JSON.stringify({ title: '灯泡小结', content: '今天换了灯泡，灯罩还是歪的。' })
      : JSON.stringify([{ speaker: 'user', title: '今天换了灯泡', content: '换了灯泡。', quote: '换了灯泡。', confidence: 'stated' }])
    yield { type: 'text-delta', text: out }
    yield { type: 'block-end', block: { type: 'text', text: out } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const organizer = createOrganizer({ core, now: () => fixed + 40, stream })
  const result = await organizer.run()
  assert.equal(result.ok, true)
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date(fixed))
  const summary = path.join(paths.root, '04-我', day + ' 日小结.md')
  assert.ok(existsSync(summary), 'missing daily summary node')
  assert.match(readFileSync(summary, 'utf8'), /confidence: inferred/)
  assert.match(readFileSync(summary, 'utf8'), /灯罩还是歪的/)
})

test('accepts quoted text with extra spacing or ellipsis and keeps going past a bad record', async (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed, seed })
  const first = turn(core, '书桌灯泡换好了，灯罩有点歪。', 0, 0, fixed + 10)
  const second = turn(core, '今晚不看键位了。', 1, 10, fixed + 20)
  const loose = core.commitOrganized(first, [{ speaker: 'user', title: '换书桌灯泡', content: '换了灯泡。', quote: '书桌灯泡换好了， 灯罩…歪。' }])
  assert.equal(loose.length, 1)
  const stream = async function* () {
    const out = JSON.stringify([
      { source: 1, items: [{ speaker: 'user', title: '今晚不看键位', content: '今晚收了。', quote: '这句话原文里没有' }] },
    ])
    yield { type: 'text-delta', text: out }
    yield { type: 'block-end', block: { type: 'text', text: out } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const organizer = createOrganizer({ core, now: () => fixed + 30, stream })
  const result = await organizer.run()
  assert.equal(result.ok, true)
  assert.equal(result.failed, 1)
  assert.equal(core.status().organizeFailures, 1)
})

test('hybrid ranking keeps keyword hits and lets vector-only hits in', () => {
  const kw = [
    { type: 'node', path: '01-人/a.md', title: 'A' },
    { type: 'node', path: '01-人/b.md', title: 'B' },
  ]
  const vec = [['01-人/c.md', 0.92], ['01-人/a.md', 0.4]]
  const merged = mergeHybrid(kw, vec, { limit: 3 })
  assert.equal(merged.length, 3)
  assert.equal(merged[0].rel, '01-人/a.md')
  assert.ok(merged.some((seat) => seat.rel === '01-人/c.md'))
})

test('vector store syncs incrementally and queries by similarity', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'memex-vectors-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const embedder = { embed: async (texts) => texts.map((text) => {
    const v = new Array(8).fill(0)
    for (const [i, ch] of [...text].entries()) v[(ch.codePointAt(0) + i) % 8] += 1
    const norm = Math.hypot(...v) || 1
    return v.map((x) => x / norm)
  }) }
  const vectors = createVectors({ dataDir: dir, embedder, modelName: 'fake' })
  const first = await vectors.sync([{ rel: 'a.md', text: '键盘防抖' }, { rel: 'b.md', text: '奶茶蛋糕' }])
  assert.equal(first.added, 2)
  const again = await vectors.sync([{ rel: 'a.md', text: '键盘防抖' }, { rel: 'b.md', text: '奶茶蛋糕' }])
  assert.equal(again.added, 0)
  const [q] = await embedder.embed(['奶茶蛋糕'])
  assert.equal(vectors.top(q, 1)[0][0], 'b.md')
  const changed = await vectors.sync([{ rel: 'a.md', text: '键盘防抖 40ms' }, { rel: 'b.md', text: '奶茶蛋糕' }])
  assert.equal(changed.added, 1)
})

test('maps the model importance score onto the node importance band', async (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed, seed })
  const rec = turn(core, '这次把根因找到了，插件也修好了。', 0, 0, fixed)
  const notes = core.commitOrganized(rec, [{ speaker: 'user', title: '修好插件', content: '找到根因并修好。', quote: '这次把根因找到了，插件也修好了。', importance: 90 }])
  assert.equal(notes.length, 1)
  assert.ok(notes[0].importance > 0.85 && notes[0].importance < 0.95)
  const rec2 = turn(core, '路过一句。', 1, 0, fixed + 10)
  const low = core.commitOrganized(rec2, [{ speaker: 'user', title: '路过一句', content: '随口一句。', quote: '路过一句。', importance: 5 }])
  assert.ok(low[0].importance < 0.45)
})

test('access ledger lets recently searched nodes keep their importance', (t) => {
  const paths = copyFixture(t)
  const first = Date.parse('2026-11-01T00:00:00Z')
  const core = createCore({ ...paths, now: () => first, seed })
  const relative = '02-事/2026-11-01 旧事.md'
  mkdirSync(path.join(paths.root, '02-事'), { recursive: true })
  writeFileSync(path.join(paths.root, relative), [
    '---', 'title: 2026-11-01 旧事', 'kind: event', 'tags: [事]', 'importance: 0.800',
    'created: 2026-11-01', 'occurred_at: 2026-11-01', 'last_decay: 2026-11-01',
    'last_access: 2026-11-01', 'access_count: 0', 'status: active', 'links: [记忆库]', '---', '',
    '# 2026-11-01 旧事', '', '一段旧事。', '',
  ].join('\n'))
  const later = createCore({ ...paths, now: () => fixed, seed })
  const before = later.decayPlan()
  assert.equal(before.changes.some((change) => change.relative === relative), true)
  later.noteAccess([{ type: 'node', path: relative }])
  const after = later.decayPlan()
  assert.equal(after.changes.some((change) => change.relative === relative), false)
})

test('gives up on a record after three failed attempts instead of retrying forever', (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed, seed })
  const record = turn(core, '这句永远对不上。', 0, 0, fixed)
  assert.equal(core.pendingJournal(fixed + 1000).records.length, 1)
  for (let index = 0; index < 3; index++) core.noteOrganizeFailure(record.id, 'quote mismatch')
  const pending = core.pendingJournal(fixed + 1000)
  assert.equal(pending.records.length, 0)
  assert.equal(pending.skipped, 1)
  assert.equal(core.skippedRecords(), 1)
})

test('merges a duplicate into the existing note and refreshes its content', (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed, seed })
  const first = turn(core, '今天把语音桥换成了直连，先测通了。', 0, 0, fixed)
  const notes = core.commitOrganized(first, [{ speaker: 'user', title: '语音桥改直连', content: '把语音桥换成直连，测通。', quote: '今天把语音桥换成了直连，先测通了。' }])
  assert.equal(notes.length, 1)
  const second = turn(core, '再补一句：直连之后走的是同一把嗓子，音色没变。', 1, 0, fixed + 1000)
  const before = core.readEpisode(notes[0].id)
  const longer = '把语音桥换成直连之后，走的还是同一把嗓子，音色和之前一致，测通了。'
  const merged = core.commitOrganized(second, [{ speaker: 'user', title: '语音桥改直连', content: longer, quote: '再补一句：直连之后走的是同一把嗓子，音色没变。', duplicateOf: notes[0].id }])
  assert.equal(merged.length, 0)
  const after = core.readEpisode(notes[0].id)
  assert.equal(after.content, longer)
  assert.notEqual(before.content, after.content)
})

test('weekly rollup compresses the daily summaries on Sunday', async (t) => {
  const paths = copyFixture(t)
  mkdirSync(path.join(paths.root, '04-我'), { recursive: true })
  let sunday = Date.parse('2026-12-06T18:00:00+08:00')
  while (new Date(sunday).getDay() !== 0) sunday += 86400000
  const core = createCore({ ...paths, now: () => sunday, seed: { ...seed, dailySummary: true } })
  for (const [index, date] of ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'].entries()) {
    core.publishSummary({ date, title: `第${index + 1}天`, content: '这天做了一点事。' })
  }
  const stream = async function* (request) {
    const text = request.messages[0].content[0].text
    const head = text.split('\n', 1)[0]
    const output = head === '[MEMEX_ROLLUP_V1]'
      ? JSON.stringify({ title: '压成一周', content: '这一周把几件小事串起来了。' })
      : JSON.stringify({ title: '小结', content: '小结正文。' })
    yield { type: 'text-delta', text: output }
    yield { type: 'block-end', block: { type: 'text', text: output } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const organizer = createOrganizer({ core, stream, now: () => sunday })
  const result = await organizer.run({ slot: sunday })
  assert.equal(result.ok, true)
  const files = readdirSync(path.join(paths.root, '04-我')).filter((name) => name.endsWith('.md'))
  const weekly = files.filter((name) => /第\d+周/u.test(name))
  assert.equal(weekly.length, 1)
  const body = readFileSync(path.join(paths.root, '04-我', weekly[0]), 'utf8')
  assert.match(body, /origin: memex-auto-weekly/u)
  assert.match(body, /压成一周/u)
})

test('falls back to a content-based importance when the model omits the score', (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed, seed })
  const rec = turn(core, '这次定了：以后插件升级前先备份。', 0, 0, fixed)
  const notes = core.commitOrganized(rec, [{ speaker: 'user', title: '定下升级前先备份', content: '定下规则：以后插件升级前先备份。', quote: '这次定了：以后插件升级前先备份。' }])
  assert.equal(notes.length, 1)
  assert.ok(notes[0].importance > 0.7, `expected a high fallback score, got ${notes[0].importance}`)
  const rec2 = turn(core, '晚安。', 1, 0, fixed + 1000)
  const low = core.commitOrganized(rec2, [{ speaker: 'user', title: '晚安', content: '道晚安。', quote: '晚安。' }])
  assert.ok(low[0].importance < 0.6)
})

test('remote embedder batches requests and keeps the API order', async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url, body })
    return { ok: true, json: async () => ({ data: body.input.map((text, index) => ({ index, embedding: new Array(4).fill({ a: 1, b: 2, c: 3, d: 4 }[text] || 0) })) }) }
  }
  const embedder = createRemoteEmbedder({ baseUrl: 'https://example.test/v1', apiKey: 'k', model: 'm', fetchImpl: fakeFetch, batchSize: 3 })
  const out = await embedder.embed(['a', 'b', 'c', 'd'])
  assert.equal(calls.length, 2)
  assert.equal(calls[0].body.input.length, 3)
  assert.deepEqual(out.map((vector) => vector[0]), [1, 2, 3, 4])
  assert.equal(embedder.dim, 4)
  assert.ok(calls[0].url.endsWith('/embeddings'))
})



test('dates follow Shanghai time, and ISO week numbers survive New Year', () => {
  const core = null
  // 2026-11-30T17:00Z = 2026-12-01 01:00 北京时间
  const late = Date.parse('2026-11-30T17:00:00Z')
  assert.equal(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date(late)), '2026-12-01')
  // 2023-01-08（周日）所在周是 ISO 第 1 周
  const week = weekBounds(Date.parse('2023-01-08T12:00:00+08:00'))
  assert.equal(week.week, 1)
  assert.equal(week.from, '2023-01-02')
  assert.equal(week.to, '2023-01-08')
  const month = monthBounds(Date.parse('2023-03-15T12:00:00+08:00'))
  assert.equal(month.ym, '2023-03')
  assert.equal(month.from, '2023-03-01')
  assert.equal(month.to, '2023-03-31')
})

test('missing sources in a batch response are retried one by one, never marked done empty', async (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed, seed })
  const first = turn(core, '第一件事：换了灯泡。', 0, 0, fixed)
  const second = turn(core, '第二件事：买了米。', 1, 10, fixed + 100)
  const calls = []
  const stream = async function* (request) {
    const prompt = request.messages[0].content[0].text
    calls.push(prompt.split('\n', 1)[0])
    const out = prompt.includes('[流水 1]')
      ? JSON.stringify([{ source: 1, items: [{ speaker: 'user', title: '换灯泡', content: '换了灯泡。', quote: '第一件事：换了灯泡。', confidence: 'stated' }] }])
      : JSON.stringify([{ speaker: 'user', title: '买米', content: '买了米。', quote: '第二件事：买了米。', confidence: 'stated' }])
    yield { type: 'text-delta', text: out }
    yield { type: 'block-end', block: { type: 'text', text: out } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const organizer = createOrganizer({ core, now: () => fixed + 200, stream })
  const result = await organizer.run({ slot: fixed + 200 })
  assert.equal(result.ok, true)
  assert.equal(result.failed ?? 0, 0)
  // 第一条走批量结果，第二条走单条补问
  assert.ok(calls.length >= 2)
  assert.ok(!calls[1].every === false || calls[1].startsWith('[MEMEX_ORGANIZE_V1]'))
  assert.ok(core.pendingJournal(fixed + 300).records.length === 0)
})

test('a duplicate note whose quote is already merged does not create a new episode', (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed, seed })
  const first = turn(core, '语音桥改成直连了。', 0, 0, fixed)
  const notes = core.commitOrganized(first, [{ speaker: 'user', title: '语音桥直连', content: '改成直连。', quote: '语音桥改成直连了。', duplicateOf: undefined }])
  const target = notes[0]
  // 第二次：显式指向同一条、同一句原话，应当判重复而不是新建
  const second = turn(core, '语音桥改成直连了。', 1, 0, fixed + 1000)
  const merged = core.commitOrganized(second, [{ speaker: 'user', title: '语音桥直连', content: '改成直连。', quote: '语音桥改成直连了。', duplicateOf: target.id }])
  assert.equal(merged.length, 0)
})

test('daily summaries for the same day merge into one file', (t) => {
  const paths = copyFixture(t)
  mkdirSync(path.join(paths.root, '04-我'), { recursive: true })
  const core = createCore({ ...paths, now: () => fixed, seed })
  core.publishDailySummary({ date: '2026-12-07', title: '上午', content: '上午修了按钮。' })
  core.publishDailySummary({ date: '2026-12-07', title: '下午', content: '下午关了向量。' })
  const files = readdirSync(path.join(paths.root, '04-我')).filter((name) => name.includes('日小结'))
  assert.equal(files.length, 1)
  const body = readFileSync(path.join(paths.root, '04-我', files[0]), 'utf8')
  assert.match(body, /上午修了按钮/u)
  assert.match(body, /下午关了向量/u)
})

test('remote embedder refuses plain http to a public host and vector store resets cleanly', async () => {
  assert.throws(() => createRemoteEmbedder({ baseUrl: 'http://example.com/v1', apiKey: 'k', model: 'm' }), /https/)
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body)
    return { ok: true, json: async () => ({ data: body.input.map((text, index) => ({ index, embedding: [1, 0] })) }) }
  }
  const paths = { dataDir: mkdtempSync(path.join(realpathSync(os.tmpdir()), 'memex-v-')) }
  const embedder = createRemoteEmbedder({ baseUrl: 'https://example.test/v1', apiKey: 'k', model: 'm', fetchImpl: fakeFetch })
  const vectors = createVectors({ dataDir: paths.dataDir, embedder, modelName: 'test-model' })
  await vectors.sync([{ rel: '02-事/a.md', text: '甲' }, { rel: '02-事/b.md', text: '乙' }])
  assert.equal(vectors.stats().count, 2)
  vectors.reset()
  assert.equal(vectors.stats().count, 0)
  assert.equal(vectors.dim, 0)
  rmSync(paths.dataDir, { recursive: true, force: true })
})

test('failure ledger can be listed and reset', (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed, seed })
  const record = turn(core, '这句永远对不上。', 0, 0, fixed)
  for (let index = 0; index < 3; index++) core.noteOrganizeFailure(record.id, 'quote mismatch')
  const list = core.failureList()
  assert.equal(list.length, 1)
  assert.equal(list[0].attempts, 3)
  assert.equal(core.resetFailures(record.id), 0)
  assert.equal(core.failureList().length, 0)
  assert.equal(core.pendingJournal(fixed + 1000).records.length, 1)
})

test('search sees a freshly published node without a stale cache', (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed, seed })
  mkdirSync(path.join(paths.root, '02-事'), { recursive: true })
  writeFileSync(path.join(paths.root, '02-事', '记忆库.md'), '# 记忆库\n')
  assert.equal(core.search('蓝莓松饼').length, 0)
  const rec = turn(core, '吃了蓝莓松饼。', 0, 0, fixed)
  core.commitOrganized(rec, [{ speaker: 'user', title: '蓝莓松饼', content: '吃了蓝莓松饼。', quote: '吃了蓝莓松饼。' }])
  core.syncEpisodeMarkdown()
  const hits = core.search('蓝莓松饼')
  assert.ok(hits.some((hit) => hit.title.includes('蓝莓松饼')), 'expected the new node to be searchable')
})

test('a brand-new memory root gets journal/ created before the first capture', (t) => {
  const base = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'memex-fresh-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = path.join(base, 'memory')
  mkdirSync(root, { recursive: true })
  const core = createCore({ root, dataDir: path.join(base, 'data'), now: () => fixed, seed })
  const rec = turn(core, '新记忆库第一句话。', 0, 0, fixed + 100)
  assert.ok(rec, 'expected the first turn to be captured')
  core.flushAll()
  const journal = path.join(root, 'journal')
  assert.ok(existsSync(journal), 'journal/ should be created on demand')
  assert.ok(readdirSync(journal).some((name) => name.endsWith('.jsonl')))
  assert.equal(core.status().capture.errors, 0)
})

test('vector-only hits below the similarity floor are dropped', () => {
  const kw = [{ type: 'node', path: '01-人/a.md', title: 'A' }]
  const vec = [['01-人/c.md', 0.92], ['01-人/d.md', 0.2]]
  const merged = mergeHybrid(kw, vec, { limit: 4 })
  assert.ok(merged.some((seat) => seat.rel === '01-人/c.md'))
  assert.ok(!merged.some((seat) => seat.rel === '01-人/d.md'))
})

test('index nodes are never queued for decay or archiving', (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed, seed })
  const created = new Date(fixed - 200 * 86400000).toISOString().slice(0, 10)
  mkdirSync(path.join(paths.root, '02-事'), { recursive: true })
  writeFileSync(path.join(paths.root, '02-事', '记忆库.md'), `---\ntitle: 记忆库\nkind: index\nimportance: 0.5\ncreated: ${created}\nstatus: active\n---\n\n# 记忆库\n`)
  const plan = core.decayPlan()
  assert.ok(!plan.changes.some((change) => change.relative === '02-事/记忆库.md'))
})

test('indexText only counts nodes directly under a branch, not nested files', (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed, seed })
  const before = core.indexText()
  mkdirSync(path.join(paths.root, '01-人', '子目录'), { recursive: true })
  writeFileSync(path.join(paths.root, '01-人', '子目录', '嵌套.md'), '# 嵌套\n')
  assert.equal(core.indexText(), before, 'nested files should not change the branch counters')
})

function addDuplicateNodes(paths) {
  mkdirSync(path.join(paths.root, '01-人'), { recursive: true })
  for (const name of ['甲', '乙']) {
    writeFileSync(path.join(paths.root, '01-人', `${name}.md`), `---\ntitle: 重复标题\nkind: note\ncreated: 2026-11-01\nstatus: active\n---\n\n# ${name}\n`)
  }
}

test('consolidation reader exposes reads only', (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed, seed })
  const reader = createReader(core)
  for (const name of ['publish', 'publishSummary', 'commitOrganized', 'applyDecay', 'storeSettings', 'flushAll']) {
    assert.equal(typeof reader[name], 'undefined', `${name} must not be reachable from the reader`)
  }
  assert.equal(typeof reader.read, 'function')
  assert.equal(typeof reader.list, 'function')
})

test('consolidation phase 1 only proposes and never touches the memory tree', (t) => {
  const paths = copyFixture(t)
  addDuplicateNodes(paths)
  const core = createCore({ ...paths, now: () => fixed, seed })
  const consolidation = createConsolidation({ core, now: () => fixed })
  const before = hashTree(paths.root)
  const first = consolidation.run()
  assert.equal(first.ok, true)
  assert.equal(first.dryRun, true)
  assert.equal(first.memoryUnchanged, true)
  assert.equal(hashTree(paths.root), before, 'memory tree changed after a read-only run')
  assert.ok(first.planned >= 1, 'expected at least one proposal')
  assert.equal(first.ledger.ok, true)
  const second = consolidation.run()
  assert.equal(second.planned, 0, 'a second run must not duplicate proposals')
  assert.equal(second.memoryUnchanged, true)
  assert.equal(hashTree(paths.root), before, 'memory tree changed during the second run')
  assert.ok(existsSync(path.join(paths.dataDir, 'consolidation', 'changes-v1.jsonl')))
  assert.ok(existsSync(path.join(paths.dataDir, 'consolidation', 'snapshots')))
  for (const [planId] of consolidation.ledger.plans().map((plan) => [plan.planId])) {
    for (const file of consolidation.ledger.listSnapshots(planId)) {
      assert.ok(file.endsWith('.md') && !file.endsWith('.md.md'), `snapshot name looks wrong: ${file}`)
    }
  }
  assert.equal(existsSync(path.join(paths.root, 'consolidation')), false)
  assert.equal(consolidation.relations.enabled, false)
  assert.throws(() => consolidation.relations.add({}), /第二期/)
  assert.equal(consolidation.ledger.verify().ok, true)
})

test('ledger hash chain detects a tampered line', (t) => {
  const paths = copyFixture(t)
  addDuplicateNodes(paths)
  const core = createCore({ ...paths, now: () => fixed, seed })
  const consolidation = createConsolidation({ core, now: () => fixed })
  consolidation.run()
  const file = path.join(paths.dataDir, 'consolidation', 'changes-v1.jsonl')
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
  assert.ok(lines.length >= 1)
  const tampered = JSON.stringify({ ...JSON.parse(lines[0]), reason: '被改过的日志' })
  writeFileSync(file, `${[tampered, ...lines.slice(1)].join('\n')}\n`)
  const verdict = consolidation.ledger.verify()
  assert.equal(verdict.ok, false)
  assert.ok(verdict.issues.length >= 1)
})

test('episode diagnostics separate supplements from duplicates without guessing confidence', () => {
  const at = Date.parse('2026-12-03T13:11:06Z')
  const base = { session: 'session-a', turn: 4, ts: at }
  const episodes = [
    { ...base, id: 'a1', sourceId: 'S1'.padEnd(64, '1'), speaker: 'user', content: '决定保留模型', quote: '决定保留现在的模型' },
    { ...base, id: 'a2', sourceId: 'S1'.padEnd(64, '1'), speaker: 'user', content: '决定保留记事库', quote: '决定保留现在的模型' },
    { id: 'b1', sourceId: 'S2'.padEnd(64, '2'), session: 'session-b', turn: 19, ts: at, speaker: 'assistant', content: '提示刷新页面', quote: '刷新页面就能看到。', confidence: 'inferred' },
    { id: 'b2', sourceId: 'S3'.padEnd(64, '3'), session: 'session-b', turn: 22, ts: at + 3 * 60000, speaker: 'assistant', content: '再提示刷新', quote: '刷新页面就能看到。' },
    { id: 'c1', sourceId: 'S4'.padEnd(64, '4'), session: 'session-c', turn: 5, ts: at, speaker: 'user', content: '说明配置位置', quote: '我在手机里配置的' },
    { id: 'c2', sourceId: 'S5'.padEnd(64, '5'), session: 'session-d', turn: 8, ts: at + 86400000, speaker: 'user', content: '重复说明配置位置', quote: '我在手机里配置的', confidence: 'stated' },
  ]
  const report = diagnoseEpisodes(episodes, { now: () => at })
  assert.equal(report.rulesVersion, RULES_VERSION)
  const byQuote = Object.fromEntries(report.groups.map((group) => [group.quote, group]))
  assert.equal(byQuote['决定保留现在的模型'].classification, 'same_source_supplement')
  assert.equal(byQuote['刷新页面就能看到。'].classification, 'same_session_repetition')
  assert.equal(byQuote['我在手机里配置的'].classification, 'cross_source_repeat')
  assert.equal(byQuote['决定保留现在的模型'].signals.confidence.unknown, 2, 'missing confidence must stay unknown')
  assert.equal(byQuote['决定保留现在的模型'].episodes[0].confidence, null)
  assert.equal(byQuote['我在手机里配置的'].signals.confidence.stated, 1)
  assert.equal(byQuote['我在手机里配置的'].signals.confidence.unknown, 1)
  for (const group of report.groups) assert.ok(group.reason.length > 10, 'each group needs a traceable reason')
})

test('episode diagnostics write only under the data dir and leave 0.7.1 state untouched', (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed, seed })
  const consolidation = createConsolidation({ core, now: () => fixed })
  const before = hashTree(paths.root)
  const queueBefore = consolidation.queue.size()
  const ledgerBefore = consolidation.ledger.verify().count
  const first = consolidation.diagnose()
  assert.equal(first.ok, true)
  assert.equal(first.rulesVersion, RULES_VERSION)
  assert.ok(first.file && existsSync(first.file))
  assert.ok(existsSync(path.join(paths.dataDir, 'consolidation', 'reports', 'latest.json')))
  assert.equal(hashTree(paths.root), before, 'memory tree changed after diagnostics')
  assert.equal(consolidation.queue.size(), queueBefore, 'diagnostics must not touch the queue')
  assert.equal(consolidation.ledger.verify().count, ledgerBefore, 'diagnostics must not write proposals')
  const again = consolidation.diagnose({ write: false })
  assert.deepEqual(again.report.groups, first.report.groups, 'same input should produce the same grouping')
})

test('gold fixture keeps 7 duplicate-quote groups classified as expected', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/episodes-gold-v1.json', import.meta.url), 'utf8'))
  assert.equal(fixture.episodes.length, 15)
  const report = diagnoseEpisodes(fixture.episodes, { now: () => 1796627641007 })
  assert.equal(report.totals.groups, fixture.expected.groups)
  assert.deepEqual(report.totals.byClassification, fixture.expected.byClassification)
  assert.ok(!report.groups.some((group) => group.classification === 'same_source_exact'), 'gold samples must not be called exact duplicates')
  const supplement = report.groups.filter((group) => group.classification === 'same_source_supplement')
  assert.equal(supplement.length, 1)
  assert.equal(supplement[0].signals.sourceCount, 1, 'the supplement group must come from a single sourceId')
  assert.equal(supplement[0].signals.contentIdentical, false)
  for (const group of report.groups.filter((group) => group.classification === 'cross_source_repeat')) {
    assert.ok(group.signals.sourceCount >= 2, 'cross-source repeats must span at least two sourceIds')
    assert.ok(group.reason.length > 10)
  }
})
