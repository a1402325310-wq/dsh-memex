/**
 * 整合器的只读门面（v0.7.0 第一期）。
 *
 * 原则：第一期整合器只能看，不能写。这里不把 core 交给调用方，
 * 只暴露读取方法——写操作在接口层就不存在，写错了也写不进去。
 */
export function createReader(core) {
  if (!core || typeof core !== 'object') throw new Error('缺少 core')
  const reader = Object.freeze({
    root: core.root,
    dataDir: core.dataDir,
    count: () => core.nodeCount(),
    indexText: () => core.indexText(),
    list: () => core.listNodes(),
    read: (relative) => core.readNode(relative),
    info: (relative) => core.nodeInfo(relative),
    search: (query, options) => core.searchDetailed(query, options),
    corpus: () => core.corpus(),
    listEpisodes: () => core.listEpisodes(),
  })
  return reader
}