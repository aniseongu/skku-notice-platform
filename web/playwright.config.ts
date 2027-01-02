import { defineConfig, devices } from '@playwright/test';

const ADMIN_SPEC = /(admin-settings|service-restriction|club-entry|policy-notice)\.spec\.ts/;
const ADMIN_URL = 'http://127.0.0.1:5191';
// OCI 서버에 연결한 빌드에서만 뜨는 안내(policy-notice.spec)용. 이 주소의 요청은 시험이 모두 가로챈다.
const SERVER_URL = 'http://127.0.0.1:5192';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  use: { baseURL: 'http://127.0.0.1:5173' },
  projects: [
    { name: 'mobile', testIgnore: ADMIN_SPEC, use: { ...devices['Desktop Chrome'], viewport: { width: 390, height: 844 } } },
    { name: 'desktop', testIgnore: ADMIN_SPEC, use: { ...devices['Desktop Chrome'], viewport: { width: 1366, height: 768 } } },
    // 로그인한 계정이 있어야 하는 시험(관리자 설정, 서비스 제한, 동아리 탭 진입, 약관 안내)은, 가짜 Supabase 주소로 띄운 두 번째 서버(5191)에서 요청을 모두 가로채 돌린다.
    { name: 'admin-mobile', testMatch: ADMIN_SPEC, use: { ...devices['Desktop Chrome'], baseURL: ADMIN_URL, viewport: { width: 390, height: 844 } } },
    { name: 'admin-desktop', testMatch: ADMIN_SPEC, use: { ...devices['Desktop Chrome'], baseURL: ADMIN_URL, viewport: { width: 1366, height: 768 } } },
  ],
  // 로그인 화면이 앱 전체를 막으므로, e2e는 Supabase 환경 변수를 비워 로그인 없는 개발 모드로 띄운다(.env.local이 있어도 셸 값이 이긴다).
  webServer: [
    { command: 'VITE_SUPABASE_URL= VITE_SUPABASE_PUBLISHABLE_KEY= npm run dev -- --host 127.0.0.1', url: 'http://127.0.0.1:5173', reuseExistingServer: !process.env.CI, timeout: 30000 },
    { command: 'VITE_SUPABASE_URL=https://mock-admin.supabase.co VITE_SUPABASE_PUBLISHABLE_KEY=sb_publishable_mock npm run dev -- --host 127.0.0.1 --port 5191 --strictPort', url: ADMIN_URL, reuseExistingServer: !process.env.CI, timeout: 30000 },
    { command: 'VITE_SUPABASE_URL=https://skku-notice-db.asw3521.workers.dev VITE_SUPABASE_PUBLISHABLE_KEY=sb_publishable_mock npm run dev -- --host 127.0.0.1 --port 5192 --strictPort', url: SERVER_URL, reuseExistingServer: !process.env.CI, timeout: 30000 },
  ],
});
