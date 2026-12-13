// Test-only Cordis plugin for the DSH 0.2.2-rc.5 LLM service. No I/O or dependencies.
export const name = 'memex-smoke-llm'
export const inject = ['llm']

const PROVIDER = 'memex-smoke'
const MODEL = 'synthetic'
const MARKER = '[MEMEX_ORGANIZE_V1]'
const SYNTHETIC_USER = '今天烤了蓝莓松饼。还换了书桌灯泡。'
const SYNTHETIC_REPLY = '收到，蓝莓松饼。'

function checkRoute(provider, model = MODEL) {
  if (provider !== PROVIDER || model !== MODEL) {
    throw new Error('The Memex smoke adapter only serves memex-smoke/synthetic')
  }
}

function modelInfo() {
  return {
    provider: PROVIDER,
    id: MODEL,
    name: 'Synthetic (local smoke only)',
    context: { contextWindow: 128000 },
    inputModalities: ['text'],
    reasoning: { efforts: [{ id: 'off', name: 'Off' }], defaultEffort: 'off' },
  }
}

function textOf(message) {
  return Array.isArray(message?.content)
    ? message.content.filter(block => block?.type === 'text').map(block => block.text).join('')
    : ''
}

function replyFor(options) {
  // The organizer makes a one-shot call, not a conversation turn. Never act on
  // a marker quoted inside a durable conversation's user messages.
  if (options.sessionId !== undefined) return SYNTHETIC_REPLY
  const messages = options.messages ?? []
  const input = messages.length === 1 && messages[0].role === 'user' ? textOf(messages[0]) : ''
  const firstLine = value => value.split(/\r?\n/u, 1)[0].trim()
  if (firstLine(options.system ?? '') !== MARKER && firstLine(input) !== MARKER) return SYNTHETIC_REPLY
  const lastLine = input.trimEnd().split(/\r?\n/u).at(-1)
  let record
  try { record = JSON.parse(lastLine) } catch { return '[]' }
  if (record?.user !== SYNTHETIC_USER) return '[]'
  return JSON.stringify([
    { title: '烤蓝莓松饼', content: '今天烤了蓝莓松饼。', quote: '今天烤了蓝莓松饼。', speaker: 'user' },
    { title: '更换书桌灯泡', content: '还换了书桌灯泡。', quote: '还换了书桌灯泡。', speaker: 'user', branch: 'object', nodeTitle: '书桌灯泡' },
  ])
}

// Implement the adapter structurally so an absolute-path Cordis import does
// not depend on resolution of host packages beside the source checkout.
const adapter = {
  providerInfo(provider) {
    checkRoute(provider)
    return { id: PROVIDER, name: 'Memex smoke (no network)' }
  },
  providerRetryPolicy() { return undefined },
  imageRequestPricing() { return undefined },
  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxBytes: image.bytes }
  },
  async listModels(provider) {
    checkRoute(provider)
    return [modelInfo()]
  },
  async resolveModel(provider, model, signal) {
    signal?.throwIfAborted()
    checkRoute(provider, model)
    return modelInfo()
  },
  async prepareCall(provider, model, signal) {
    return { model: await this.resolveModel(provider, model, signal), stream: options => this.stream(options) }
  },
  async *stream(options) {
    const { signal, provider, model } = options
    signal?.throwIfAborted()
    checkRoute(provider, model)
    const text = replyFor(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    signal?.throwIfAborted()
    yield { type: 'text-delta', index: 0, text }
    signal?.throwIfAborted()
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    signal?.throwIfAborted()
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
    signal?.throwIfAborted()
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}

export function apply(ctx) {
  ctx.llm.registerAdapter([PROVIDER], adapter)
}
