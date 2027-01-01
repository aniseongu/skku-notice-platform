import type { SupabaseClient } from '@supabase/supabase-js';

export const CLUB_PHOTO_MAX = 5;
const PHOTO_BYTES = 1024 * 1024;
const STEPS = [[1280, 0.82], [1280, 0.65], [1024, 0.6]] as const;

/** 올릴 사진 한 장. path는 서버가 발급한 이름, done은 글에 붙었다는 뜻. */
export interface ClubPhoto { id: number; blob: Blob; preview: string; path?: string; done?: boolean }
export interface PhotoResult { failed: number; message: string; retry: boolean }

export function fitSize(width: number, height: number, edge: number): { width: number; height: number } {
  const scale = Math.min(1, edge / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** 기기에서 다시 그려 줄인 JPEG. 위치 같은 EXIF는 사라지고 방향은 그림에 반영된다. 못 여는 파일이면 던진다. */
export async function shrinkPhoto(file: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  try {
    for (const [edge, quality] of STEPS) {
      const canvas = document.createElement('canvas');
      Object.assign(canvas, fitSize(bitmap.width, bitmap.height, edge));
      const context = canvas.getContext('2d');
      if (!context) break;
      context.fillStyle = '#fff'; // 투명한 PNG가 검게 나오지 않게
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (blob && blob.size <= PHOTO_BYTES) return blob;
    }
    throw new Error('photo_too_large');
  } finally { bitmap.close(); }
}

/** 더 눌러도 소용없는 거절. */
const FINAL: Record<string, string> = {
  club_media_post_full: `사진은 글 하나에 ${CLUB_PHOTO_MAX}장까지입니다`,
  club_media_full: '지금은 사진을 더 받을 수 없습니다',
  club_rate_limited: '오늘 올릴 수 있는 사진 수를 넘었습니다',
  club_not_available: '이 글에는 사진을 붙일 수 없습니다. 마감했거나 올린 지 시간이 지났습니다',
};

/** 남은 사진을 한 장씩 올린다. alive가 거짓이 되면(창 닫기·계정 전환) 다음 요청을 보내지 않는다. photos의 path·done을 채운다. */
export async function uploadClubPhotos(client: SupabaseClient | null, noticeId: string, photos: readonly ClubPhoto[], alive: () => boolean): Promise<PhotoResult> {
  let message = '';
  let retry = true;
  for (const photo of photos) {
    if (photo.done) continue;
    if (!alive() || !client) break;
    try {
      // 이름이 있으면 앞선 시도에서 올라갔을 수 있어 확정부터 해 본다. 객체가 없을 때만 올린다.
      if (photo.path) {
        const { error } = await client.rpc('club_media_confirm', { p_notice_id: noticeId, p_path: photo.path });
        if (!error) { photo.done = true; continue; }
        if (!error.message.includes('club_media_missing')) {
          if (error.message.includes('club_media_expired')) photo.path = undefined;
          throw error;
        }
        if (!alive()) break;
      } else {
        const { data, error } = await client.rpc('club_media_reserve', { p_notice_id: noticeId, p_mime: 'image/jpeg' });
        if (error) throw error;
        photo.path = String(data);
        if (!alive()) break;
      }
      const uploaded = await client.storage.from('club-media').upload(photo.path, photo.blob, { contentType: 'image/jpeg', upsert: false });
      if (!alive()) break;
      const failure = uploaded.error as ({ message?: string; statusCode?: string | number } | null);
      if (failure && !(String(failure.statusCode) === '409' || /already exists|duplicate/i.test(failure.message ?? ''))) {
        if (/row-level security|unauthorized/i.test(failure.message ?? '')) photo.path = undefined; // 발급한 이름의 시간이 지났다
        throw failure;
      }
      const { error } = await client.rpc('club_media_confirm', { p_notice_id: noticeId, p_path: photo.path });
      if (error) {
        if (/club_media_(expired|missing)/.test(error.message)) photo.path = undefined;
        throw error;
      }
      photo.done = true;
    } catch (error) {
      const text = (error as { message?: string } | null)?.message ?? '';
      const code = Object.keys(FINAL).find((key) => text.includes(key));
      if (code) { message = FINAL[code]; retry = false; break; }
      if (text.includes('club_media_pending_full')) { message = '올리는 중인 사진이 많습니다. 한 시간 뒤에 다시 올려 주세요'; break; }
      message = '연결을 확인하고 다시 시도해 주세요';
    }
  }
  return { failed: photos.filter((photo) => !photo.done).length, message, retry };
}
