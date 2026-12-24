// DeepSeek 适配器（OpenAI 兼容协议）
// 官方端点：https://api.deepseek.com（兼容路径 /v1 亦可，无需填写）
// 模型：deepseek-chat（V3 对话）｜ deepseek-reasoner（R1 推理，输出含思维链）
// 鉴权：Authorization: Bearer <Key>，Key 只存后端
import { openAICompatibleStream } from './openai.js';

const DEFAULT_BASE = 'https://api.deepseek.com';

async function* stream(opts) {
  // 留空时回落到 DeepSeek 自己的端点；不发 stream_options（usage 从末 chunk 通用解析）
  yield* openAICompatibleStream({ ...opts, baseUrl: opts.baseUrl || DEFAULT_BASE, streamOptions: false });
}

export const deepseekProvider = {
  id: 'deepseek',
  label: 'DeepSeek',
  envKey: 'DEEPSEEK_API_KEY',
  envKeys: ['DEEPSEEK_API_KEY'],
  defaultBaseUrl: DEFAULT_BASE,
  defaultModel: 'deepseek-chat',
  models: ['deepseek-chat', 'deepseek-reasoner'],
  baseUrlHint: '国内直连 https://api.deepseek.com（一般不用填）',
  stream,
};
