import { createClient } from '@supabase/supabase-js';
import { createRoot } from 'react-dom/client';
import './admin.css';
import { AdminApp } from './admin-app';

// 본 사이트와 같은 공개 값(publishable key)만 쓴다. 관리자 데이터는 DB 함수가 관리자 계정인지 확인한 뒤에만 준다.
// ../auth를 가져오면 본 사이트의 클라이언트가 하나 더 생겨서 여기서 따로 만든다(같은 검사).
function adminClient(url: string | undefined, key: string | undefined) {
  if (!url || !key || !key.startsWith('sb_publishable_')) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname))) return null;
    return createClient(url, key, { auth: { flowType: 'pkce' } });
  } catch { return null; }
}

createRoot(document.getElementById('admin')!).render(
  <AdminApp client={adminClient(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY)} />,
);
