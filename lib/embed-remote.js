/** 远程嵌入：走阿里云百炼（OpenAI 兼容 /embeddings），不在本机跑模型。 */
const MAX_ROWS = 256
const MAX_DIM = 8192
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024

/** 读到上限就停并主动 cancel 流：覆盖所有读取路径，远端返回超大响应体时不会把内存吃光。 */
async function readBoundedJson(response, limit = MAX_RESPONSE_BYTES) {
  if (response.body && typeof response.body.getReader === 'function') {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const reader = response.body.getReader()
    let total = 0
    let text = ''
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > limit) {
          await reader.cancel('response too large').catch(() => {})
          throw new Error('嵌入接口返回体过大')
        }
        text += decoder.decode(value, { stream: true })
      }
      text += decoder.decode()
    } finally { reader.releaseLock?.() }
    try { return JSON.parse(text) } catch { throw new Error('嵌入接口返回的不是 JSON') }
  }
  if (typeof response.text === 'function') {
    const raw = await response.text()
    if (Buffer.byteLength(raw, 'utf8') > limit) throw new Error('嵌入接口返回体过大')
    try { return JSON.parse(raw) } catch { throw new Error('嵌入接口返回的不是 JSON') }
  }
  if (typeof response.json === 'function') {
    const parsed = await response.json()
    if (Buffer.byteLength(JSON.stringify(parsed ?? null), 'utf8') > limit) throw new Error('嵌入接口返回体过大')
    return parsed
  }
  throw new Error('嵌入接口返回体不可读')
}

export function createRemoteEmbedder({ baseUrl, apiKey, model, fetchImpl = fetch, batchSize = 10, timeoutMs = 30000 }) {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) throw new Error('缺少嵌入接口地址')
  let parsedUrl
  try { parsedUrl = new URL(baseUrl) } catch { throw new Error('嵌入接口地址不是合法 URL') }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsedUrl.hostname)
  if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && loopback)) throw new Error('嵌入接口必须是 https（本机可用 http）')
  if (parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash) {
    throw new Error('嵌入接口地址不得包含凭据、查询参数或锚点')
  }
  if (typeof apiKey !== 'string' || !apiKey.trim()) throw new Error('缺少嵌入 API key')
  const url = `${baseUrl.replace(/\/+$/u, '')}/embeddings`
  const size = Math.max(1, Math.min(25, Number(batchSize) || 10))
  let dim = 0
  let requests = 0

  async function embed(texts, signal) {
    if (!Array.isArray(texts) || !texts.length) return []
    const out = []
    let candidateDim = dim
    for (let start = 0; start < texts.length; start += size) {
      const slice = texts.slice(start, start + size).map((text) => String(text ?? '').slice(0, 8000))
      const timeout = AbortSignal.timeout(timeoutMs)
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model, input: slice, encoding_format: 'float' }),
        // 跨源重定向会把 Authorization 和语料一起带到别的主机。
        redirect: 'error',
        signal: combined,
      })
      requests++
      if (!response.ok) throw new Error(`嵌入接口 HTTP ${response.status}`)
      const data = await readBoundedJson(response, MAX_RESPONSE_BYTES)
      const rows = Array.isArray(data?.data) ? [...data.data] : []
      if (rows.length > MAX_ROWS) throw new Error('嵌入接口返回条数超出上限')
      if (rows.length !== slice.length) throw new Error('嵌入接口返回条数不对')

      // 严格校验 index 集合在 0..slice.length-1 内唯一且完整，先全批验证维度与数值有限性再提交实例 dim。
      const ordered = new Array(slice.length)
      const seenIndices = new Set()
      let batchDim = candidateDim
      for (const row of rows) {
        const idx = row?.index
        if (!Number.isInteger(idx) || idx < 0 || idx >= slice.length || seenIndices.has(idx)) {
          throw new Error('嵌入接口返回的 index 序号无效或重复')
        }
        seenIndices.add(idx)
        const vector = row?.embedding
        if (!Array.isArray(vector) || !vector.length) throw new Error('嵌入接口返回空向量')
        if (vector.length > MAX_DIM || (batchDim && vector.length !== batchDim)) {
          throw new Error('嵌入接口返回的维度不一致')
        }
        if (!vector.every((value) => typeof value === 'number' && Number.isFinite(value))) {
          throw new Error('嵌入接口返回了非有限数值')
        }
        batchDim = vector.length
        ordered[idx] = vector
      }
      candidateDim = batchDim
      out.push(...ordered)
    }
    if (candidateDim) dim = candidateDim
    return out
  }

  return { embed, stop() {}, get dim() { return dim }, get info() { return { provider: 'dashscope', model, requests } } }
}