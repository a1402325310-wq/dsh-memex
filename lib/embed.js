import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
export const SERVER_SCRIPT = path.join(here, '..', 'python', 'embed_server.py')

const MAX_DIM = 8192

/** 管着那个本地 python 嵌入服务：按需拉起、发请求、退出时收尸。 */
export function createEmbedder({ python, model, extraArgs = [], timeoutMs = 120000 }) {
  let child = null
  let info = null
  let pending = null

  function stop() {
    const active = child
    child = null
    info = null
    pending = null
    try { active?.kill() } catch {}
  }

  function start() {
    if (info) return Promise.resolve(info)
    if (pending) return pending
    const myPending = new Promise((resolve, reject) => {
      let settled = false
      let procLogTail = ''
      const proc = spawn(python, [SERVER_SCRIPT, '--model', model, ...extraArgs], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      child = proc
      const fail = (error) => {
        if (settled) return
        settled = true
        if (child === proc) {
          child = null
          info = null
          pending = null
        }
        try { proc.kill() } catch {}
        reject(error)
      }
      const ok = (value) => {
        if (settled) return
        if (child !== proc) {
          settled = true
          try { proc.kill() } catch {}
          reject(new Error('embedding 服务已被停止'))
          return
        }
        settled = true
        info = value
        resolve(value)
      }
      const timer = setTimeout(() => fail(new Error('embedding 服务 2 分钟内没有就绪')), Math.min(timeoutMs, 240000))
      let buf = ''
      proc.stdout.on('data', (chunk) => {
        if (child !== proc) return
        buf += chunk.toString()
        // 第 4 段是服务端每次启动随机生成的 token；没有它请求会被 401。
        const match = /READY (\d+) (\w+) (\d+) (\S+)/u.exec(buf)
        if (match) {
          clearTimeout(timer)
          ok({ port: Number(match[1]), device: match[2], dim: Number(match[3]), token: match[4] })
        }
      })
      proc.stderr.on('data', (chunk) => {
        procLogTail = `${procLogTail}${chunk.toString()}`.slice(-4000)
      })
      proc.on('error', (error) => { clearTimeout(timer); fail(new Error(`embedding 服务起不来：${error.message}`)) })
      proc.on('exit', (code) => {
        clearTimeout(timer)
        if (!settled) fail(new Error(`embedding 服务退出（${code}）：${procLogTail.slice(-300)}`))
        // 仅清理自身对应的当前进程状态，防止旧进程延迟 exit 清空新启动的进程。
        if (child === proc) {
          child = null
          info = null
          pending = null
        }
      })
    })
    pending = myPending
    return myPending
  }

  async function embed(texts, signal) {
    if (!Array.isArray(texts) || !texts.length) return []
    signal?.throwIfAborted()
    const target = await start()
    const timeout = AbortSignal.timeout(Math.max(30000, texts.length * 2000))
    const response = await fetch(`http://127.0.0.1:${target.port}/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${target.token}` },
      body: JSON.stringify({ texts }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (!response.ok) throw new Error(`embedding 请求失败 HTTP ${response.status}`)
    const data = await response.json()
    if (!Array.isArray(data?.vectors) || data.vectors.length !== texts.length) {
      throw new Error('embedding 返回条数与请求不符')
    }
    let batchDim = target.dim > 0 ? target.dim : 0
    for (const vec of data.vectors) {
      if (!Array.isArray(vec) || !vec.length || vec.length > MAX_DIM) throw new Error('embedding 返回向量维度无效')
      if (!batchDim) batchDim = vec.length
      else if (vec.length !== batchDim) throw new Error('embedding 返回维度不一致')
      if (!vec.every((v) => typeof v === 'number' && Number.isFinite(v))) throw new Error('embedding 返回了非有限数值')
    }
    return data.vectors
  }

  return { start, embed, stop, get info() { return info } }
}
