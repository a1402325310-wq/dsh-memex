/**
 * 记忆关系索引（预留接口，第二期才启用）。
 *
 * 第一期只把接口占住：类型、空索引、以及"还没开"的明确报错，
 * 免得以后加关系时再改一遍调用方。
 */
export const RELATION_TYPES = Object.freeze([
  'related_to',
  'supplements',
  'duplicates',
  'evolved_from',
  'contradicts',
  'derived_from',
])

export function createRelations() {
  const list = () => []
  return {
    enabled: false,
    types: RELATION_TYPES,
    list,
    add() {
      throw new Error('关系索引预定在第二期启用，第一期只保留接口')
    },
    snapshot() {
      return { version: 1, enabled: false, types: RELATION_TYPES, relations: [] }
    },
  }
}