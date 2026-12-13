import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
export const SERVER_SCRIPT = path.join(here, '..', 'python', 'embed_server.py')

/** 管着那个本地 python 嵌入服务：按需拉起、发请求、退出时收尸。 */
export function createEmbedder({ python, model, timeoutMs = 120000 }) {
  let child = null
  let info = null
  let pending = null
  let logTail = ''

  function stop() {
    try { child?.kill() } catch {}
    child = null
    info = null
    pending = null
    logTail = ''
  }

  function start() {
    if (info) return Promise.resolve(info)
    if (pending) return pending
    pending = new Promise((resolve, reject) => {
      let settled = false
      const fail = (error) => {
        if (settled) return
        settled = true
        pending = null
        stop()
        reject(error)
      }
      const ok = (value) => {
        if (settled) return
        settled = true
        info = value
        resolve(value)
      }
      child = spawn(python, [SERVER_SCRIPT, '--model', model], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      const timer = setTimeout(() => fail(new Error('embedding 服务 2 分钟内没有就绪')), Math.min(timeoutMs, 240000))
      let buf = ''
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString()
        const match = /READY (\d+) (\w+) (\d+)/u.exec(buf)
        if (match) {
          clearTimeout(timer)
          ok({ port: Number(match[1]), device: match[2], dim: Number(match[3]) })
        }
      })
      child.stderr.on('data', (chunk) => {
        logTail = `${logTail}${chunk.toString()}`.slice(-4000)
      })
      child.on('error', (error) => { clearTimeout(timer); fail(new Error(`embedding 服务起不来：${error.message}`)) })
      child.on('exit', (code) => {
        clearTimeout(timer)
        if (!settled) fail(new Error(`embedding 服务退出（${code}）：${logTail.slice(-300)}`))
        child = null
        info = null
        pending = null
      })
    })
    return pending
  }

  async function embed(texts) {
    const target = await start()
    const response = await fetch(`http://127.0.0.1:${target.port}/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ texts }),
      signal: AbortSignal.timeout(Math.max(30000, texts.length * 2000)),
    })
    if (!response.ok) throw new Error(`embedding 请求失败 HTTP ${response.status}`)
    const data = await response.json()
    if (!Array.isArray(data.vectors)) throw new Error('embedding 返回格式不对')
    return data.vectors
  }

  return { start, embed, stop, get info() { return info } }
}