/** @type {import('tailwindcss').Config} */
export default {
  content: ['./src/**/*.{astro,html,js,jsx,md,mdx,svelte,ts,tsx,vue}'],
  theme: {
    extend: {
      colors: {
        // 雪花蓝 —— 页面背景
        snowblue: '#D7F0FF',
        // 羽翼白 —— 卡片背景
        wingwhite: '#FFFFFF',
        // 深灰色 —— 正文
        textdark: '#1F2937',
        // 深蓝色 —— 标题与强调，呼应雪花蓝
        textblue: '#1E3A8A',
      },
    },
  },
  plugins: [],
};
