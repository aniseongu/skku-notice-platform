// 관리자 사이트 빌드. 본 사이트(vite.config.ts)와 입력·출력·배포를 나눠 본 사이트 번들에 한 줄도 섞이지 않게 한다.
// 서비스 워커·PWA 없이 정적 파일만 만든다. 배포: npm run build:admin → wrangler pages deploy dist-admin.
import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  base: '/',
  publicDir: 'admin-public',
  build: {
    target: 'es2022', assetsDir: 'code', outDir: 'dist-admin', emptyOutDir: true,
    rollupOptions: { input: 'admin.html' },
  },
  plugins: [tailwindcss()],
  server: { port: 5182, strictPort: true },
  preview: { port: 5182, strictPort: true },
});
