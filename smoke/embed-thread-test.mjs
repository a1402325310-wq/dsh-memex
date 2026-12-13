import { spawn } from 'node:child_process'

// 用环境变量指定本机解释器与模型目录，免得把路径写死在仓库里。
const python = process.env.MEMEX_TEST_PYTHON || (process.platform === 'win32' ? 'python.exe' : 'python3')
const model = process.env.MEMEX_TEST_MODEL || 'Qwen/Qwen3-Embedding-0.6B'
const script = 'python/embed_server.py'
const child = spawn(python, [script, '--model', model, '--port', '47997', '--idle-minutes', '1'], { windowsHide: true })
let buf = ''
const port = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('ready timeout')), 180000)
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString()
    const match = /READY (\d+)/u.exec(buf)
    if (match) { clearTimeout(timer); resolve(Number(match[1])) }
  })
  child.on('exit', (code) => reject(new Error(`exited ${code}`)))
})
console.log('port', port)

const call = async (index) => {
  const response = await fetch(`http://127.0.0.1:${port}/embed`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ texts: [`第 ${index} 次请求，看看线程会不会越攒越多。`] }),
  })
  const data = await response.json()
  return data.vectors[0].length
}
const started = Date.now()
let dims = 0
for (let index = 0; index < 30; index++) dims = await call(index)
console.log('30 requests ok, dim', dims, 'elapsed', Date.now() - started, 'ms')

if (process.platform === 'win32') {
  const { execFileSync } = await import('node:child_process')
  const out = execFileSync('powershell.exe', ['-NoProfile', '-Command',
    `$p = Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue; if ($p) { 'threads=' + $p.Threads.Count + ' memMB=' + [math]::Round($p.WorkingSet64/1MB) } else { 'gone' }`]).toString()
  console.log(out.trim())
} else {
  console.log('thread count check is Windows-only')
}
child.kill()
