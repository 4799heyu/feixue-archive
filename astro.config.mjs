import { defineConfig } from 'astro/config';
import tailwind from '@astrojs/tailwind';

// https://astro.build/config
export default defineConfig({
  integrations: [tailwind()],
  // 静态托管平台按目录形式输出，并统一使用尾随斜杠的 URL
  trailingSlash: 'always',
  build: { format: 'directory' },
});
