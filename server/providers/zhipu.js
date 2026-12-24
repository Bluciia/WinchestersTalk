// 智谱 GLM 适配器（OpenAI 兼容协议）
// 官方端点：https://open.bigmodel.cn/api/paas/v4  (国内)
// 国际端点：https://api.z.ai/api/paas/v4          （在设置里改 Base URL 即可切换）
// 鉴权：Authorization: Bearer <Key>，Key 只存后端 .env
import { openAICompatibleStream } from './openai.js';

const DEFAULT_BASE = 'https://open.bigmodel.cn/api/paas/v4';

async function* stream(opts) {
  // 不发 stream_options（部分 GLM 端点不接受额外参数；usage 从末 chunk 的 usage 字段读取，
  // openAICompatibleStream 的通用解析已覆盖）
  // 关键：留空时必须回落到智谱自己的端点，而不是共用代码里 OpenAI 的默认地址
  yield* openAICompatibleStream({ ...opts, baseUrl: opts.baseUrl || DEFAULT_BASE, streamOptions: false });
}

export const zhipuProvider = {
  id: 'zhipu',
  label: '智谱 GLM',
  envKey: 'ZHIPU_API_KEY',
  envKeys: ['ZHIPU_API_KEY', 'GLM_API_KEY', 'ZHIPUGLM_API_KEY'],
  defaultBaseUrl: DEFAULT_BASE,
  defaultModel: 'glm-4.6',
  models: ['glm-4.6', 'glm-4.5', 'glm-4.5-air', 'glm-4-flash', 'glm-4-plus'],
  baseUrlHint: '国内 https://open.bigmodel.cn/api/paas/v4 ｜ 国际 https://api.z.ai/api/paas/v4',
  stream,
};
