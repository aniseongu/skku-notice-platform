import { useEffect, useId, useState, type MutableRefObject } from 'react';
import { CLUB_CATEGORIES, CLUB_NAME_MAX, EMPTY_CLUB_FORM, editForm, validateClubForm, type ClubCategory, type ClubForm, type ClubFormErrors, type MyClubPost } from './club-apply';
import { GHOST_BUTTON, NOTE_TEXT, SETTINGS_INPUT, SOLID_BUTTON } from './cls';
import { CLUB_ERROR, CLUB_LABEL, ClubPostFields } from './club-post-fields';
import { photoFailureText, useClubPhotos, type SendPhotos } from './club-story-fields';
import { OverlaySheet } from './overlay-sheet';
import { SegmentedChoice } from './segmented-choice';

export type ClubSubmitResult = { ok: true; noticeId?: string } | { ok: false; message: string };
export interface OwnClub { id: number; name: string }
const OTHER = 'other';

/** 모집 공고 올리기·고치기 창. 올린 글은 관리자가 확인한 뒤 다른 학생에게 보인다(작성자는 어디에도 보이지 않는다).
 *  글을 먼저 보내고 사진을 붙이며, 사진만 다시 올릴 수 있다. 승인된 운영진(own)의 자기 동아리 공식 공고는 바로 올라간다. */
export function ClubSubmitSheet({ backRef, names, own, editing = null, onSubmit, onOfficial, onLoadLast, onPhotos, onDone, onClose }: {
  /** 뒤로 가기를 창이 받는다. 참이면 창을 남긴 것(버릴지 묻는 중)이다. */
  backRef: MutableRefObject<(() => boolean) | null>;
  names: readonly { name: string }[] | null;
  own: readonly OwnClub[];
  /** 고치는 내 글. onSubmit이 고친 내용을 보낸다. */
  editing?: MyClubPost | null;
  /** hasPhotos면 창을 닫지 않고 글 번호를 돌려준다. */
  onSubmit: (form: ClubForm, hasPhotos: boolean) => Promise<ClubSubmitResult>;
  onOfficial: (clubId: number, form: ClubForm, hasPhotos: boolean) => Promise<ClubSubmitResult>;
  onLoadLast: (clubId: number) => Promise<Partial<ClubForm> | null>;
  onPhotos: SendPhotos;
  onDone: () => void;
  onClose: () => void;
}) {
  const [form, setForm] = useState<ClubForm>(() => editing ? editForm(editing) : EMPTY_CLUB_FORM);
  const [errors, setErrors] = useState<ClubFormErrors>({});
  const [serverError, setServerError] = useState('');
  const [busy, setBusy] = useState(false);
  const listId = useId();
  const store = useClubPhotos();
  const [posted, setPosted] = useState('');
  // 고르기 전: 내 동아리가 하나뿐이고 아직 아무것도 적지 않았으면 그 동아리를 미리 고른다. 적기 시작하면 그때의 선택을 지킨다
  // (내 동아리 목록이 늦게 와도 학생 올리기가 저절로 공식 공고로 바뀌지 않는다).
  const [picked, setPicked] = useState<string | null>(null);
  const choice = editing ? OTHER : picked ?? (own.length === 1 && !form.name ? String(own[0].id) : OTHER);
  useEffect(() => { if (store.photos.length) setPicked((current) => current ?? choice); }, [store.photos.length]);
  const mine = own.find((club) => String(club.id) === choice);
  const value: ClubForm = mine ? { ...form, name: mine.name } : form;
  // 공개 중인 글과 공식 공고는 동아리 이름·분류를 바꾸지 않는다.
  const locked = !!editing && (!!editing.noticeId || editing.official);
  const official = !!mine || !!editing?.official;
  // 버리면 사라지는 것이 있을 때만 묻는다. 글이 올라간 뒤(사진만 남음)에는 묻지 않는다.
  const [asking, setAsking] = useState(false);
  const initial = editing ? editForm(editing) : EMPTY_CLUB_FORM;
  const dirty = !posted && (store.photos.length > 0 || (Object.keys({ ...initial, ...form }) as (keyof ClubForm)[]).some((key) => (form[key] ?? '') !== (initial[key] ?? '')));
  const requestClose = () => { if (dirty) setAsking(true); else onClose(); };
  backRef.current = () => {
    if (!dirty && !asking) return false;
    setAsking(!asking);
    return true;
  };
  const set = <K extends keyof ClubForm>(key: K, next: ClubForm[K]) => { setPicked((current) => current ?? choice); setForm((current) => ({ ...current, [key]: next })); setErrors((current) => ({ ...current, [key]: undefined })); setServerError(''); };
  const sendPhotos = async (noticeId: string) => {
    setBusy(true);
    const all = await store.send(noticeId, onPhotos);
    if (all === null) return;
    setBusy(false);
    if (all) onDone();
  };
  const submit = async () => {
    if (busy || store.preparing) return;
    if (posted) { await sendPhotos(posted); return; }
    const hasPhotos = store.photos.length > 0;
    // 고칠 때 원래 본문이 없던 글(사진만)은 본문 없이도 된다. 그대로 둔 지난 마감일도 막지 않는다.
    const found = validateClubForm(value, Date.now(), hasPhotos || (!!editing && !editing.body));
    if (editing && value.deadline === editForm(editing).deadline) delete found.deadline;
    if (mine) delete found.name;
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    const result = await (mine ? onOfficial(mine.id, value, hasPhotos) : onSubmit(value, hasPhotos));
    if (!result.ok) { setBusy(false); setServerError(result.message); return; }
    if (hasPhotos && result.noticeId) { setPosted(result.noticeId); await sendPhotos(result.noticeId); return; }
    setBusy(false);
  };
  const loadLast = async (clubId: number) => {
    const last = await onLoadLast(clubId);
    if (last) { setForm((current) => ({ ...current, ...last })); setErrors({}); setServerError(''); }
  };
  const club = locked ? <p className="m-0 text-[15px] leading-[22px] text-ink">{editing!.clubName}</p> : <>
    {own.length && !editing ? <div className="grid gap-[4px]">
      <span className="text-[13px] font-medium text-ink-2">올릴 동아리</span>
      <SegmentedChoice label="올릴 동아리" options={[...own.map((item) => [String(item.id), item.name] as const), [OTHER, '다른 동아리'] as const]} value={choice} onPick={(next) => { setPicked(next); setErrors({}); setServerError(''); }} grid columns={2} touchHeight />
      {mine ? <span className="text-[13px] leading-[19px] text-ink-3">운영진 공식 공고로 올라갑니다</span> : null}
    </div> : null}
    {mine ? null : <>
      <label className={CLUB_LABEL}>동아리 이름
        <input className={`${SETTINGS_INPUT} w-full`} value={form.name} maxLength={CLUB_NAME_MAX} autoComplete="off" list={names?.length ? listId : undefined}
          onChange={(event) => { setPicked(OTHER); set('name', event.currentTarget.value); }} aria-invalid={errors.name ? true : undefined} aria-describedby={errors.name ? 'club-name-error' : undefined} />
        {names?.length ? <datalist id={listId}>{names.map((item) => <option key={item.name} value={item.name} />)}</datalist> : null}
        {errors.name ? <span id="club-name-error" role="alert" className={CLUB_ERROR}>{errors.name}</span> : null}
      </label>
      <div className="grid gap-[4px]">
        <span className="text-[13px] font-medium text-ink-2">분류</span>
        <SegmentedChoice label="분류" options={CLUB_CATEGORIES} value={form.category} onPick={(next) => set('category', next as ClubCategory)} grid columns={2} wideColumns={4} touchHeight noWrap />
      </div>
    </>}
  </>;
  return <><OverlaySheet title={editing ? '모집 공고 고치기' : '모집 공고 올리기'} full onClose={requestClose}>
    <div className="px-[var(--gutter)] pt-[12px] min-[720px]:px-[24px]">
    <p className={`${NOTE_TEXT} mt-[4px]`}>{official ? '다른 학생에게도 보입니다' : editing?.state === 'open' || editing?.state === 'edit_review' ? '확인할 때까지는 지금 글이 보입니다' : '관리자가 확인한 뒤에 다른 학생에게도 보입니다'}</p>
    <form lang="ko" className="mt-[16px] grid grid-cols-[minmax(0,1fr)] gap-[16px]" noValidate onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <ClubPostFields form={value} set={set} errors={errors} store={store} posted={!!posted} club={club} onLoadLast={mine && !editing ? () => { void loadLast(mine.id); } : undefined} />
      {store.result ? <p role="alert" className={CLUB_ERROR}>{photoFailureText(store)}</p> : null}
      {serverError ? <p role="alert" className={CLUB_ERROR}>{serverError}</p> : null}
      {/* 창이 낮거나 키보드가 올라와도 단추가 가려지지 않게 창 아래에 붙인다. */}
      <div className="sticky bottom-0 z-[1] -mt-[4px] grid gap-[8px] border-t border-line bg-surface pt-[12px] pb-[max(16px,env(safe-area-inset-bottom))]">
        {posted && store.result && !store.result.retry ? <button type="button" className={GHOST_BUTTON} onClick={onClose}>확인</button>
          : <button type="submit" className={SOLID_BUTTON} disabled={busy || store.preparing} aria-busy={busy}>{posted && !busy ? '사진 다시 올리기' : editing ? '고치기' : '올리기'}</button>}
      </div>
    </form>
    </div>
  </OverlaySheet>
  {asking ? <OverlaySheet title={editing ? '고친 내용을 버릴까요?' : '쓰던 글을 버릴까요?'} centered onClose={() => setAsking(false)}>
    <div className="mt-[20px] grid grid-cols-2 gap-[8px]">
      <button type="button" className={`${GHOST_BUTTON} min-h-[48px]`} onClick={() => setAsking(false)}>계속 쓰기</button>
      <button type="button" className="solid-button danger inline-flex min-h-[48px] items-center justify-center whitespace-nowrap rounded-md border-0 bg-danger-fill px-[16px] text-[15px] font-semibold text-[oklch(0.99_0.005_25)] select-none [@media(hover:hover)]:hover:bg-[color-mix(in_oklch,var(--danger-fill)_88%,var(--text))] active:bg-[color-mix(in_oklch,var(--danger-fill)_88%,var(--text))]" onClick={onClose}>버리기</button>
    </div>
  </OverlaySheet> : null}</>;
}
