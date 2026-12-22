// Supabase Edge Function `ops`: 관리자 전용 운영 작업. 지금은 에브리타임 세션 다시 연결(everytime_session) 하나.
// 필요한 비밀: EVERYTIME_SESSION_KEY(32바이트 base64url, BYOK_MASTER_KEY와 다른 값). SUPABASE_* 는 플랫폼이 넣는다.
// 배포 시 JWT 검증을 켠 상태(기본값)로 둔다.
import { createClient } from 'jsr:@supabase/supabase-js@2.119.0';
import { importSessionKey } from './crypto.ts';
import { validateSession } from './everytime.ts';
import { handle } from './handler.ts';

const url = Deno.env.get('SUPABASE_URL')!;
const anon = Deno.env.get('SUPABASE_ANON_KEY')!;
const service = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
const sessionKey = await importSessionKey(Deno.env.get('EVERYTIME_SESSION_KEY') ?? '');

Deno.serve((req) => handle(req, {
  sessionKey,
  async userFromAuthorization(authorization) {
    if (!authorization?.startsWith('Bearer ')) return null;
    const client = createClient(url, anon, { global: { headers: { Authorization: authorization } }, auth: { persistSession: false } });
    const { data, error } = await client.auth.getUser();
    return error ? null : data.user?.id ?? null;
  },
  async isAdmin(userId) {
    const { data, error } = await service.from('admin_users').select('user_id').eq('user_id', userId).maybeSingle();
    if (error) throw error;
    return !!data;
  },
  async rateLimit(userId, action, limit) {
    const { data, error } = await service.rpc('ops_rate_limit_hit', { p_user: userId, p_action: action, p_limit: limit, p_window: '1 hour' });
    if (error) throw error;
    return data === true;
  },
  validateEverytime: (cookies, userAgent) => validateSession(cookies, userAgent),
  async saveSecret(name, ciphertext, userId) {
    const { error } = await service.from('ops_secrets').upsert({ name, ciphertext, updated_at: new Date().toISOString(), updated_by: userId }, { onConflict: 'name' });
    if (error) throw error;
  },
  async clearBackoff() {
    const { error } = await service.from('club_collection_state').delete().eq('key', 'everytime-club-backoff');
    if (error) throw error;
  },
}));
