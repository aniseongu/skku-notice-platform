import { useEffect, useRef, useState } from 'react';
import { CLUB_BODY_MAX } from './club-apply';
import { CLUB_PHOTO_MAX, shrinkPhoto, type ClubPhoto, type PhotoResult } from './club-photo';
import { GHOST_BUTTON, NOTE_TEXT, SETTINGS_INPUT } from './cls';

const LABEL = 'grid gap-[4px] text-[13px] font-medium text-ink-2';
export type SendPhotos = (noticeId: string, photos: readonly ClubPhoto[], alive: () => boolean) => Promise<PhotoResult>;

/** 올리기 창(학생·공식 공고)이 함께 쓰는 사진 상태. 창이 닫히면 올리기를 멈추고 미리보기 주소를 푼다. */
export function useClubPhotos() {
  const [photos, setPhotos] = useState<ClubPhoto[]>([]);
  const [preparing, setPreparing] = useState(false);
  const [note, setNote] = useState('');
  const [result, setResult] = useState<PhotoResult | null>(null);
  const list = useRef<ClubPhoto[]>([]);
  const alive = useRef(true);
  const nextId = useRef(0);
  list.current = photos;
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; for (const photo of list.current) URL.revokeObjectURL(photo.preview); };
  }, []);
  const add = async (files: File[]) => {
    setNote(''); setPreparing(true);
    let room = CLUB_PHOTO_MAX - list.current.length;
    let problem = files.length > room ? `사진은 ${CLUB_PHOTO_MAX}장까지 넣을 수 있습니다` : '';
    for (const file of files) {
      if (room <= 0) break;
      try {
        const blob = await shrinkPhoto(file);
        if (!alive.current) return;
        const photo = { id: ++nextId.current, blob, preview: URL.createObjectURL(blob) };
        list.current = [...list.current, photo];
        setPhotos(list.current);
        room--;
      } catch { problem = '열 수 없는 사진이 있습니다. JPG나 PNG 사진을 골라 주세요'; }
    }
    if (alive.current) { setNote(problem); setPreparing(false); }
  };
  const remove = (id: number) => {
    const photo = list.current.find((item) => item.id === id);
    if (photo) URL.revokeObjectURL(photo.preview);
    list.current = list.current.filter((item) => item.id !== id);
    setPhotos(list.current);
    setNote('');
  };
  /** 남은 사진을 올리고 모두 붙었으면 true. 창이 닫혔으면 null. */
  const send = async (noticeId: string, upload: SendPhotos): Promise<boolean | null> => {
    setResult(null);
    const next = await upload(noticeId, list.current, () => alive.current);
    if (!alive.current) return null;
    list.current = [...list.current];
    setPhotos(list.current);
    setResult(next.failed ? next : null);
    return next.failed === 0;
  };
  return { photos, preparing, note, result, add, remove, send, left: () => list.current.filter((photo) => !photo.done).length };
}

/** 본문과 사진 칸(사진이 있으면 본문은 비워도 된다). posted면 글은 이미 올라갔으므로 사진 빼기만 된다. */
export function ClubStoryFields({ body, onBody, error, store, posted }: { body: string; onBody: (value: string) => void; error?: string; store: ReturnType<typeof useClubPhotos>; posted: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return <>
    <label className={LABEL}>본문
      <textarea aria-invalid={error ? true : undefined} aria-describedby={error ? 'club-body-error' : undefined} className={`${SETTINGS_INPUT} min-h-[120px] w-full resize-y leading-[22px]`} rows={5} maxLength={CLUB_BODY_MAX} disabled={posted} value={body}
        placeholder="어떤 활동을 하는지, 어떤 사람을 찾는지 적어 주세요" onChange={(event) => onBody(event.currentTarget.value)} />
      <span className="font-normal text-ink-3">링크와 전화번호, 메일 주소는 지워집니다</span>
      {error ? <span id="club-body-error" role="alert" className="text-[13px] leading-[19px] text-danger">{error}</span> : null}
    </label>
    <div className="grid gap-[8px]" role="group" aria-label="사진">
      <span className="text-[13px] font-medium text-ink-2">사진 (선택) · {store.photos.length}/{CLUB_PHOTO_MAX}장</span>
      <span className="text-[13px] leading-[19px] text-ink-3">다른 학생에게 보입니다. 얼굴이나 연락처가 담긴 사진은 주의해 주세요</span>
      {store.photos.length ? <ul className="m-0 grid list-none grid-cols-3 gap-[8px] p-0 min-[720px]:grid-cols-5">
        {store.photos.map((photo, index) => <li key={photo.id} className="relative aspect-square min-w-0">
          <img className="h-full w-full rounded-sm bg-sunken object-cover" src={photo.preview} alt={`고른 사진 ${index + 1}`} />
          {photo.done ? <span className="absolute bottom-[4px] left-[4px] rounded-sm bg-surface px-[6px] text-[12px] font-semibold text-accent">올렸습니다</span>
            : <button type="button" className="absolute top-0 right-0 flex size-[44px] cursor-pointer items-start justify-end border-0 bg-transparent p-[4px]" aria-label={`사진 ${index + 1} 빼기`} onClick={() => store.remove(photo.id)}>
              <span aria-hidden="true" className="flex size-[24px] items-center justify-center rounded-full border border-line bg-surface text-[16px] leading-none text-ink">×</span>
            </button>}
        </li>)}
      </ul> : null}
      {!posted && store.photos.length < CLUB_PHOTO_MAX ? <button type="button" className={`${GHOST_BUTTON} justify-self-start`} disabled={store.preparing} aria-busy={store.preparing} onClick={() => input.current?.click()}>사진 고르기</button> : null}
      <input ref={input} type="file" accept="image/*" multiple hidden onChange={(event) => { const files = [...(event.currentTarget.files ?? [])]; event.currentTarget.value = ''; void store.add(files); }} />
      {store.note ? <p role="alert" className={NOTE_TEXT}>{store.note}</p> : null}
    </div>
  </>;
}

/** 글은 올라갔고 사진이 남았을 때의 안내. */
export function photoFailureText(store: ReturnType<typeof useClubPhotos>): string {
  return store.result ? `글은 올렸습니다. 사진 ${store.result.failed}장은 올리지 못했습니다. ${store.result.message}` : '';
}
