// 服务商注册表（顺序即设置页卡片顺序，国内可直连的排前面）
import { openaiProvider } from './openai.js';
import { anthropicProvider } from './anthropic.js';
import { geminiProvider } from './gemini.js';
import { zhipuProvider } from './zhipu.js';
import { deepseekProvider } from './deepseek.js';
import { getStoredKey } from '../lib/keys.js';

export const providers = {
  zhipu: zhipuProvider,
  deepseek: deepseekProvider,
  openai: openaiProvider,
  anthropic: anthropicProvider,
  gemini: geminiProvider,
};

export function getProvider(id) {
  return providers[id] || null;
}

// Key 来源：环境变量（.env）> 网页端保存的 Key（config.local.json）
export function providerApiKey(p) {
  const envs = p.envKeys && p.envKeys.length ? p.envKeys : [p.envKey];
  for (const k of envs) {
    if (process.env[k]) return process.env[k];
  }
  return getStoredKey(p.id);
}

export function providerStatus() {
  const out = {};
  for (const [id, p] of Object.entries(providers)) {
    out[id] = {
      id,
      label: p.label,
      envKey: p.envKey,
      configured: Boolean(providerApiKey(p)),
      defaultBaseUrl: p.defaultBaseUrl,
      defaultModel: p.defaultModel,
      models: p.models,
      baseUrlHint: p.baseUrlHint || '',
    };
  }
  return out;
}
