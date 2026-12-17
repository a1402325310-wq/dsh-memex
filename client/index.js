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
        options.headers['X-Memex-Client'] = '1'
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
      const [pathTouched, setPathTouched] = useState({ embedPython: false, embedModel: false, embedKeyFile: false })
      const [dangerConfirmed, setDangerConfirmed] = useState(false)
      const [notice, setNotice] = useState('')
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [query, setQuery] = useState('')
      const [hits, setHits] = useState(null)
      const [selected, setSelected] = useState(null)
      const [forgetConfirmed, setForgetConfirmed] = useState(false)
      const [plan, setPlan] = useState(null)
      const [confirmed, setConfirmed] = useState(false)
      const [consolidationRun, setConsolidationRun] = useState(null)
      const [episodeDiag, setEpisodeDiag] = useState(null)

      const fill = (settings) => {
        setDraft({
          captureEnabled: !!settings.captureEnabled, organizeEnabled: !!settings.organizeEnabled,
          autoDecay: !!settings.autoDecay, dailySummary: settings.dailySummary !== false,
          embedEnabled: !!settings.embedEnabled, embedPython: '', embedModel: '',
          embedProvider: settings.embedProvider || 'local', embedKeyEnv: settings.embedKeyEnv || 'BAILIAN_API_KEY',
          embedRemoteModel: settings.embedRemoteModel || 'text-embedding-v4', embedBaseUrl: settings.embedBaseUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          embedKeyFile: '',
          memoryProvider: settings.memoryProvider || '', memoryModel: settings.memoryModel || '',
        })
        setPathTouched({ embedPython: false, embedModel: false, embedKeyFile: false })
        setDangerConfirmed(false)
      }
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
      const dangerousChange = !!draft && !!data?.settings && (
        (!data.settings.captureEnabled && draft.captureEnabled) ||
        (!data.settings.organizeEnabled && draft.organizeEnabled) ||
        draft.embedBaseUrl.trim() !== (data.settings.embedBaseUrl || '') ||
        draft.embedKeyEnv.trim() !== (data.settings.embedKeyEnv || '') ||
        pathTouched.embedPython ||
        pathTouched.embedKeyFile
      )
      const buildSettingsPayload = () => {
        const out = {
          captureEnabled: draft.captureEnabled,
          organizeEnabled: draft.organizeEnabled,
          autoDecay: draft.autoDecay,
          dailySummary: draft.dailySummary,
          embedEnabled: draft.embedEnabled,
          embedProvider: draft.embedProvider,
          embedKeyEnv: draft.embedKeyEnv,
          embedRemoteModel: draft.embedRemoteModel,
          embedBaseUrl: draft.embedBaseUrl,
          memoryProvider: draft.memoryProvider,
          memoryModel: draft.memoryModel,
        }
        if (pathTouched.embedPython) out.embedPython = draft.embedPython
        if (pathTouched.embedModel) out.embedModel = draft.embedModel
        if (pathTouched.embedKeyFile) out.embedKeyFile = draft.embedKeyFile
        return out
      }
      const field = (name, value, catalog, placeholder, onChange, disabled) => h('label', { style: { display: 'grid', minWidth: 0, gap: 4 } }, name,
        h('select', { style: { ...style.input, colorScheme: 'light dark' }, value, disabled: busy || disabled,
          onChange: (event) => onChange(event.target.value) },
          h('option', { value: '', disabled: true }, catalog.loading ? '读取列表…' : placeholder),
          value && !catalog.entries.some(({ id }) => id === value) && h('option', { value }, `${value}（当前值）`),
          ...catalog.entries.map(({ id, name }) => h('option', { key: id, value: id }, name === id ? name : `${name}（${id}）`))))
      const checkbox = (key, name) => h('label', { style: style.row },
        h('input', { type: 'checkbox', checked: draft[key], onChange: (event) => { setDangerConfirmed(false); setDraft((last) => ({ ...last, [key]: event.target.checked })) }, disabled: busy }), name)
      const search = () => run(async () => {
        setSelected(null)
        setForgetConfirmed(false)
        const { hits: matches } = await request(`search?episodes=1&q=${encodeURIComponent(query.trim())}`)
        setHits(matches)
      })
      const canForgetSelected = selected && (selected.targetEpisodeId || (selected.targetPath && selected.canForget === true))
      const kindLabels = {
        same_source_exact: '同源真重复',
        same_source_supplement: '同源补充',
        same_session_repetition: '同会话重复',
        cross_source_repeat: '跨源复述',
      }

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
            draft.embedProvider === 'dashscope' && h('div', { style: style.row },
              h('input', { 'aria-label': '百炼嵌入模型', placeholder: 'text-embedding-v4', style: style.input, value: draft.embedRemoteModel || '', maxLength: 100, disabled: busy,
                onChange: (event) => setDraft((last) => ({ ...last, embedRemoteModel: event.target.value })) }),
              h('input', { 'aria-label': '百炼兼容接口地址', placeholder: 'https://dashscope.aliyuncs.com/compatible-mode/v1', style: style.input, value: draft.embedBaseUrl || '', maxLength: 200, disabled: busy,
                onChange: (event) => { setDangerConfirmed(false); setDraft((last) => ({ ...last, embedBaseUrl: event.target.value })) } }),
              h('input', { 'aria-label': 'key 所在环境变量', placeholder: 'BAILIAN_API_KEY', style: style.input, value: draft.embedKeyEnv || '', maxLength: 100, disabled: busy,
                onChange: (event) => { setDangerConfirmed(false); setDraft((last) => ({ ...last, embedKeyEnv: event.target.value })) } }),
              h('input', { 'aria-label': 'key 文件路径', placeholder: data.settings.hasEmbedKeyFile && !pathTouched.embedKeyFile ? '已配置自定义密钥文件（留空保持不变，输入新路径替换）' : '留空读 ~/.dsh/.env；也可填本机绝对路径', style: style.input, value: draft.embedKeyFile || '', maxLength: 400, disabled: busy,
                onChange: (event) => { setDangerConfirmed(false); setPathTouched((t) => ({ ...t, embedKeyFile: true })); setDraft((last) => ({ ...last, embedKeyFile: event.target.value })) } }),
              data.settings.hasEmbedKeyFile && !pathTouched.embedKeyFile && button('清除自定义 key 文件', () => { setDangerConfirmed(false); setPathTouched((t) => ({ ...t, embedKeyFile: true })); setDraft((last) => ({ ...last, embedKeyFile: '' })) }, busy)),
            draft.embedProvider === 'dashscope' && para(`风险与外发提示：开启远程嵌入后，节点语料、近 7 天去重记事与对话检索词经常见凭据脱敏后会发往所填 https 接口地址（${draft.embedBaseUrl || '默认百炼地址'}）；填写 key 文件路径将让插件直接读取该本机文件。`),
            draft.embedProvider === 'local' && h('div', { style: style.row },
              h('input', { 'aria-label': '嵌入服务的 python 路径', placeholder: data.settings.hasEmbedPython && !pathTouched.embedPython ? '已配置 python 路径（留空保持不变，输入新路径替换）' : 'python.exe 本机绝对路径', style: style.input, value: draft.embedPython || '', maxLength: 400, disabled: busy,
                onChange: (event) => { setDangerConfirmed(false); setPathTouched((t) => ({ ...t, embedPython: true })); setDraft((last) => ({ ...last, embedPython: event.target.value })) } }),
              h('input', { 'aria-label': '嵌入模型目录', placeholder: data.settings.hasEmbedModel && !pathTouched.embedModel ? '已配置模型目录（留空保持不变，输入新路径替换）' : '模型目录本机绝对路径', style: style.input, value: draft.embedModel || '', maxLength: 400, disabled: busy,
                onChange: (event) => { setPathTouched((t) => ({ ...t, embedModel: true })); setDraft((last) => ({ ...last, embedModel: event.target.value })) } }),
              data.settings.hasEmbedPython && !pathTouched.embedPython && button('清除已存 python 路径', () => { setDangerConfirmed(false); setPathTouched((t) => ({ ...t, embedPython: true })); setDraft((last) => ({ ...last, embedPython: '' })) }, busy),
              data.settings.hasEmbedModel && !pathTouched.embedModel && button('清除已存模型目录', () => { setPathTouched((t) => ({ ...t, embedModel: true })); setDraft((last) => ({ ...last, embedModel: '' })) }, busy)),
            draft.embedProvider === 'local' && para('风险提示：填写 python 路径将由插件直接作为本机子进程启动（等同本机代码执行权限），请仅指向受信任的本机 Python 可执行文件。'),
            draft.embedEnabled && para('开启后，对话检索会在后台为未归档节点建立向量索引；向量不可用时退回关键词检索。设置页内搜索始终只做本地只读关键词检索。'),
            data.embed && h('div', { style: style.row },
              para(data.embed.vectors
                ? `向量库 ${data.embed.vectors.count} 条（${data.embed.vectors.model || '未知模型'}，维度 ${data.embed.vectors.dim ?? 0}）${data.embed.issue ? '，' + data.embed.issue : ''}`
                : `向量库尚未加载（首次检索后才会读取索引）${data.embed.issue ? '，' + data.embed.issue : ''}`),
              button('重建向量索引', () => run(async () => { await request('vectors/rebuild', {}); await refresh(); setNotice('向量索引已重建。') }), busy || !data.settings.embedEnabled)),
            dangerousChange && h('label', { style: style.row },
              h('input', { type: 'checkbox', checked: dangerConfirmed, onChange: (event) => setDangerConfirmed(event.target.checked), disabled: busy }),
              '我已核对采集/整理外发范围及本机可执行路径、密钥文件与嵌入接口风险，确认保存上述敏感设置'),
            h('div', { style: style.row },
              button('保存设置', () => run(async () => {
                const body = { settings: buildSettingsPayload(), ...(dangerousChange ? { confirmDangerous: true } : {}) }
                const { settings } = await request('settings', body)
                fill(settings)
                await refresh()
                setNotice('记忆库设置已保存。')
              }), busy || (routeChanged && !routeSelectable) || (dangerousChange && !dangerConfirmed)),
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
                  const detail = await request(`read?${parameter}`)
                  setForgetConfirmed(false)
                  setSelected({ ...detail, targetPath: hit.path || null, targetEpisodeId: hit.id || null })
                }), busy), ' ', hit.path || hit.date)))),
            selected && h('div', { 'data-memex-detail': '', style: style.detail }, selected.episode
              ? `${selected.episode.title}\n${selected.episode.content}\n\n原话：${selected.episode.quote}\n流水来源：${selected.episode.sourceId}`
              : selected.text),
            canForgetSelected && h('div', { style: style.row },
              h('label', { style: style.row },
                h('input', { type: 'checkbox', checked: forgetConfirmed, onChange: (event) => setForgetConfirmed(event.target.checked), disabled: busy }),
                selected.targetPath
                  ? '确认将此节点整节点归档并写入墓碑（保留原文件备份，尝试屏蔽同源自动记事；已生成的日/周/月小结概述不自动改写）'
                  : '确认屏蔽此条记事并从正式节点摘除对应标记片段（无剩余片段的自动节点将整节点归档；日/周/月小结概述不自动改写）'),
              button('遗忘此条记忆', () => run(async () => {
                const payload = selected.targetPath ? { confirm: true, path: selected.targetPath } : { confirm: true, episodeId: selected.targetEpisodeId }
                const res = await request('forget', payload)
                setSelected(null)
                setForgetConfirmed(false)
                if (query.trim()) {
                  const { hits: matches } = await request(`search?episodes=1&q=${encodeURIComponent(query.trim())}`)
                  setHits(matches)
                }
                await refresh()
                setNotice(res.scopeNote || (res.kind === 'node' ? `已归档节点：${res.path}` : `已屏蔽记事：${res.title}`))
              }), busy || !forgetConfirmed))),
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
              }), busy || !confirmed))),
          h('section', { style: style.section }, title('整合提案与重复诊断（不改正式记忆）'),
            para('第一期不调用模型、不改删任何正式记忆节点：「生成整合提案」会把候选队列、哈希链提案与节点快照写入插件数据目录 consolidation/；「预览重复记事」为纯内存只读分析，「保存诊断报告」才会将报告写入数据目录。'),
            data.consolidation && para(`待处理队列 ${data.consolidation.queue ?? 0} 项　账本记录 ${data.consolidation.ledger?.count ?? 0} 条（${data.consolidation.ledger?.ok !== false ? '哈希链完好' : '校验异常'}）`),
            h('div', { style: style.row },
              button('生成整合提案（写数据目录）', () => run(async () => {
                const res = await request('consolidation/run', { confirm: true })
                setConsolidationRun(res)
                await refresh()
                setNotice(`提案生成完成：发现 ${res.scanned?.found ?? 0} 处候选，新增 ${res.planned ?? 0} 条提案（已写入插件数据目录，正式记忆未改动）。`)
              }), busy),
              button('预览重复记事（只读）', () => run(async () => {
                const res = await request('consolidation/episodes')
                setEpisodeDiag(res)
                setNotice(`只读预览完成：共检查 ${res.report?.totals?.episodes ?? 0} 条记事，发现 ${res.report?.totals?.groups ?? 0} 组同引文记事。`)
              }), busy),
              episodeDiag && button('保存诊断报告（写数据目录）', () => run(async () => {
                const res = await request('consolidation/episodes-report', {})
                setEpisodeDiag(res)
                setNotice(`诊断报告已保存：${res.file}`)
              }), busy)),
            consolidationRun && h('div', { 'data-memex-consolidation': '' },
              para(`本次新记提案 ${consolidationRun.planned} 条，队列共 ${consolidationRun.queued} 条；${consolidationRun.memoryUnchanged ? '正式记忆未改动（树哈希一致）' : '警告：记忆目录哈希发生变动'}。`),
              !!consolidationRun.plans?.length && h('details', null, h('summary', null, '查看新增提案'), h('ul', null,
                consolidationRun.plans.map((item) => h('li', { key: item.planId }, `${item.kind}：${(item.targets || []).join('、')}`))))),
            episodeDiag?.report && h('div', { 'data-memex-episode-diag': '' },
              para(`共 ${episodeDiag.report.totals.episodes} 条记事，同引文分组 ${episodeDiag.report.totals.groups} 组` +
                (episodeDiag.report.totals.groups
                  ? '（' + Object.entries(episodeDiag.report.totals.byClassification || {}).map(([k, v]) => `${kindLabels[k] || k} ${v}`).join('、') + '）'
                  : '。')),
              !!episodeDiag.report.groups?.length && h('details', null, h('summary', null, '查看重复引文分组'), h('ul', null,
                episodeDiag.report.groups.slice(0, 30).map((group, idx) => h('li', { key: `${idx}-${group.quote.slice(0, 16)}` },
                  `[${kindLabels[group.classification] || group.classification}] 「${group.quote.slice(0, 40)}」— ${group.reason}`)))))))
      )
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
