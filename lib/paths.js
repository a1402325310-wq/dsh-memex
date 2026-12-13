import {
  closeSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync,
  renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'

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

export function atomicWrite(file, data) {
  checkedPath(file, { missing: true, kind: 'file' })
  privateDirectory(path.dirname(file))
  const temp = `${file}.${randomUUID()}.tmp`
  let fd
  let ownsTemp = false
  try {
    fd = openSync(temp, 'wx', 0o600)
    ownsTemp = true
    writeFileSync(fd, data, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temp, file)
    ownsTemp = false
  } finally {
    if (fd !== undefined) closeSync(fd)
    if (ownsTemp) unlinkSync(temp)
  }
}
