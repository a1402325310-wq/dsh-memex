const BASE = '/api/memex'
const MAX_BODY = 32 * 1024
const NO_STORE = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
const json = (body, status = 200) => Response.json(body, { status, headers: NO_STORE })
const fail = (message, status) => json({ ok: false, error: message }, status)
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

class RequestError extends Error {
  constructor(message, status) { super(message); this.status = status }
}

async function readJson(request) {
  if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    throw new RequestError('请求需使用 application/json', 415)
  }
  const bytes = await request.arrayBuffer()
  if (bytes.byteLength > MAX_BODY) throw new RequestError('请求体过大', 413)
  let value
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
  catch { throw new RequestError('请求体不是有效的 JSON', 400) }
  if (!isObject(value)) throw new RequestError('请求体必须是对象', 400)
  return value
}

// Only mount these exact routes through Connection. The rc.5 host admits
// authenticated owners and checks Host/Origin before dispatching the handler.
export function createRoutes({ core, organizer, status = core.status, llm, onOrganized = () => {}, search, rebuildVectors, consolidation }) {
  const runSearch = typeof search === 'function' ? search : (query, options) => core.searchDetailed(query, options)
  const routes = []
  function route(method, suffix, action) {
    routes.push({ path: `${BASE}/${suffix}`, methods: [method], requestBody: 'buffered',
      async fetch(request) {
        try { return await action(request, method === 'POST' ? await readJson(request) : undefined) }
        catch (error) {
          if (error instanceof RequestError) return fail(error.message, error.status)
          if (error instanceof TypeError) return fail('请求中的配置或路径无效', 400)
          return fail('记忆库操作未能完成，请核对本机数据目录和权限', 500)
        }
      },
    })
  }
  route('GET', 'status', () => json({ ok: true, ...status(), ...organizer.status() }))
  if (llm) {
    const choices = (entries) => entries.map(({ id, name }) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    route('GET', 'providers', async () => json({ ok: true, providers: choices(await llm.listProviders()) }))
    route('GET', 'models', async (request) => {
      const provider = new URL(request.url).searchParams.get('provider')
      if (!(await llm.listProviders()).some(({ id }) => id === provider)) return fail('该提供商不在当前 DSH 目录中。', 404)
      return json({ ok: true, models: choices((await llm.listModels(provider))
        .filter(({ inputModalities }) => !inputModalities?.length || inputModalities.includes('text'))) })
    })
  }
  route('GET', 'search', async (request) => {
    const query = new URL(request.url).searchParams
    const result = await runSearch(query.get('q'), { includeEpisodes: query.get('episodes') !== '0' })
    return json({ ok: true, hits: result.hits, relaxed: result.relaxed })
  })
  route('GET', 'read', (request) => {
    const query = new URL(request.url).searchParams
    const path = query.get('path')
    const episodeId = query.get('episodeId')
    if (!!path === !!episodeId) return fail('请选择一个节点或记事', 400)
    try {
      return episodeId ? json({ ok: true, episode: core.readEpisode(episodeId) }) : json({ ok: true, text: core.readNode(path) })
    } catch { return fail('找不到可读取的节点或记事', 404) }
  })
  route('POST', 'settings', (_request, body) => {
    const revision = core.routeRevision
    try {
      const settings = core.storeSettings(body.settings)
      if (revision !== core.routeRevision) organizer.cancel()
      return json({ ok: true, settings })
    } catch (error) {
      if (error instanceof TypeError) return fail(error.message, 400)
      throw error
    }
  })
  route('POST', 'organize', async () => {
    const result = await organizer.run()
    onOrganized()
    return json(result, result.ok ? 200 : 409)
  })
  route('POST', 'failures/reset', (_request, body) => {
    if (body && body.id !== undefined && typeof body.id !== 'string') return fail('id 必须是字符串', 400)
    const remaining = core.resetFailures(body?.id)
    return json({ ok: true, remaining })
  })
  if (rebuildVectors) {
    route('POST', 'vectors/rebuild', async () => {
      const stats = await rebuildVectors()
      return json({ ok: true, vectors: stats || null })
    })
  }
  if (consolidation) {
    // v0.7.0 第一期：只读整合。run 只产出提案与快照，不修改正式记忆。
    route('GET', 'consolidation/status', () => json({ ok: true, ...consolidation.status() }))
    route('POST', 'consolidation/scan', () => json({ ok: true, ...consolidation.scan() }))
    route('POST', 'consolidation/run', (_request, body) => {
      if (body && body.confirm !== undefined && body.confirm !== true) return fail('请确认只读运行', 400)
      return json({ ok: true, ...consolidation.run({ max: body?.max }) })
    })
    // 记事层诊断：GET 只看不写，POST 把报告落到 dataDir/consolidation/reports。
    route('GET', 'consolidation/episodes', () => json({ ok: true, ...consolidation.diagnose({ write: false }) }))
    route('POST', 'consolidation/episodes-report', () => json({ ok: true, ...consolidation.diagnose({ write: true }) }))
  }
  route('GET', 'decay-plan', () => json({ ok: true, ...core.decayPlan() }))
  route('POST', 'decay-apply', (_request, body) => {
    if (body.confirm !== true || typeof body.planId !== 'string' || !/^[a-f0-9]{64}$/.test(body.planId)) {
      return fail('请先预览，再确认应用衰减', 400)
    }
    try { return json({ ok: true, ...core.applyDecay(body.planId) }) }
    catch (error) {
      if (error instanceof Error && /^衰减预览已变化|^节点已改变/.test(error.message)) return fail('预览已变化，请重新预览', 409)
      throw error
    }
  })
  return routes
}
