// 用户这句话提到过去时，给本轮系统提示加一条「必须先搜」的硬提醒。
export const MEMORY_TRIGGER = /上次|上回|以前|之前|还记得|记得|那会儿|那阵子|昨天|前天|上周|曾经|说过|答应过|当时|好久/u

export function nudgeFor(text) {
  const hit = MEMORY_TRIGGER.exec(String(text || '').slice(0, 400))
  if (!hit) return ''
  return `用户这句提到了过去（「${hit[0]}」），回答前先调 memex_search，拿句子里的人/事/物当关键词；查不到再如实说没记过。`
}
