import { createHash, randomUUID } from 'node:crypto'

export function textContent(message) {
  const content = message?.content
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content.filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text).join('\n').trim()
}

export function redactSecrets(text) {
  return String(text ?? '')
    // 私钥块整体抹掉
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_SECRET]')
    // 前缀型 token：sk-/rk-/pk-（OpenAI 等）、sk_live_/sk_test_（Stripe）、
    // xox?-（Slack）、ghp_ 等（GitHub）、AIza（Google）、AKIA/ASIA（AWS）
    .replace(/\b(?:sk|rk|pk)[-_](?:live_|test_)?[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_SECRET]')
    .replace(/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, '[REDACTED_SECRET]')
    .replace(/\bAIza[0-9A-Za-z_-]{30,}\b/g, '[REDACTED_SECRET]')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED_SECRET]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED_SECRET]')
    // JWT：三段 base64url 以点分隔
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED_SECRET]')
    // Authorization 头（含 Bearer / Basic / Token / ApiKey 等多段值，先整体处理避免只抹掉前缀词）
    .replace(/\b(authorization)["']?\s*[:=]\s*(?:(?:Bearer|Basic|Token|Digest|ApiKey)\s+)?(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)/gi, '$1=[REDACTED_AUTH]')
    .replace(/\b(?:Bearer|Basic|Token|ApiKey)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '[REDACTED_AUTH]')
    // 强凭据 key=value / key: value（含 aws_secret_access_key、secret_key、sessionid、connect.sid、cookie 等）
    .replace(/\b([\w.-]*(?:api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd|secret|session[_-]?id)|connect\.sid|phpsessid|jsessionid|cookie|token)["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)/gi, '$1=[REDACTED_SECRET]')
    // 泛词 session：仅匹配 session=... 赋值，或 session: <ASCII 令牌>（避免误伤 "session: 明天开会"）
    .replace(/\b(session)["']?\s*(?:=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)|:\s*(?=[A-Za-z0-9._~+/=-]*[0-9])[A-Za-z0-9._~+/=-]{8,})/gi, '$1=[REDACTED_SECRET]')
    // 连接串里的密码（含 redis://:pass@host 空用户名形式）
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*:[^\s/@]+@/gi, '$1[REDACTED_AUTH]@')
    // 英文自然语言：password is xxx / api key is xxx
    .replace(/\b(password|passwd|passcode|api[\s_-]?key|secret(?:\s+key)?|access\s+token)\s+is\s+(?!\d+\s*(?:digits?|characters?|chars?)\b)(?:"[^"\r\n]{3,128}"|'[^'\r\n]{3,128}'|[A-Za-z0-9_!@#$%^&*()+=\-[\]{}|\\/<>?~.:]{3,256})/gi, '$1=[REDACTED_SECRET]')
    // 中文自然语言：密码是xxx / 密码是：xxx / 密码=xxx / 纯中文口令（排除 "密码是 6 位数字" 与 "密码是用来..." 等日常解释）
    .replace(/(密码|口令|密钥|秘钥|api\s*key)\s*(?:(?:是|为)\s*[:：=]?|[:：=])\s*(?!\d+\s*(?:位|个)(?:数字|字符|字母)?)(?:"[^"\r\n]{2,128}"|'[^'\r\n]{2,128}'|“[^”\r\n]{2,128}”|‘[^’\r\n]{2,128}’|「[^」\r\n]{2,128}」|(?=[!-~]*[A-Za-z0-9])[A-Za-z0-9_!@#$%^&*()+=\-[\]{}|\\/<>?~.:]{3,256}|(?!(?:用来|用于|指|一种|自己|系统|通过|由|为了|什么|多少|空的|错的|对的))[\u4e00-\u9fff]{2,16})/gi, '$1=[REDACTED_SECRET]')
}

const validNumber = (value) => Number.isSafeInteger(value) && value >= 0
const validTime = (value) => validNumber(value) && value <= 8640000000000000
const eventNumber = (value) => validNumber(value) ? value : undefined

export function createCapture({ currentPolicy, persist, now = Date.now }) {
  const open = new Map()
  const pending = new Map()
  const latestStart = new Map()
  const stats = { events: 0, flushed: 0, skipped: 0, errors: 0, lastError: null, lastFlush: null }

  function start(id, event, turn) {
    const number = eventNumber(event?.seq)
    const buffer = {
      key: number === undefined ? randomUUID() : String(number),
      startSeq: number, turn: eventNumber(turn), policy: currentPolicy(),
      user: [], assistant: [], seen: new Set(), human: false,
    }
    open.set(id, buffer)
    return buffer
  }

  function drain(session) {
    let last = null
    for (const [key, entry] of pending) {
      if (session !== undefined && entry.record.session !== session) continue
      try {
        persist(entry.record, entry.failed)
        pending.delete(key)
        stats.flushed++
        stats.lastFlush = new Date(now()).toISOString()
        stats.lastError = null
        last = entry.record
      } catch (error) {
        entry.failed = true
        stats.errors++
        stats.lastError = String(error?.code || 'JOURNAL_WRITE_FAILED')
      }
    }
    return last
  }

  function seal(id, buffer, timestamp, endSeq) {
    open.delete(id)
    if (!buffer.human || !(buffer.user.length || buffer.assistant.length)) { stats.skipped++; return null }
    const hash = createHash('sha256').update(JSON.stringify([buffer.policy.captureId, id, buffer.key]))
    const rec = {
      v: 2, id: hash.digest('hex'), ts: validTime(timestamp) ? timestamp : now(), session: id,
      turn: buffer.turn ?? 0, user: buffer.user.join('\n'), assistant: buffer.assistant.join('\n'),
      captureId: buffer.policy.captureId, organizeEpoch: buffer.policy.organizeEpoch,
      startSeq: buffer.startSeq, endSeq: eventNumber(endSeq),
    }
    pending.set(rec.id, { record: rec, failed: false })
    return drain(id)
  }

  function handleSessionEvent(session, event) {
    const id = session?.id || session?.sessionId
    if (typeof id !== 'string' || !id || !event) return null
    const data = event.data || {}
    const turn = eventNumber(data.turn)
    const seq = eventNumber(event.seq)
    let b = open.get(id)
    if (event.type === 'turn/end') {
      if (b && turn !== undefined && b.turn !== undefined && turn !== b.turn) return null
      return b ? seal(id, b, event.time, seq) : drain(id)
    }
    if (!currentPolicy().captureEnabled) return null
    if (event.type === 'turn/start') {
      if (seq !== undefined && seq <= (latestStart.get(id) ?? -1)) return null
      // Keep pre-start input when a host sends an unnumbered user message first.
      if (b && b.turn === undefined && b.human && !b.assistant.length) {
        b.turn = turn
        if (seq !== undefined) b.startSeq = seq
      } else {
        if (b) seal(id, b, event.time, undefined)
        start(id, event, turn)
      }
      stats.events++
      if (seq !== undefined) {
        latestStart.set(id, seq)
        if (latestStart.size > 4096) latestStart.delete(latestStart.keys().next().value)
      }
      return null
    }
    const user = event.type === 'user/message'
    const msg = user ? data : event.type === 'assistant/message' ? data.message : null
    if (user ? !['user', 'user-rpc'].includes(msg?.source?.kind) : msg?.source?.kind !== 'model') return null
    if (b && turn !== undefined && b.turn !== undefined && b.turn !== turn) return null
    if (!b && !user) return null
    b ??= start(id, event, turn)
    if (seq !== undefined && b.seen.has(seq)) return null
    if (seq !== undefined) b.seen.add(seq)
    if (b.turn === undefined) b.turn = turn
    stats.events++
    if (user) b.human = true
    const text = redactSecrets(textContent(msg))
    if (text) (user ? b.user : b.assistant).push(text)
    return null
  }

  function flushSession(id, timestamp = now()) {
    const b = open.get(id)
    return b ? seal(id, b, timestamp, undefined) : drain(id)
  }

  function flushAll() {
    for (const [id, b] of open) seal(id, b, now(), undefined)
    drain()
  }

  return {
    handleSessionEvent, flushSession, flushAll, retryWrites: () => drain(),
    status: () => ({ ...stats, bufferedSessions: open.size, pendingWrites: pending.size }),
  }
}
