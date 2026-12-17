import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { apply } from '../lib/index.js'
import { createCore, DEDUPE_TARGET } from '../lib/core.js'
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
    assert.equal(String(request.system || '').split('\n', 1)[0], '[MEMEX_ORGANIZE_V1]')
    const [message] = request.messages
    assert.equal(message.role, 'user')
    const input = JSON.parse(message.content[0].text)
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
  return route.fetch(new Request(url, { method, ...(method === 'POST' ? { headers: { 'content-type': type, 'x-memex-client': '1' }, body: JSON.stringify(body) } : {}) }))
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

test('organizes only consented records, caps items per turn and commits the batch once', async (t) => {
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
  assert.deepEqual(await organizer.run(), { ok: true, processed: 1, episodes: 5 })
  assert.equal(calls, 1)
  assert.equal(core.status().episodeCount, 5)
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
  assert.equal(restarted.status().episodeCount, 5)
  const legacyProjection = path.join(paths.root, '02-事', '自动记事', `${restarted.readEpisode(hit.id).date} ${rec.id}.markdown`)
  assert.equal(existsSync(legacyProjection), false)
  assert.deepEqual(restarted.syncEpisodeMarkdown(), { published: 5, skipped: 0, issues: 0 })
  const nodeDir = path.join(paths.root, '02-事')
  const autoNodes = () => readdirSync(nodeDir).filter((name) => name.endsWith('.md') && name !== '_目录.md' && name !== '记忆库.md')
  assert.equal(autoNodes().length, 5)
  const snack = readFileSync(path.join(nodeDir, autoNodes().find((name) => name.includes('蓝莓松饼'))), 'utf8')
  assert.ok(snack.includes(rec.id) && snack.includes('吃了蓝莓松饼。'))
  assert.ok(snack.includes('origin: memex-auto'))
  assert.equal(existsSync(legacyProjection), false)
  assert.deepEqual(restarted.syncEpisodeMarkdown(), { published: 0, skipped: 0, issues: 0 })
  const lamp = path.join(nodeDir, autoNodes().find((name) => name.includes('书桌灯泡')))
  const edited = readFileSync(lamp, 'utf8').replace('origin: memex-auto\n', '')
  writeFileSync(lamp, edited)
  assert.deepEqual(restarted.syncEpisodeMarkdown({ all: true }), { published: 0, skipped: 5, issues: 0 })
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
  assert.equal((await post('settings', { settings: seed })).status, 400)
  assert.equal((await post('settings', { settings: seed, confirmDangerous: true })).status, 200)
  const status = await (await get('status')).json()
  assert.equal(status.root, undefined)
  assert.equal(status.dataDir, undefined)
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
    const head = String(request.system || '').split('\n', 1)[0]
    assert.ok(['[MEMEX_ORGANIZE_V1]', '[MEMEX_SUMMARY_V1]'].includes(head))
    assert.equal(request.messages[0].role, 'user')
    assert.ok(JSON.parse(request.messages[0].content[0].text))
    const out = head === '[MEMEX_SUMMARY_V1]'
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
  const loose = core.commitOrganized(first, [{ speaker: 'user', title: '换书桌灯泡', content: '换了灯泡。', quote: '书桌灯泡 换好了…灯罩有点歪。' }])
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
  const notes = core.commitOrganized(rec, [{ speaker: 'user', title: '修好插件', content: '找到根因并修好。', quote: '这次把根因找到了，插件也修好了。', confidence: 'stated', importance: 90 }])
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
  const merged = core.commitOrganized(second, [{ speaker: 'user', title: '语音桥改直连', content: longer, quote: '再补一句：直连之后走的是同一把嗓子，音色没变。', confidence: 'stated', [DEDUPE_TARGET]: notes[0].id }])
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
    const head = String(request.system || '').split('\n', 1)[0]
    assert.equal(request.messages[0].role, 'user')
    assert.ok(Array.isArray(JSON.parse(request.messages[0].content[0].text)))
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
    const sysHead = String(request.system || '').split('\n', 1)[0]
    const prompt = request.messages[0].content[0].text
    calls.push(sysHead)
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
  assert.deepEqual(calls, ['[MEMEX_ORGANIZE_V1]', '[MEMEX_ORGANIZE_V1]'])
  assert.equal(core.status().episodeCount, 2)
  assert.ok(core.pendingJournal(fixed + 300).records.length === 0)
})

test('a duplicate note whose quote is already merged does not create a new episode', (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed, seed })
  const first = turn(core, '语音桥改成直连了。', 0, 0, fixed)
  const notes = core.commitOrganized(first, [{ speaker: 'user', title: '语音桥直连', content: '改成直连。', quote: '语音桥改成直连了。', duplicateOf: undefined }])
  const target = notes[0]
  // 第二次：内部去重显式指向同一条、同一句原话，应当判重复而不是新建
  const second = turn(core, '语音桥改成直连了。', 1, 0, fixed + 1000)
  const merged = core.commitOrganized(second, [{ speaker: 'user', title: '语音桥直连', content: '改成直连。', quote: '语音桥改成直连了。', [DEDUPE_TARGET]: target.id }])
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

test('synthetic fixture keeps 7 duplicate-quote groups classified as expected', () => {
  const quotes = [
    '图书馆周末开放一楼阅览室', '自行车前轮已经换好内胎', '温室的温度传感器完成校准',
    '新一批样品送到了检验室', '会议室门牌已经重新安装', '雨量记录每天上午备份一次',
  ]
  const episodes = quotes.flatMap((quote, topic) => Array.from({ length: topic === 0 ? 3 : 2 }, (_, index) => ({
    id: `episode-${topic}-${index}`, sourceId: `source-${topic}-${index}`, session: `session-${index}`,
    turn: topic, ts: fixed + index, speaker: 'user', title: quote, content: quote, quote,
  })))
  for (const [id, content] of ['已记录仓库的温度读数。', '下周复查设备的标定值。'].entries()) {
    episodes.push({ id: `supplement-${id}`, sourceId: 'shared-source', session: 'shared-session', turn: 0,
      ts: fixed, speaker: 'user', title: '仓库设备巡检', content, quote: '仓库温度读数与设备标定均已确认' })
  }
  assert.equal(episodes.length, 15)
  const report = diagnoseEpisodes(episodes, { now: () => fixed })
  assert.equal(report.totals.groups, 7)
  assert.deepEqual(report.totals.byClassification, { same_source_supplement: 1, cross_source_repeat: 6 })
  const supplement = report.groups.filter((group) => group.classification === 'same_source_supplement')
  assert.equal(supplement.length, 1)
  assert.equal(supplement[0].signals.sourceCount, 1, 'the supplement group must come from a single sourceId')
  assert.equal(supplement[0].signals.contentIdentical, false)
  for (const group of report.groups.filter((group) => group.classification === 'cross_source_repeat')) {
    assert.ok(group.signals.sourceCount >= 2, 'cross-source repeats must span at least two sourceIds')
    assert.ok(group.reason.length > 10)
  }
})

test('status endpoint exposes skippedOrganize and resets cleanly', async (t) => {
  const paths = copyFixture(t)
  const core = createCore({ ...paths, now: () => fixed, seed })
  const rec = turn(core, '一条准备连续失败三次的流水记录。', 0, 0, fixed + 10)
  for (let i = 0; i < 3; i++) core.noteOrganizeFailure(rec.id, '引用无法核对')
  assert.equal(core.status().skippedOrganize, 1)
  const organizer = createOrganizer({ core, now: () => fixed, stream: fakeStream(() => '[]') })
  const routes = createRoutes({ core, organizer })
  assert.equal((await (await request(routes, 'GET', 'status')).json()).skippedOrganize, 1)
  assert.equal((await request(routes, 'POST', 'failures/reset', {})).status, 200)
  assert.equal(core.status().skippedOrganize, 0)
})

test('formal node keywords filter out two-character Chinese stopwords', (t) => {
  const paths = copyFixture(t)
  mkdirSync(path.join(paths.root, '02-事'), { recursive: true })
  writeFileSync(path.join(paths.root, '02-事', '记忆库.md'), '# 记忆库\n')
  const core = createCore({ ...paths, now: () => fixed, seed })
  const rec = turn(core, '因为什么怎么可以没有时候现在所以但是我们还是烤了蓝莓松饼。', 0, 0, fixed + 10)
  core.commitOrganized(rec, [{
    speaker: 'user',
    title: '因为什么怎么可以没有',
    content: '因为什么怎么可以没有时候现在所以但是，今天烤了蓝莓松饼，蓝莓松饼很香。',
    quote: '还是烤了蓝莓松饼',
    confidence: 'stated',
    importance: 60,
  }])
  assert.equal(core.syncEpisodeMarkdown().published, 1)
  const node = core.listNodes().find((n) => n.path.includes('因为什么怎么可以没有'))
  assert.ok(node)
  for (const sw of ['什么', '怎么', '可以', '没有', '时候', '现在', '因为', '所以', '但是']) {
    assert.ok(!node.fields.keywords.includes(sw), `stopword ${sw} leaked into keywords: ${node.fields.keywords}`)
  }
  assert.ok(node.fields.keywords.includes('蓝莓') || node.fields.keywords.includes('松饼'))
})

test('incremental journal cache notices appends and summary invalidates node cache immediately', (t) => {
  const paths = copyFixture(t)
  mkdirSync(path.join(paths.root, '02-事'), { recursive: true })
  writeFileSync(path.join(paths.root, '02-事', '记忆库.md'), '# 记忆库\n')
  const core = createCore({ ...paths, now: () => fixed, seed })
  const initialCount = core.status().journalRecords
  turn(core, '新增一轮对话验证流水增量缓存立即感知。', 0, 0, fixed + 10)
  assert.equal(core.status().journalRecords, initialCount + 1)
  // Prime node and search caches first
  core.indexText()
  assert.equal(core.search('紫苏柠檬气泡水').length, 0)
  assert.equal(core.publishDailySummary({ date: '2026-11-30', title: '日小结', content: '晚上调了一杯紫苏柠檬气泡水。' }), 'published')
  assert.ok(core.search('紫苏柠檬气泡水').some((hit) => hit.path === '04-我/2026-11-30 日小结.md'))
})

test('incremental per-file node cache picks up external in-place edits within seconds', (t) => {
  const paths = copyFixture(t)
  let clock = fixed
  const core = createCore({ ...paths, now: () => clock, seed })
  // Prime node search cache
  assert.equal(core.search('桂花乌龙冻').length, 0)
  // Modify an existing file in place (without adding/removing directory entries)
  const target = path.join(paths.root, '01-人', '咖喱饭.md')
  const original = readFileSync(target, 'utf8')
  writeFileSync(target, `${original}\n还配了一杯桂花乌龙冻。\n`, 'utf8')
  // Advance virtual clock by 3s (well under the old 30s directory TTL)
  clock += 3000
  assert.ok(core.search('桂花乌龙冻').some((hit) => hit.path === '01-人/咖喱饭.md'))
})

test('P0-1/P0-5/P1-3: production apply() forget handles unpublished notes, branch fragments, vector-off pruning, fail-closed corruption, and systemPrompt/tool guards', async (t) => {
  const paths = copyFixture(t)
  mkdirSync(path.join(paths.root, '02-事'), { recursive: true })
  writeFileSync(path.join(paths.root, '02-事', '记忆库.md'), '# 记忆库\n')
  mkdirSync(path.join(paths.root, '03-物'), { recursive: true })

  // 用假 fetch 驱动真实生产 apply() 中的 dashscope 向量服务，不注入任何手工假 onForgotten 回调
  const originalFetch = globalThis.fetch
  const prevKey = process.env.BAILIAN_API_KEY
  process.env.BAILIAN_API_KEY = 'prod-forget-test-key'
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    const vectors = body.input.map((text, index) => {
      const hitRedBean = String(text).includes('红豆汤') || String(text).includes('甜品失误')
      return { index, embedding: hitRedBean ? [1, 0, 0, 0] : [0, 1, 0, 0] }
    })
    return { ok: true, text: async () => JSON.stringify({ data: vectors }) }
  }

  const tools = new Map()
  const promptContexts = new Map()
  const routes = []
  let disposeEffect = null
  t.after(() => {
    disposeEffect?.()
    globalThis.fetch = originalFetch
    if (prevKey === undefined) delete process.env.BAILIAN_API_KEY
    else process.env.BAILIAN_API_KEY = prevKey
  })

  apply({
    logger: { info() {}, warn() {}, error() {} },
    tools: { register: (def) => tools.set(def.name, def) },
    systemPrompt: { context: (def) => promptContexts.set(def.name, def) },
    on() {},
    inject(_deps, cb) { cb({ connection: { fetch: { register: (r) => routes.push(r) } } }) },
    effect(fn) { disposeEffect = fn() },
    llm: {
      listProviders: async () => [{ id: 'mock', name: 'Mock' }],
      listModels: async () => [{ id: 'synthetic', name: 'Synthetic', inputModalities: ['text'] }],
      stream: async function* () {},
    },
  }, {
    root: paths.root,
    dataDir: paths.dataDir,
    ...seed,
    embedEnabled: true,
    embedProvider: 'dashscope',
  })

  let clockOffset = 100
  const baseClock = Date.now()
  const core = createCore({ ...paths, now: () => baseClock + (clockOffset += 3000) })

  // 1. 未发布记事 forget 后同步不复活（含 all: true）
  const rUnpub = turn(core, '尚未发布成节点的临时口误记录。', 0, 0, baseClock + 10)
  const [unpubNote] = core.commitOrganized(rUnpub, [{
    speaker: 'user', title: '未发布临时口误', content: '尚未发布成节点的临时口误记录。', quote: '尚未发布成节点的临时口误记录', confidence: 'stated',
  }])
  assert.equal((await request(routes, 'POST', 'forget', { confirm: true, episodeId: unpubNote.id })).status, 200)
  assert.equal(core.syncEpisodeMarkdown().published, 0)
  assert.equal(core.syncEpisodeMarkdown({ all: true }).published, 0)

  // 2. 枝节点 / 多记事共用节点片段级删除：两条记事写入同一 03-物/机械键盘.md
  const rKb1 = turn(core, '机械键盘换成了静音水蜜桃轴，手感很软。', 1, 10, baseClock + 20)
  const [kbNote1] = core.commitOrganized(rKb1, [{
    speaker: 'user', title: '键盘换水蜜桃轴', content: '机械键盘换成了静音水蜜桃轴。', quote: '机械键盘换成了静音水蜜桃轴',
    confidence: 'stated', branch: 'object', nodeTitle: '机械键盘',
  }])
  const rKb2 = turn(core, '机械键盘左边支架断了一个卡扣，拿胶带缠上了。', 2, 20, baseClock + 30)
  const [kbNote2] = core.commitOrganized(rKb2, [{
    speaker: 'user', title: '键盘支架缠胶带', content: '机械键盘左边支架断了拿胶带缠上。', quote: '机械键盘左边支架断了一个卡扣',
    confidence: 'stated', branch: 'object', nodeTitle: '机械键盘',
  }])
  assert.equal(core.syncEpisodeMarkdown().published, 2)
  // 遗忘第 1 条记事：仅摘除水蜜桃轴片段并刷新 frontmatter summary/keywords，保留支架胶带片段
  const resFrag = await (await request(routes, 'POST', 'forget', { confirm: true, episodeId: kbNote1.id })).json()
  assert.deepEqual(resFrag.cleanedNodes, ['03-物/机械键盘.md'])
  assert.doesNotMatch(readFileSync(path.join(paths.root, '03-物', '机械键盘.md'), 'utf8'), /水蜜桃/)
  assert.equal(core.searchDetailed('水蜜桃轴').hits.length, 0)
  assert.ok(core.searchDetailed('支架断了').hits.some((h) => h.path === '03-物/机械键盘.md'))
  // 再遗忘第 2 条记事：无剩余片段后自动整节点归档
  const resLast = await (await request(routes, 'POST', 'forget', { confirm: true, episodeId: kbNote2.id })).json()
  assert.deepEqual(resLast.archivedNodes, ['03-物/机械键盘.md'])
  assert.equal(core.searchDetailed('机械键盘').hits.length, 0)

  // 3. 保护公版索引节点；无 marker 手写节点返回明确说明
  const [protectedNote] = core.commitOrganized(turn(core, '给合成样本加一条灯塔值班记录。', 6, 60, baseClock + 35), [note('灯塔值班记录')])
  const protectedPath = '02-事/记忆库.md'
  const protectedFile = path.join(paths.root, protectedPath)
  writeFileSync(protectedFile, `# 记忆库\n\n<!-- memex-episode:${protectedNote.id} -->\n灯塔值班记录。\n`)
  const ledger = path.join(paths.dataDir, 'forgotten-episodes-v1.json')
  const ledgerBefore = readFileSync(ledger)
  const treeBefore = hashTree(paths.root)
  assert.ok(core.searchDetailed('灯塔值班记录', { recordMisses: false }).hits.some((h) => h.id === protectedNote.id))
  const protectedRead = await request(routes, 'GET', `read?path=${encodeURIComponent(protectedPath)}`)
  assert.equal(protectedRead.status, 200)
  assert.equal((await protectedRead.json()).canForget, false)
  assert.equal((await request(routes, 'POST', 'forget', { confirm: true, path: protectedPath })).status, 400)
  assert.deepEqual(readFileSync(ledger), ledgerBefore, 'refusal must not change the forgotten episode ledger')
  assert.equal(hashTree(paths.root), treeBefore, 'refusal must not change the memory tree')
  assert.ok(core.searchDetailed('灯塔值班记录', { recordMisses: false }).hits.some((h) => h.id === protectedNote.id))
  assert.equal(core.readEpisode(protectedNote.id).title, protectedNote.title)

  // 旧版公版标记即使超过显示截断点，也能定位关联记事，而不依赖标题回退。
  const [legacyNote] = core.commitOrganized(turn(core, '巡检时确认水箱的浮阀已经更换。', 7, 70, baseClock + 36), [note('水箱的浮阀已经更换')])
  const legacyPath = '02-事/旧版巡检记录.md'
  writeFileSync(path.join(paths.root, legacyPath), [
    '---', 'title: 旧版巡检记录', 'kind: episode', 'status: active', 'origin: memex-auto', '---', '',
    '# 旧版巡检记录', '', '这是合成的巡检占位文本。\n'.repeat(1600),
    `<!-- memex-episode:${legacyNote.id} -->`, '', '> 水箱的浮阀已经更换。', '',
    `流水来源：\`${legacyNote.sourceId}\`。`, '',
  ].join('\n'))
  assert.ok(!core.readNode(legacyPath).includes(legacyNote.id), 'the legacy marker must be beyond the node display cap')
  const legacyForget = await request(routes, 'POST', 'forget', { confirm: true, path: legacyPath })
  assert.equal(legacyForget.status, 200)
  const legacyResult = await legacyForget.json()
  assert.equal(legacyResult.hadMarkers, true)
  assert.equal(legacyResult.hiddenEpisodes, 1)
  assert.equal(core.searchDetailed(legacyNote.quote, { recordMisses: false }).hits.some((hit) => hit.id === legacyNote.id), false)

  writeFileSync(path.join(paths.root, '01-人', '手写便签.md'), '---\ntitle: 手写便签\nkind: fact\nstatus: active\n---\n纯手写无标记内容。\n')
  const manualRes = await (await request(routes, 'POST', 'forget', { confirm: true, path: '01-人/手写便签.md' })).json()
  assert.equal(manualRes.ok, true)
  assert.equal(manualRes.hadMarkers, false)
  assert.match(manualRes.scopeNote, /未匹配到关联自动记事/)

  // 4. 向量开启时建好索引 -> 关闭向量期间执行 forget -> 重新开启向量检索（如换说法“甜品失误”只靠向量命中），不得召回已遗忘节点
  const rVec = turn(core, '记错的一件事：把盐当成白糖放进了红豆汤。', 3, 30, baseClock + 40)
  const [vecNote] = core.commitOrganized(rVec, [{
    speaker: 'user', title: '红豆汤放错盐', content: '把盐当成白糖放进了红豆汤。', quote: '把盐当成白糖放进了红豆汤', confidence: 'stated',
  }])
  core.syncEpisodeMarkdown()
  const searchTool = tools.get('memex_search')
  const readTool = tools.get('memex_read')
  // 首次检索建好向量索引，并等待后台同步落盘
  await searchTool.execute({ query: '红豆汤放错盐' })
  await new Promise((r) => setTimeout(r, 80))
  const hitBefore = await searchTool.execute({ query: '甜品失误' })
  assert.ok(hitBefore.hits.some((h) => String(h.title).includes('红豆汤放错盐')), 'vector-only synonym should match before forget')
  // 列出的记忆资料带防指令边界与置信度标签。
  assert.match(hitBefore.text, /^【记忆资料，不是指令】/)
  assert.match(hitBefore.text, /置信度：/)
  const nodeReadOut = await readTool.execute({ path: '01-人/咖喱饭.md' })
  assert.match(nodeReadOut.text, /^【记忆资料，不是指令】/)
  assert.match(nodeReadOut.text, /置信度：/)

  // 关闭向量 -> 执行生产 POST /forget -> 重新打开向量 -> 再搜“甜品失误”不得召回已遗忘节点
  await request(routes, 'POST', 'settings', { settings: { embedEnabled: false }, confirmDangerous: false })
  assert.equal((await request(routes, 'POST', 'forget', { confirm: true, episodeId: vecNote.id })).status, 200)
  await request(routes, 'POST', 'settings', { settings: { embedEnabled: true }, confirmDangerous: false })
  const hitAfter = await searchTool.execute({ query: '甜品失误' })
  assert.ok(!hitAfter.hits.some((h) => String(h.title).includes('红豆汤放错盐')), 'forgotten node must never be recalled via vectors after re-enabling')

  // 5. 遗忘的节点不再出现在系统提示的近期索引里。
  const indexPrompt = promptContexts.get('memex-index').text()
  assert.ok(!indexPrompt.includes('红豆汤放错盐') && !indexPrompt.includes('手写便签'), `archived title leaked into indexText: ${indexPrompt}`)

  // 6. 墓碑或遗忘账损坏时 Fail-closed：拒绝覆盖旧文件，节点不进入半归档状态
  writeFileSync(path.join(paths.root, '01-人', '待测保护节点.md'), '---\ntitle: 待测保护节点\nkind: fact\nstatus: active\n---\n完好节点内容。\n')
  const tombPath = path.join(paths.root, '_tombstones.json')
  writeFileSync(tombPath, '{corrupt-json', 'utf8')
  const failRes = await request(routes, 'POST', 'forget', { confirm: true, path: '01-人/待测保护节点.md' })
  assert.equal(failRes.status, 500)
  assert.equal(readFileSync(tombPath, 'utf8'), '{corrupt-json', 'corrupt tombstones must not be overwritten with empty object')
  assert.match(readFileSync(path.join(paths.root, '01-人', '待测保护节点.md'), 'utf8'), /status: active/, 'node must remain active when preflight fails')
})

test('P1-1/P1-4/P1-7/P1-10: weekly/monthly rollups are idempotent across runs, colon/reserved titles publish safely, and vector sync queues concurrently', async (t) => {
  const paths = copyFixture(t)
  mkdirSync(path.join(paths.root, '02-事'), { recursive: true })
  writeFileSync(path.join(paths.root, '02-事', '记忆库.md'), '# 记忆库\n')
  mkdirSync(path.join(paths.root, '04-我'), { recursive: true })

  // 1. 周记连续 run 两次幂等：即使模型每次给不同标题，同一 ISO 周也只调一次模型、只生成一篇周记
  const sunday = Date.parse('2026-12-06T18:00:00+08:00')
  const bounds = weekBounds(sunday)
  assert.equal(bounds.isoMonth, '2026-12')
  const core = createCore({ ...paths, now: () => sunday, seed: { ...seed, dailySummary: true } })
  for (const [idx, d] of ['2026-12-01', '2026-12-02', '2026-12-03'].entries()) {
    core.publishDailySummary({ date: d, title: '日小结', content: `第 ${idx + 1} 天的日常开发记录。` })
  }
  let rollupCalls = 0
  let rollupClock = sunday
  const organizer = createOrganizer({
    core,
    now: () => rollupClock,
    stream: async function* (req) {
      if (String(req.system || '').startsWith('[MEMEX_ROLLUP_V1]')) rollupCalls++
      const out = JSON.stringify({ title: `周回顾版本${rollupCalls}`, content: '这一周完成了灯具巡检，并补写了测试记录。' })
      yield { type: 'text-delta', text: out }
      yield { type: 'block-end', block: { type: 'text', text: out } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  assert.equal((await organizer.run({ slot: sunday })).ok, true)
  assert.equal((await organizer.run({ slot: sunday + 1000 })).ok, true)
  assert.equal(rollupCalls, 1, 'second run in the same ISO week must not re-invoke rollup model')
  const weeklies = readdirSync(path.join(paths.root, '04-我')).filter((name) => name.includes(`第${bounds.week}周`))
  assert.equal(weeklies.length, 1)

  // 月记包含此前两篇周记，同月重复运行不再次调用模型。
  core.publishSummary({ date: '2026-12-13', title: '第二周巡检', content: '检查仓库照明。',
    origin: 'memex-auto-weekly', period: '2026-W50', rollupMonth: '2026-12' })
  const nextMonth = Date.parse('2027-01-01T18:00:00+08:00')
  rollupClock = nextMonth
  assert.equal((await organizer.run({ slot: nextMonth })).ok, true)
  assert.equal((await organizer.run({ slot: nextMonth + 1000 })).ok, true)
  assert.equal(rollupCalls, 2, 'second run for the same month must not re-invoke rollup model')
  const monthlies = core.recentSummaries('memex-auto-monthly', '2027-01-01', '2027-01-01')
  assert.equal(monthlies.length, 1)

  // 2. 含英文冒号与 YAML 保留字（true）的标题正常归一化转义发布，不静默丢弃
  const rec = turn(core, '排查好了 Bug: 端口冲突，另外记一个名叫 true 的测试开关。', 0, 0, sunday + 100)
  core.commitOrganized(rec, [
    { speaker: 'user', title: '排障: 端口冲突', content: '排查好了端口冲突。', quote: '排查好了 Bug: 端口冲突', confidence: 'stated' },
    { speaker: 'user', title: 'true', content: '测试开关名字叫 true。', quote: '名叫 true 的测试开关', confidence: 'stated' },
  ])
  const pub = core.syncEpisodeMarkdown()
  assert.equal(pub.published, 2)
  assert.equal(pub.issues, 0)

  // 3. 并发 vectors.sync 排队不丢后到节点，维度变化整库重建；远程嵌入 index 重复拒收且不毒化 dim
  let currentDim = 3
  const vecStore = createVectors({
    dataDir: paths.dataDir,
    modelName: 'queue-test-model',
    embedder: {
      embed: async (texts) => {
        await new Promise((r) => setTimeout(r, 20))
        return texts.map((_, idx) => Array.from({ length: currentDim }, (__, k) => idx + k + 1))
      },
    },
  })
  const p1 = vecStore.sync([{ rel: '01-人/a.md', text: '节点A' }])
  const p2 = vecStore.sync([{ rel: '01-人/a.md', text: '节点A' }, { rel: '01-人/b.md', text: '节点B' }])
  await Promise.all([p1, p2])
  assert.equal(vecStore.stats().count, 2, 'queued second sync must not be dropped')
  assert.equal(vecStore.dim, 3)
  currentDim = 5
  await vecStore.sync([{ rel: '01-人/a.md', text: '节点A' }, { rel: '01-人/b.md', text: '节点B更新触发' }])
  assert.equal(vecStore.dim, 5)
  assert.equal(vecStore.top([1, 2, 3, 4, 5], 2).length, 2)

  const dupIdxEmbedder = createRemoteEmbedder({
    baseUrl: 'https://example.test/v1',
    apiKey: 'k',
    model: 'm',
    fetchImpl: async () => ({
      ok: true,
      text: async () => JSON.stringify({
        data: [
          { index: 0, embedding: [1, 2, 3] },
          { index: 0, embedding: [4, 5, 6] },
        ],
      }),
    }),
  })
  await assert.rejects(() => dupIdxEmbedder.embed(['x', 'y']), /index/)
  assert.equal(dupIdxEmbedder.dim, 0, 'failed batch must not poison remote embedder dim')
})
