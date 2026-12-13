import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { atomicWrite } from './paths.js'

function readOptional(file) {
  try { return readFileSync(file, 'utf8') } catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

const STORE_VERSION = 1

const hashText = (text) => createHash('sha256').update(text).digest('hex').slice(0, 32)
const toBase64 = (vec) => Buffer.from(Float32Array.from(vec).buffer).toString('base64')
const fromBase64 = (b64) => {
  const buf = Buffer.from(b64, 'base64')
  const out = new Array(buf.length / 4)
  for (let i = 0; i < out.length; i++) out[i] = buf.readFloatLE(i * 4)
  return out
}

/** 节点向量库：按内容哈希增量维护，落盘一份 vectors.json。 */
export function createVectors({ dataDir, embedder, modelName }) {
  const file = path.join(dataDir, 'vectors.json')
  let store = { version: STORE_VERSION, model: modelName, dim: 0, items: {} }
  let loaded = false
  let syncing = null
  let lastError = null
  let lastSyncAt = null

  function load() {
    if (loaded) return
    loaded = true
    const text = readOptional(file)
    if (!text) return
    try {
      const parsed = JSON.parse(text)
      // 换了模型（本地 qwen → 百炼接口等）时向量不可比，整库重建。
      if (parsed && parsed.version === STORE_VERSION && parsed.items && parsed.model === modelName) store = parsed
    } catch { /* 坏文件就当空库，下次重建 */ }
  }

  function save() {
    atomicWrite(file, `${JSON.stringify(store)}\n`)
  }

  function stats() {
    load()
    return { model: store.model, dim: store.dim, count: Object.keys(store.items).length, lastSyncAt, lastError, syncing: Boolean(syncing) }
  }

  /** 把一批节点（{rel,text}）补齐向量；只算新的和内容变了的。 */
  async function sync(nodes) {
    if (syncing) return syncing
    syncing = (async () => {
      load()
      const todo = []
      for (const node of nodes) {
        const h = hashText(node.text)
        const hit = store.items[node.rel]
        if (!hit || hit.h !== h) todo.push({ ...node, h })
      }
      if (!todo.length) return { added: 0, total: Object.keys(store.items).length }
      const live = new Set(nodes.map((node) => node.rel))
      for (const rel of Object.keys(store.items)) if (!live.has(rel)) delete store.items[rel]
      let added = 0
      for (let i = 0; i < todo.length; i += 24) {
        const batch = todo.slice(i, i + 24)
        const vectors = await embedder.embed(batch.map((node) => node.text))
        batch.forEach((node, index) => {
          const vec = vectors[index]
          if (!Array.isArray(vec) || !vec.length) return
          store.dim = vec.length
          store.items[node.rel] = { h: node.h, v: toBase64(vec) }
          added++
        })
      }
      store.model = modelName
      save()
      lastError = null
      lastSyncAt = new Date().toISOString()
      return { added, total: Object.keys(store.items).length }
    })().catch((error) => {
      lastError = String(error?.message || error).slice(0, 300)
      lastSyncAt = new Date().toISOString()
      return { added: 0, total: Object.keys(store.items).length, error: lastError }
    }).finally(() => { syncing = null })
    return syncing
  }

  /** 按余弦相似度取前 k。存储向量和查询向量都不保证归一化，这里算真余弦。 */
  function top(queryVec, k = 8) {
    load()
    if (!store.dim || !Object.keys(store.items).length) return []
    let qnorm = 0
    for (let i = 0; i < store.dim; i++) qnorm += queryVec[i] * queryVec[i]
    qnorm = Math.sqrt(qnorm) || 1
    const out = []
    for (const [rel, item] of Object.entries(store.items)) {
      const vec = fromBase64(item.v)
      let dot = 0
      let vnorm = 0
      for (let i = 0; i < store.dim; i++) {
        const x = vec[i]
        dot += queryVec[i] * x
        vnorm += x * x
      }
      const sim = vnorm > 0 ? dot / (qnorm * Math.sqrt(vnorm)) : 0
      out.push([rel, sim])
    }
    out.sort((a, b) => b[1] - a[1])
    return out.slice(0, k)
  }

  function reset() {
    load()
    store = { version: STORE_VERSION, model: modelName, dim: 0, items: {} }
    save()
    lastError = null
    lastSyncAt = null
  }

  return { sync, top, stats, reset, file, get dim() { return store.dim } }
}