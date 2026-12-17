let z
try {
  const mod = await import('@deepseek-ai/schemastery')
  z = mod.default ?? mod
} catch {
  // 允许在未安装宿主 node_modules 的干净解包目录中直接加载入口运行离线回归测试；宿主内始终解析真实 schemastery。
  const field = (meta) => ({
    ...meta,
    default: (val) => field({ ...meta, default: val }),
    description: (desc) => field({ ...meta, description: desc }),
  })
  z = {
    object: (dict) => field({ type: 'object', dict }),
    string: () => field({ type: 'string' }),
    boolean: () => field({ type: 'boolean' }),
  }
}

export const Config = z.object({
  root: z.string().default('').description('记忆库 Markdown 与流水的本机绝对路径'),
  dataDir: z.string().default('').description('该宿主实例独立的设置、整理结果及备份目录'),
  captureEnabled: z.boolean().default(false),
  organizeEnabled: z.boolean().default(false),
  autoDecay: z.boolean().default(false),
  dailySummary: z.boolean().default(true),
  embedEnabled: z.boolean().default(false),
  embedPython: z.string().default('').description('跑嵌入模型的 python.exe 绝对路径（留空则关闭向量检索）'),
  embedModel: z.string().default('').description('本地嵌入模型目录，例如 /models/Qwen3-Embedding-0.6B'),
  embedProvider: z.string().default('local').description('向量来源：local=本机 python 模型；dashscope=阿里云百炼嵌入接口'),
  embedKeyEnv: z.string().default('BAILIAN_API_KEY').description('走百炼时读取的环境变量名（key 不写进配置）'),
  embedRemoteModel: z.string().default('text-embedding-v4').description('百炼嵌入模型名'),
  embedBaseUrl: z.string().default('https://dashscope.aliyuncs.com/compatible-mode/v1').description('百炼 OpenAI 兼容接口地址'),
  embedKeyFile: z.string().default('').description('从哪个文件读 BAILIAN_API_KEY（留空读 ~/.dsh/.env）'),
  memoryProvider: z.string().default(''),
  memoryModel: z.string().default(''),
})
