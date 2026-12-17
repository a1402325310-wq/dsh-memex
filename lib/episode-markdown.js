import { readFileSync, linkSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomicWrite, checkedPath, privateDirectory } from './paths.js'

const BRANCHES = Object.freeze({ person: '01-人', object: '03-物', self: '04-我', said: '05-话', meme: '06-梗', skill: '07-技能' })
export function episodeBranch(value) {
  return typeof value === 'string' && Object.hasOwn(BRANCHES, value) ? BRANCHES[value] : null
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
