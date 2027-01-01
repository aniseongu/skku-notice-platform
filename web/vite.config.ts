// 출처: https://github.com/pwa-builder/pwa-starter/blob/main/vite.config.ts
// 스타터는 public/sw.js에 Workbox CDN을 불러오지만, 여기서는 generateSW로 서비스 워커를 빌드 때 만든다.
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';
import tailwindcss from '@tailwindcss/vite';
import { APP_NAME } from './src/brand';
import { execSync } from 'node:child_process';

// 설정에 보이는 버전(커밋 앞 7자리). 휴대폰이 예전 캐시를 쓰는지 바로 구분하려고 둔다. Cloudflare Pages 빌드는 CF_PAGES_COMMIT_SHA를 준다.
const appVersion = (() => {
  const sha = process.env.CF_PAGES_COMMIT_SHA;
  if (sha) return sha.slice(0, 7);
  try { return execSync('git rev-parse --short=7 HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return 'dev'; }
})();

export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(appVersion) },
  // GitHub Pages 하위 경로(/<저장소>/)에서도 열리도록 상대 경로로 낸다.
  base: './',
  build: { target: 'es2022', assetsDir: 'code' },
  plugins: [
    tailwindcss(),
    VitePWA({
      // prompt: 새 서비스 워커는 설치만 하고 기다린다. 이용 중에 화면이 저절로 바뀌지 않게 사용자가 누를 때(또는 앱을 닫았다 열 때) 적용한다.
      registerType: 'prompt',
      injectRegister: null,
      includeAssets: ['favicon.svg', 'icon.svg', 'apple-touch-icon*.png', 'icon-48*.png', 'icons/sprite.svg'],
      manifest: {
        id: './',
        name: APP_NAME,
        short_name: APP_NAME,
        description: '성균관대 본교와 학과의 공지, 장학 소식을 한곳에서 확인하세요. 인턴·현장실습 공고와 동아리·학회 모집 글도 함께 볼 수 있고, 저장한 공지는 마감 전에 알림을 보내 드립니다.',
        lang: 'ko',
        start_url: './',
        scope: './',
        display: 'standalone',
        // Windows에서 설치하면 제목 표시줄 자리까지 앱이 쓴다(pwa-starter와 같음).
        display_override: ['window-controls-overlay', 'standalone'],
        launch_handler: { client_mode: 'focus-existing' },
        // 방향을 지정하지 않아 OS의 자동 회전과 회전 잠금을 따른다.
        background_color: '#f3f7f5',
        theme_color: '#f3f7f5',
        categories: ['education', 'productivity'],
        icons: [
          { src: 'icon-48.png', sizes: '48x48', type: 'image/png' },
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          // 안드로이드 테마 아이콘(One UI 포함)이 배경색에 맞춰 칠하는 흰 실루엣. 다크 모드 대응은 런처가 한다.
          { src: 'icon-monochrome-512.png', sizes: '512x512', type: 'image/png', purpose: 'monochrome' },
        ],
        // 설치 창(안드로이드, PC Chrome)에 보이는 화면 미리보기. 정식 주소에서 찍은 실제 화면이다.
        screenshots: [
          { src: 'screenshots/phone.png', sizes: '794x1782', type: 'image/png', form_factor: 'narrow', label: '성균관대 공지 목록' },
          { src: 'screenshots/desktop.png', sizes: '1425x900', type: 'image/png', form_factor: 'wide', label: '목록과 상세를 함께 보는 PC 화면' },
        ],
        shortcuts: [
          { name: '성대 공지', url: './?tab=all', icons: [{ src: 'icon-192.png', sizes: '192x192' }] },
          { name: '마감순 보기', url: './?tab=all&sort=deadline', icons: [{ src: 'icon-192.png', sizes: '192x192' }] },
          { name: '인턴 공고', url: './?tab=intern', icons: [{ src: 'icon-192.png', sizes: '192x192' }] },
          { name: '현장실습', url: './?tab=coop', icons: [{ src: 'icon-192.png', sizes: '192x192' }] },
          { name: '저장', url: './?tab=saved', icons: [{ src: 'icon-192.png', sizes: '192x192' }] },
        ],
      },
      workbox: {
        importScripts: ['push-handler.js', 'purge-legacy-cache.js'],
        globPatterns: ['**/*.{html,js,css,svg,png}', 'fonts/*.woff2'],
        // 암호화 라이브러리(약 420KB)는 설정에서 키를 저장할 때만 불러오므로 미리 저장하지 않는다.
        globIgnores: ['**/libsodium*.js', '**/admin-console*.js', '**/*-dark.png', '**/icons/notify/**', '**/screenshots/**', '**/{terms,privacy}-20*.html'],
        navigateFallback: 'index.html',
        // 구글 연결에서 돌아오는 페이지는 주소 뒤에 code가 붙어 미리 저장본과 안 맞는다. 첫 화면으로 바꾸지 않는다.
        navigateFallbackDenylist: [/\/api\//, /\/(?:terms|privacy)-20/],
        runtimeCaching: [
          {
            urlPattern: /^https:\/\/lh3\.googleusercontent\.com\//,
            handler: 'CacheFirst',
            options: {
              cacheName: 'google-avatars',
              // 불투명 응답은 브라우저가 큰 용량으로 셈하므로 계정 사진 몇 장만 둔다.
              expiration: { maxAgeSeconds: 30 * 24 * 60 * 60, maxEntries: 3 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          {
            // Pretendard 글꼴 조각은 파일 이름이 바뀌지 않으므로 캐시 우선.
            urlPattern: ({ url }) => url.pathname.endsWith('.woff2'),
            handler: 'CacheFirst',
            options: { cacheName: 'fonts', expiration: { maxEntries: 120 } },
          },
        ],
      },
    }),
  ],
});
