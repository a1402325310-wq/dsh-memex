window.__ModuleLoader__.load({
  id: 'dsh-memex',
  factory(require) {
    const { createElement: h, Fragment, useEffect, useState } = require('react')
    const base = '/api/memex/'
    const zone = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    const style = {
      root: { display: 'grid', gap: 22, width: '100%', maxWidth: 760, minWidth: 0, paddingBlock: 8, lineHeight: 1.6 },
      header: { padding: '16px 0 16px 16px', borderInlineStart: '3px solid var(--dsw-alias-label-brand, #548d9a)' },
      section: { borderBlockStart: '1px solid var(--dsw-alias-border-secondary, #80808055)', paddingBlockStart: 16, display: 'grid', gap: 10, minWidth: 0 },
      row: { display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' },
      muted: { color: 'var(--dsw-alias-label-secondary, inherit)', margin: 0 },
      input: { maxWidth: '100%', width: '18rem', padding: '6px 9px', color: 'inherit', background: 'transparent', border: '1px solid var(--dsw-alias-border-secondary, #80808088)', borderRadius: 6, font: 'inherit' },
      button: { alignSelf: 'start', justifySelf: 'start', padding: '6px 11px', color: 'inherit', background: 'var(--dsw-alias-fill-secondary, #80808022)', border: '1px solid var(--dsw-alias-border-secondary, #80808088)', borderRadius: 6, font: 'inherit' },
      detail: { overflowWrap: 'anywhere', whiteSpace: 'pre-wrap', lineHeight: 1.5, padding: '10px 12px', borderInlineStart: '2px solid #548d9a' },
    }
    const time = (value) => value ? zone.format(new Date(value)) : '—'
    const title = (text) => h('h3', { style: { margin: 0, fontSize: '1rem' } }, text)
    const para = (text) => h('p', { style: style.muted }, text)
    const button = (text, onClick, disabled) => h('button', { type: 'button', style: style.button, onClick, disabled: !!disabled }, text)

    async function request(endpoint, body) {
      const options = { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } }
      if (body !== undefined) {
        options.method = 'POST'
        options.headers['Content-Type'] = 'application/json'
        options.body = JSON.stringify(body)
      }
      const response = await window.fetch(base + endpoint, options)
      if (response.status === 401 || response.status === 403) throw new Error('请重新登录当前 DSH 实例，再打开记忆库设置。')
      const data = await response.json().catch(() => null)
      if (!response.ok || !data?.ok) throw new Error(data?.error || `记忆库设置请求失败（HTTP ${response.status}）`)
      return data
    }

    function SettingsPage() {
      const [data, setData] = useState(null)
      const [draft, setDraft] = useState(null)
      const [notice, setNotice] = useState('')
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [query, setQuery] = useState('')
      const [hits, setHits] = useState(null)
      const [selected, setSelected] = useState(null)
      const [plan, setPlan] = useState(null)
      const [confirmed, setConfirmed] = useState(false)

      const fill = (settings) => setDraft({
        captureEnabled: !!settings.captureEnabled, organizeEnabled: !!settings.organizeEnabled,
        autoDecay: !!settings.autoDecay, dailySummary: settings.dailySummary !== false,
        embedEnabled: !!settings.embedEnabled, embedPython: settings.embedPython || '', embedModel: settings.embedModel || '',
        embedProvider: settings.embedProvider || 'local', embedKeyEnv: settings.embedKeyEnv || 'BAILIAN_API_KEY',
        embedRemoteModel: settings.embedRemoteModel || 'text-embedding-v4', embedBaseUrl: settings.embedBaseUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        embedKeyFile: settings.embedKeyFile || '',
        memoryProvider: settings.memoryProvider, memoryModel: settings.memoryModel,
      })
      function run(action) {
        if (busy) return
        setBusy(true)
        setError('')
        setNotice('')
        Promise.resolve().then(action).catch((err) => setError(err.message)).finally(() => setBusy(false))
      }
      async function refresh({ replaceDraft = false } = {}) {
        const current = await request('status')
        setData(current)
        if (replaceDraft) fill(current.settings)
      }
      useEffect(() => { run(() => refresh({ replaceDraft: true })) }, [])

      const [catalogRevision, setCatalogRevision] = useState(0)
      const [providers, setProviders] = useState({ entries: [], loading: true })
      const [models, setModels] = useState({ provider: '', entries: [], loading: false })
      const provider = draft?.memoryProvider || ''
      useEffect(() => {
        let current = true
        setProviders((last) => ({ entries: last.entries, loading: true }))
        request('providers').then(({ providers: entries }) => {
          if (current) setProviders({ entries, loading: false })
        }).catch(() => {
          if (current) setProviders({ entries: [], loading: false, error: '读取提供商列表失败。' })
        })
        return () => { current = false }
      }, [catalogRevision])
      useEffect(() => {
        let current = true
        setModels({ provider, entries: [], loading: !!provider })
        if (provider) request(`models?provider=${encodeURIComponent(provider)}`).then(({ models: entries }) => {
          if (current) setModels({ provider, entries, loading: false })
        }).catch(() => {
          if (current) setModels({ provider, entries: [], loading: false, error: '暂时读不到该提供商的模型列表。' })
        })
        return () => { current = false }
      }, [provider, catalogRevision])

      const currentModels = models.provider === provider ? models : { entries: [], loading: !!provider }
      const routeChanged = !!draft && (provider !== data?.settings.memoryProvider || draft.memoryModel !== data?.settings.memoryModel)
      const routeSelectable = providers.entries.some(({ id }) => id === provider) &&
        currentModels.entries.some(({ id }) => id === draft?.memoryModel) && !providers.loading && !currentModels.loading
      const field = (name, value, catalog, placeholder, onChange, disabled) => h('label', { style: { display: 'grid', minWidth: 0, gap: 4 } }, name,
        h('select', { style: { ...style.input, colorScheme: 'light dark' }, value, disabled: busy || disabled,
          onChange: (event) => onChange(event.target.value) },
          h('option', { value: '', disabled: true }, catalog.loading ? '读取列表…' : placeholder),
          value && !catalog.entries.some(({ id }) => id === value) && h('option', { value }, `${value}（当前值）`),
          ...catalog.entries.map(({ id, name }) => h('option', { key: id, value: id }, name === id ? name : `${name}（${id}）`))))
      const checkbox = (key, name) => h('label', { style: style.row },
        h('input', { type: 'checkbox', checked: draft[key], onChange: (event) => setDraft({ ...draft, [key]: event.target.checked }), disabled: busy }), name)
      const search = () => run(async () => {
        setSelected(null)
        const { hits: matches } = await request(`search?episodes=1&q=${encodeURIComponent(query.trim())}`)
        setHits(matches)
      })

      return h('div', { 'data-memex-settings': '', style: style.root, 'aria-busy': busy },
        h('header', { style: style.header }, h('h2', { style: { margin: '0 0 4px', fontSize: '1.55rem' } }, '记忆库'),
          data ? para(`${data.nodeCount} 个节点　${data.journalRecords} 条流水　${data.episodeCount} 条记事`) : para('读取记忆库状态…')),
        error && h('div', { role: 'alert' }, error),
        notice && h('div', { role: 'status' }, notice),
        !data && button('重试连接', () => run(() => refresh({ replaceDraft: true })), busy),
        data && draft && h(Fragment, null,
          h('section', { style: style.section }, title('采集与整理'),
            checkbox('captureEnabled', '保存新对话的文字流水'),
            checkbox('organizeEnabled', '自动逐件整理'),
            para('北京时间 00:00、08:00、16:00 整理。启用后，本轮对话文字会发给选定模型；同一模型暂停后可补做，换模型从新对话开始。'),
            h('div', { style: style.row },
              field('提供商', provider, providers, '选择提供商', (value) => setDraft((last) => ({ ...last, memoryProvider: value, memoryModel: value === data.settings.memoryProvider ? data.settings.memoryModel : '' })), providers.loading),
              field('模型', draft.memoryModel, currentModels, provider ? '选择模型' : '请先选提供商', (value) => setDraft((last) => ({ ...last, memoryModel: value })), !provider || currentModels.loading)),
            (providers.error || currentModels.error) && para(providers.error || currentModels.error),
            button('刷新模型列表', () => setCatalogRevision((n) => n + 1), busy || providers.loading || currentModels.loading),
            routeChanged && !routeSelectable && para('请选择列表中的提供商和模型，再保存。'),
            checkbox('autoDecay', '每天生成衰减预览'),
            checkbox('dailySummary', '整理完写一篇当天小结'),
            checkbox('embedEnabled', '检索时用向量补「换个说法」'),
            h('select', { 'aria-label': '向量来源', style: style.input, value: draft.embedProvider, onChange: (event) => setDraft((last) => ({ ...last, embedProvider: event.target.value })) },
              h('option', { value: 'local' }, '本机 python 模型'),
              h('option', { value: 'dashscope' }, '阿里云百炼接口（不占 CPU）')),
            draft.embedProvider === 'dashscope' && h('div', null,
              h('input', { 'aria-label': '百炼嵌入模型', placeholder: 'qwen3.7-text-embedding-flash', style: style.input, value: draft.embedRemoteModel || '', maxLength: 100,
                onChange: (event) => setDraft((last) => ({ ...last, embedRemoteModel: event.target.value })) }),
              h('input', { 'aria-label': 'key 所在环境变量', placeholder: 'BAILIAN_API_KEY', style: style.input, value: draft.embedKeyEnv || '', maxLength: 100,
                onChange: (event) => setDraft((last) => ({ ...last, embedKeyEnv: event.target.value })) }),
              h('input', { 'aria-label': 'key 文件路径', placeholder: '留空读 ~/.dsh/.env；也可填凭证文件', style: style.input, value: draft.embedKeyFile || '', maxLength: 400,
                onChange: (event) => setDraft((last) => ({ ...last, embedKeyFile: event.target.value })) })),
            draft.embedProvider === 'local' && h('div', { style: style.row },
              h('input', { 'aria-label': '嵌入服务的 python 路径', placeholder: 'python.exe 路径', style: style.input, value: draft.embedPython || '', maxLength: 400,
                onChange: (event) => setDraft((last) => ({ ...last, embedPython: event.target.value })) }),
              h('input', { 'aria-label': '嵌入模型目录', placeholder: '模型目录，如 /models/Qwen3-Embedding-0.6B', style: style.input, value: draft.embedModel || '', maxLength: 400,
                onChange: (event) => setDraft((last) => ({ ...last, embedModel: event.target.value })) })),
            draft.embedEnabled && para('开启后首次检索会在后台把节点编成向量；没有 python 或模型路径时自动退回关键词检索。'),
            data.embed && h('div', { style: style.row },
              para(data.embed.vectors
                ? `向量库 ${data.embed.vectors.count} 条（${data.embed.vectors.model || '未知模型'}，维度 ${data.embed.vectors.dim ?? 0}）${data.embed.issue ? '，' + data.embed.issue : ''}`
                : `向量库尚未加载（首次检索后才会读取索引）${data.embed.issue ? '，' + data.embed.issue : ''}`),
              button('重建向量索引', () => run(async () => { await request('vectors/rebuild', {}); await refresh(); setNotice('向量索引已重建。') }), busy || !data.settings.embedEnabled)),
            h('div', { style: style.row },
              button('保存设置', () => run(async () => { const { settings } = await request('settings', { settings: draft }); fill(settings); await refresh(); setNotice('记忆库设置已保存。') }), busy || (routeChanged && !routeSelectable)),
              button('立即整理', () => run(async () => { const result = await request('organize', {}); await refresh(); setNotice(`整理完成，处理 ${result.processed} 条流水，新增 ${result.episodes} 条记事。`) }), busy || !data.settings.organizeEnabled),
              button('刷新状态', () => run(() => refresh()), busy)),
            para(`最近整理 ${time(data.lastOrganizeAt)}　下次时段 ${data.settings.organizeEnabled ? time(data.nextOrganizeAt) : '已暂停'}`),
            data.lastIssue && h('p', { role: 'status' }, data.lastIssue),
            data.organizeFailures > 0 && para(`上次整理有 ${data.organizeFailures} 条流水没通过核对，最近一次 ${time(data.lastOrganizeFailureAt)}。`),
            data.skippedOrganize > 0 && h('div', { style: style.row },
              para(`有 ${data.skippedOrganize} 条流水连续 3 次没通过核对，已跳过。`),
              button('重试这些流水', () => run(async () => { await request('failures/reset', {}); await refresh(); setNotice('已清掉失败计数，下次整理会重新尝试。') }), busy)),
            (data.capture.pendingWrites > 0 || data.corruptJournalRows + data.corruptBatchFiles > 0) && para(`待写入 ${data.capture.pendingWrites} 条；待检查文件 ${data.corruptJournalRows + data.corruptBatchFiles} 处。`)),
          h('section', { style: style.section }, title('检索节点和记事'),
            h('form', { style: style.row, onSubmit: (event) => { event.preventDefault(); if (query.trim()) search() } },
              h('input', { 'aria-label': '搜索记忆库', placeholder: '输入关键词', style: style.input, value: query,
                onChange: (event) => setQuery(event.target.value), maxLength: 200 }),
              h('button', { type: 'submit', style: style.button, disabled: busy || !query.trim() }, '搜索')),
            hits && (hits.length === 0 ? para('没有搜到匹配的节点或记事。') : h('ul', { style: { margin: 0, display: 'grid', gap: 5, paddingInlineStart: 22 } },
              hits.map((hit) => h('li', { key: hit.path || hit.id },
                button(hit.title, () => run(async () => {
                  const parameter = hit.path ? `path=${encodeURIComponent(hit.path)}` : `episodeId=${encodeURIComponent(hit.id)}`
                  setSelected(await request(`read?${parameter}`))
                }), busy), ' ', hit.path || hit.date)))),
            selected && h('div', { 'data-memex-detail': '', style: style.detail }, selected.episode
              ? `${selected.episode.title}\n${selected.episode.content}\n\n原话：${selected.episode.quote}\n流水来源：${selected.episode.sourceId}`
              : selected.text)),
          h('section', { style: style.section }, title('衰减与归档'),
            para('每个完整 UTC 日将普通节点的重要性乘以 0.99。低于 0.3 且创建超过 30 天的节点会归档。置顶节点跳过。'),
            data.dailyPreview && para(`最近自动预览有 ${data.dailyPreview.count} 个节点待调整。`),
            data.dailyIssue && para(data.dailyIssue),
            button('预览衰减', () => run(async () => { setConfirmed(false); setPlan(await request('decay-plan')) }), busy),
            plan && h('div', { 'data-memex-decay-plan': '' },
              para(`预计调整 ${plan.count} 个节点，其中 ${plan.archived} 个归档。预览有效至北京时间 ${time(plan.expiresAt)}。`),
              !!plan.count && h('details', null, h('summary', null, '查看本次变更'), h('ul', null, plan.changes.map((change) =>
                h('li', { key: change.relative }, `${change.relative}　${change.oldImportance} → ${change.newImportance}${change.archive ? '　归档' : ''}`)))),
              !!plan.count && h('label', { style: { ...style.row, marginBlock: 10 } },
                h('input', { type: 'checkbox', checked: confirmed, onChange: (event) => setConfirmed(event.target.checked), disabled: busy }), '已查看预览，确认应用并保留原文件备份'),
              !!plan.count && button('应用本次衰减', () => run(async () => {
                const result = await request('decay-apply', { confirm: true, planId: plan.planId })
                setPlan(null)
                setConfirmed(false)
                await refresh()
                setNotice(`衰减已应用，调整 ${result.count} 个节点，归档 ${result.archived} 个。备份：${result.backupDir}`)
              }), busy || !confirmed)))))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const slots = ctx.slots
        slots.inject('settings.section', () => slots.register({
          name: 'settings.section', id: 'memex', order: 36, label: '记忆库',
        }, SettingsPage))
      },
    }
  },
})
