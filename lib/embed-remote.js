/** 远程嵌入：走阿里云百炼（OpenAI 兼容 /embeddings），不在本机跑模型。 */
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

  async function embed(texts) {
    if (!Array.isArray(texts) || !texts.length) return []
    const out = []
    for (let start = 0; start < texts.length; start += size) {
      const slice = texts.slice(start, start + size).map((text) => String(text ?? '').slice(0, 8000))
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model, input: slice, encoding_format: 'float' }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      requests++
      if (!response.ok) throw new Error(`嵌入接口 HTTP ${response.status}`)
      const data = await response.json()
      const rows = Array.isArray(data?.data) ? [...data.data] : []
      if (rows.length !== slice.length) throw new Error('嵌入接口返回条数不对')
      rows.sort((left, right) => (left.index ?? 0) - (right.index ?? 0))
      for (const row of rows) {
        const vector = row?.embedding
        if (!Array.isArray(vector) || !vector.length) throw new Error('嵌入接口返回空向量')
        dim = vector.length
        out.push(vector)
      }
    }
    return out
  }

  return { embed, stop() {}, get dim() { return dim }, get info() { return { provider: 'dashscope', model, requests } } }
}