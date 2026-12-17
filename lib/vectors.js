import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { atomicWrite } from './paths.js'

function readOptional(file) {
  try { return readFileSync(file, 'utf8') } catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

const STORE_VERSION = 1
const MAX_DIM = 8192

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const hashText = (text) => createHash('sha256').update(text).digest('hex').slice(0, 32)
const toBase64 = (vec) => Buffer.from(Float32Array.from(vec).buffer).toString('base64')

function validBase64Vector(b64, dim) {
  if (typeof b64 !== 'string' || !b64 || !Number.isInteger(dim) || dim <= 0 || dim > MAX_DIM) return false
  const buf = Buffer.from(b64, 'base64')
  if (buf.length !== dim * 4) return false
  for (let i = 0; i < dim; i++) {
    if (!Number.isFinite(buf.readFloatLE(i * 4))) return false
  }
  return true
}

function decodeUnitVector(b64, dim) {
  const buf = Buffer.from(b64, 'base64')
  const count = Math.min(dim, Math.floor(buf.length / 4))
  const unit = new Float32Array(dim)
  let normSq = 0
  for (let i = 0; i < count; i++) {
    const x = buf.readFloatLE(i * 4)
    unit[i] = x
    normSq += x * x
  }
  if (normSq > 0) {
    const inv = 1 / Math.sqrt(normSq)
    for (let i = 0; i < count; i++) unit[i] *= inv
  }
  return { b64, unit, nonZero: normSq > 0 }
}

function validateBatchVectors(vectors, expectedCount) {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new Error('嵌入返回条数与请求不符')
  }
  let batchDim = 0
  for (const vec of vectors) {
    if (!Array.isArray(vec) || !vec.length || vec.length > MAX_DIM) {
      throw new Error('嵌入返回向量维度无效')
    }
    if (!batchDim) batchDim = vec.length
    else if (vec.length !== batchDim) throw new Error('嵌入返回批内向量维度不一致')
    for (const v of vec) {
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error('嵌入返回了非有限数值')
    }
  }
  return batchDim
}

/** 节点向量库：按内容哈希增量维护，落盘一份 vectors.json；支持并发串行排队、reset 互斥与维度变更整库重建。 */
export function createVectors({ dataDir, embedder, modelName }) {
  const file = path.join(dataDir, 'vectors.json')
  let store = { version: STORE_VERSION, model: modelName, dim: 0, items: {} }
  const decoded = new Map()
  let loaded = false
  let pendingJobs = 0
  let opChain = Promise.resolve()
  let generation = 0
  let lastError = null
  let lastSyncAt = null

  function load() {
    if (loaded) return
    loaded = true
    const text = readOptional(file)
    if (!text) return
    try {
      const parsed = JSON.parse(text)
      if (!isObject(parsed) || parsed.version !== STORE_VERSION || parsed.model !== modelName ||
          !Number.isInteger(parsed.dim) || parsed.dim < 0 || parsed.dim > MAX_DIM || !isObject(parsed.items)) {
        return
      }
      const cleanItems = {}
      for (const [rel, entry] of Object.entries(parsed.items)) {
        if (!rel || !isObject(entry) || typeof entry.h !== 'string') continue
        if (parsed.dim === 0 || !validBase64Vector(entry.v, parsed.dim)) continue
        cleanItems[rel] = { h: entry.h, v: entry.v }
      }
      const hasItems = Object.keys(cleanItems).length > 0
      store = { version: STORE_VERSION, model: modelName, dim: hasItems ? parsed.dim : 0, items: cleanItems }
    } catch { /* 坏文件就当空库，下次重建 */ }
  }

  function save() {
    atomicWrite(file, `${JSON.stringify(store)}\n`)
  }

  function stats() {
    load()
    return { model: store.model, dim: store.dim, count: Object.keys(store.items).length, lastSyncAt, lastError, syncing: pendingJobs > 0 }
  }

  /** 即时同步剔除不在活跃节点集中的旧向量（如已遗忘/已归档节点），不调嵌入模型。 */
  function prune(activeSet) {
    load()
    if (!(activeSet instanceof Set)) return 0
    let removed = 0
    for (const rel of Object.keys(store.items)) {
      if (!activeSet.has(rel)) {
        delete store.items[rel]
        decoded.delete(rel)
        removed++
      }
    }
    if (removed) {
      if (!Object.keys(store.items).length) store.dim = 0
      save()
      lastSyncAt = new Date().toISOString()
    }
    return removed
  }

  async function executeSync(nodes, myGen) {
    load()
    if (myGen !== generation) return { added: 0, removed: 0, total: Object.keys(store.items).length }
    const list = Array.isArray(nodes) ? nodes : []
    const live = new Set(list.map((node) => node.rel))
    let removed = 0
    for (const rel of Object.keys(store.items)) {
      if (!live.has(rel)) {
        delete store.items[rel]
        decoded.delete(rel)
        removed++
      }
    }
    if (removed && !Object.keys(store.items).length) store.dim = 0
    const computeTodo = () => {
      const out = []
      for (const node of list) {
        const h = hashText(node.text)
        const hit = store.items[node.rel]
        if (!hit || hit.h !== h) out.push({ ...node, h })
      }
      return out
    }
    let todo = computeTodo()
    if (!todo.length) {
      if (removed) save()
      lastError = null
      lastSyncAt = new Date().toISOString()
      return { added: 0, removed, total: Object.keys(store.items).length }
    }
    if (removed) save()

    let added = 0
    let rebuiltForDimChange = false
    for (let i = 0; i < todo.length; i += 24) {
      if (myGen !== generation) break
      const batch = todo.slice(i, i + 24)
      const vectors = await embedder.embed(batch.map((node) => node.text))
      if (myGen !== generation) break
      const batchDim = validateBatchVectors(vectors, batch.length)
      if (store.dim && store.dim !== batchDim) {
        // 维度变化：整库清空按新维度从头构建，绝不混算不同维度向量。
        store = { version: STORE_VERSION, model: modelName, dim: batchDim, items: {} }
        decoded.clear()
        added = 0
        if (!rebuiltForDimChange) {
          rebuiltForDimChange = true
          todo = computeTodo()
          i = -24
          continue
        }
      }
      store.dim = batchDim
      store.model = modelName
      batch.forEach((node, index) => {
        const vec = vectors[index]
        const b64 = toBase64(vec)
        store.items[node.rel] = { h: node.h, v: b64 }
        decoded.set(node.rel, decodeUnitVector(b64, batchDim))
        added++
      })
      // 每完成并通过全批校验后立即原子落盘，后续批次失败时保留已完成成果且不留半截脏状态。
      save()
    }
    lastError = null
    lastSyncAt = new Date().toISOString()
    return { added, removed, total: Object.keys(store.items).length }
  }

  /** 把一批节点（{rel,text}）补齐向量；并发调用串行排队执行，不丢弃后到的增量请求。 */
  function sync(nodes) {
    const myGen = generation
    pendingJobs++
    const task = opChain
      .catch(() => {})
      .then(() => executeSync(nodes, myGen))
      .catch((error) => {
        lastError = String(error?.message || error).slice(0, 300)
        lastSyncAt = new Date().toISOString()
        return { added: 0, total: Object.keys(store.items).length, error: lastError }
      })
      .finally(() => { pendingJobs = Math.max(0, pendingJobs - 1) })
    opChain = task
    return task
  }

  /** 按余弦相似度取前 k。存储向量预归一化缓存在内存 Float32Array 中，查询时算真余弦。 */
  function top(queryVec, k = 8) {
    load()
    const dim = store.dim
    const entries = Object.entries(store.items)
    if (!dim || !entries.length || !Array.isArray(queryVec) || queryVec.length !== dim) return []
    let qnorm = 0
    for (let i = 0; i < dim; i++) {
      const qv = queryVec[i]
      if (typeof qv !== 'number' || !Number.isFinite(qv)) return []
      qnorm += qv * qv
    }
    qnorm = Math.sqrt(qnorm)
    const out = []
    for (const [rel, item] of entries) {
      if (!qnorm) { out.push([rel, 0]); continue }
      let cached = decoded.get(rel)
      if (!cached || cached.b64 !== item.v || cached.unit.length !== dim) {
        cached = decodeUnitVector(item.v, dim)
        decoded.set(rel, cached)
      }
      if (!cached.nonZero) { out.push([rel, 0]); continue }
      const unit = cached.unit
      let dot = 0
      for (let i = 0; i < dim; i++) dot += queryVec[i] * unit[i]
      out.push([rel, dot / qnorm])
    }
    out.sort((a, b) => b[1] - a[1])
    return out.slice(0, k)
  }

  function reset() {
    load()
    generation++
    store = { version: STORE_VERSION, model: modelName, dim: 0, items: {} }
    decoded.clear()
    save()
    lastError = null
    lastSyncAt = null
  }

  return { sync, prune, top, stats, reset, file, get dim() { return store.dim } }
}