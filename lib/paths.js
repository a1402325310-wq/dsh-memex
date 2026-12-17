import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync,
  renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'

const NOFOLLOW = constants.O_NOFOLLOW || 0

export function contains(base, file) {
  const relative = path.relative(base, file)
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
}

// Reject links at every component, including Windows junctions. A missing suffix
// can be created only after its existing ancestors pass the check.
export function checkedPath(file, { missing = false, kind } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('需要显式指定绝对路径')
  if (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(file)) throw new Error('仅支持本机磁盘绝对路径')
  const full = path.resolve(file)
  const root = path.parse(full).root
  let current = root
  const parts = path.relative(root, full).split(path.sep).filter(Boolean)
  for (let i = 0; i < parts.length; i++) {
    if (process.platform === 'win32' && /[:. ]$|:/.test(parts[i])) throw new Error('路径包含 Windows 不支持的别名')
    current = path.join(current, parts[i])
    let stat
    try { stat = lstatSync(current) } catch (error) {
      if (missing && error.code === 'ENOENT') return full
      throw error
    }
    if (stat.isSymbolicLink()) throw new Error('记忆库路径不能经过符号链接或联接点')
    if (i < parts.length - 1 ? !stat.isDirectory() : kind === 'file' && !stat.isFile() || kind === 'dir' && !stat.isDirectory()) {
      throw new Error('记忆库路径类型不符')
    }
  }
  if (path.relative(full, realpathSync.native(full)) !== '') throw new Error('记忆库路径解析到了其他位置')
  return full
}

export function instancePaths(root, dataDir) {
  const memory = checkedPath(root, { kind: 'dir' })
  const data = checkedPath(dataDir, { missing: true, kind: 'dir' })
  if (contains(memory, data) || contains(data, memory)) throw new Error('记忆库目录与插件数据目录须分开')
  return { memory, data }
}

export function privateDirectory(dir) {
  checkedPath(dir, { missing: true, kind: 'dir' })
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  checkedPath(dir, { kind: 'dir' })
}

// Re-check the full chain immediately before opening, because a path that passed
// checkedPath once can be swapped for a link later. `missing` lets append create
// the file, but every existing ancestor is still walked.
function safeOpenTarget(file, { missing = true } = {}) {
  checkedPath(file, { missing, kind: 'file' })
  // A hard link would let an append reach a file this plugin does not own: nlink
  // above 1 means another name exists for the same inode.
  let pre = { exists: false, ino: 0, dev: 0 }
  try {
    const stat = lstatSync(file)
    if (stat.isSymbolicLink()) throw new Error('记忆库路径不能经过符号链接或联接点')
    if (!stat.isFile()) throw new Error('记忆库路径类型不符')
    if (stat.nlink > 1) throw new Error('文件存在多个硬链接，拒绝写入')
    pre = { exists: true, ino: stat.ino, dev: stat.dev }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  privateDirectory(path.dirname(file))
  // Creating the parent may have raced; walk the chain again after it exists.
  checkedPath(file, { missing: true, kind: 'file' })
  return pre
}

function verifyOpenedFd(fd, pre) {
  const post = fstatSync(fd)
  if (!post.isFile()) throw new Error('打开的目标不是普通文件，拒绝写入')
  if (post.nlink > 1) throw new Error('文件存在多个硬链接，拒绝写入')
  if (pre?.exists && pre.ino && post.ino && (pre.ino !== post.ino || pre.dev !== post.dev)) {
    throw new Error('目标文件在打开过程中发生变更，拒绝写入')
  }
}

/** Append one UTF-8 chunk after re-validating the path chain and verifying the opened descriptor. */
export function safeAppend(file, data) {
  const pre = safeOpenTarget(file)
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | NOFOLLOW
  const fd = openSync(file, flags, 0o600)
  try {
    verifyOpenedFd(fd, pre)
    writeFileSync(fd, data, 'utf8')
    fsyncSync(fd)
  } finally { closeSync(fd) }
}

/** Replace a whole file atomically after the same checks safeAppend performs. */
export function safeWrite(file, data) {
  safeOpenTarget(file)
  atomicWrite(file, data)
}

export function atomicWrite(file, data, { sync = true } = {}) {
  safeOpenTarget(file)
  const temp = `${file}.${randomUUID()}.tmp`
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW
  let fd
  let ownsTemp = false
  try {
    fd = openSync(temp, flags, 0o600)
    ownsTemp = true
    verifyOpenedFd(fd, null)
    writeFileSync(fd, data, 'utf8')
    if (sync) fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    safeOpenTarget(file)
    renameSync(temp, file)
    ownsTemp = false
  } finally {
    if (fd !== undefined) closeSync(fd)
    if (ownsTemp) { try { unlinkSync(temp) } catch {} }
  }
}
