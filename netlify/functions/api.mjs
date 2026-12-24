// Netlify Function：/api/* 全部路由到平台无关核心（与本地 Node 服务器同一份代码）
// 挂载方式见 netlify.toml 的 config.path（Netlify Functions v2）
import { handleApiRequest } from '../../server/core.js';

export default async (req) => handleApiRequest(req);

export const config = {
  path: '/api/*',
};
