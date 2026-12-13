import { readFileSync, linkSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomicWrite, checkedPath, privateDirectory } from './paths.js'

export const EPISODE_DIRECTORY = '02-事/自动记事'
const BRANCHES = Object.freeze({ person: '01-人', object: '03-物', self: '04-我', said: '05-话', meme: '06-梗', skill: '07-技能' })
export function episodeBranch(value) {
  return typeof value === 'string' && Object.hasOwn(BRANCHES, value) ? BRANCHES[value] : null
}
const idPattern = /^[a-f0-9]{64}$/
const dayPattern = /^\d{4}-\d{2}-\d{2}$/
const oneLine = (s) => String(s).replace(/[\r\n\t]+/g, ' ').trim()
const plain = (s) => String(s).replace(/[\\`*_{}\[\]<>!|#~&]/g, '\\$&')
const paragraph = (s) => String(s).replace(/\r\n?/g, '\n').split('\n').map((line) => `> ${plain(line)}`).join('\n')

export function renderEpisodeBatch(batch, branch) {
  if (!idPattern.test(batch.sourceId) || !Array.isArray(batch.items)) throw new TypeError('记事批次无效')
  if (branch !== undefined && !Object.values(BRANCHES).includes(branch)) throw new TypeError('归枝无效')
  const items = branch === undefined ? batch.items : batch.items.filter((item) => episodeBranch(item.branch) === branch)
  if (items.length === 0) return null
  const date = items[0].date
  if (!dayPattern.test(date) || batch.items.some((item) => item.date !== date || item.sourceId !== batch.sourceId || !idPattern.test(item.id))) {
    throw new TypeError('记事日期或来源无效')
  }
  const output = [`# ${date} · 自动记事`, '', `流水来源：\`${batch.sourceId}\``, '']
  for (const item of items) {
    output.push(`## ${plain(oneLine(item.title))}`, '', paragraph(item.content), '',
      `原话（${item.speaker === 'user' ? '用户' : '助手'}）：`, '', paragraph(item.quote), '', `记事 ID：\`${item.id}\``, '')
  }
  // .markdown is a readable projection, not a hand-written .md graph node.
  const directory = branch === undefined ? EPISODE_DIRECTORY : `${branch}/自动归枝`
  return { relative: `${directory}/${date} ${batch.sourceId}.markdown`, text: output.join('\n') }
}

export function writeEpisodeMarkdown(root, batch, branch) {
  const rendered = renderEpisodeBatch(batch, branch)
  if (!rendered) return 'empty'
  return publishNewFile(path.join(root, ...rendered.relative.split('/')), rendered.text)
}

export function publishNewFile(file, text) {
  const bytes = Buffer.from(text, 'utf8')
  function existing() {
    try {
      if (!readFileSync(checkedPath(file, { kind: 'file' })).equals(bytes)) throw new Error('已有同名记事文件，内容不同；原文件未改动')
      return true
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return false
    }
  }
  if (existing()) return 'unchanged'
  privateDirectory(path.dirname(file))
  const temp = path.join(path.dirname(file), `.${randomUUID()}.tmp`)
  atomicWrite(temp, bytes)
  try {
    try { linkSync(temp, file) }
    catch (error) { if (error.code === 'EEXIST' && existing()) return 'unchanged'; throw error }
    return 'created'
  } finally { unlinkSync(checkedPath(temp, { kind: 'file' })) }
}
