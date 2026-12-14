/** 远程嵌入：走阿里云百炼（OpenAI 兼容 /embeddings），不在本机跑模型。 */
const MAX_ROWS = 256
const MAX_DIM = 8192

/** 读到上限就停：远端返回超大 JSON 时不必先把整个响应体读进内存。 */
async function readBoundedText(response, limit) {
  // 注入的 fetch 可能不是标准 Response，没有可读流时退回 text()。
  if (!response.body) return typeof response.text === 'function' ? await response.text() : ''
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const reader = response.body.getReader()
  let total = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > limit) throw new Error('嵌入接口返回体过大')
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
  } finally { reader.releaseLock?.() }
  return text
}

export function createRemoteEmbedder({ baseUrl, apiKey, model, fetchImpl = fetch, batchSize = 10, timeoutMs = 30000 }) {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) throw new Error('缺少嵌入接口地址')
  let parsedUrl
  try { parsedUrl = new URL(baseUrl) } catch { throw new Error('嵌入接口地址不是合法 URL') }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsedUrl.hostname)
  if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && loopback)) throw new Error('嵌入接口必须是 https（本机可用 http）')
  if (typeof apiKey !== 'string' || !apiKey.trim()) throw new Error('缺少嵌入 API key')
  const url = `${baseUrl.replace(/\/+$/u, '')}/embeddings`
  const size = Math.max(1, Math.min(25, Number(batchSize) || 10))
  let dim = 0
  let requests = 0

  async function embed(texts, signal) {
    if (!Array.isArray(texts) || !texts.length) return []
    const out = []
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
      // 响应体限长读取：远端异常大的 JSON 会把内存吃光。
      // 注入的 fetch 可能直接给 json()，两种都支持。
      let data
      if (response.body && typeof response.body.getReader === 'function') {
        const raw = await readBoundedText(response, 16 * 1024 * 1024)
        try { data = JSON.parse(raw) } catch { throw new Error('嵌入接口返回的不是 JSON') }
      } else if (typeof response.json === 'function') {
        data = await response.json()
      } else {
        const raw = await readBoundedText(response, 16 * 1024 * 1024)
        try { data = JSON.parse(raw) } catch { throw new Error('嵌入接口返回的不是 JSON') }
      }
      const rows = Array.isArray(data?.data) ? [...data.data] : []
      if (rows.length !== slice.length) throw new Error('嵌入接口返回条数不对')
      if (rows.length > MAX_ROWS) throw new Error('嵌入接口返回条数超出上限')
      rows.sort((left, right) => (left.index ?? 0) - (right.index ?? 0))
      for (const row of rows) {
        const vector = row?.embedding
        if (!Array.isArray(vector) || !vector.length) throw new Error('嵌入接口返回空向量')
        if (vector.length > MAX_DIM || dim && vector.length !== dim) throw new Error('嵌入接口返回的维度不一致')
        if (!vector.every((value) => typeof value === 'number' && Number.isFinite(value))) throw new Error('嵌入接口返回了非有限数值')
        dim = vector.length
        out.push(vector)
      }
    }
    return out
  }

  return { embed, stop() {}, get dim() { return dim }, get info() { return { provider: 'dashscope', model, requests } } }
}