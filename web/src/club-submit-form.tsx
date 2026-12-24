import { useEffect, useId, useState } from 'react';
import { CLUB_CATEGORIES, CLUB_NAME_MAX, EMPTY_CLUB_FORM, clubTitle, validateClubForm, type ClubCategory, type ClubForm, type ClubFormErrors } from './club-apply';
import { FORM_ACTIONS, GHOST_BUTTON, NOTE_TEXT, SETTINGS_INPUT, SOLID_BUTTON } from './cls';
import { CLUB_ERROR, CLUB_LABEL, ClubPostFields } from './club-post-fields';
import { photoFailureText, useClubPhotos, type SendPhotos } from './club-story-fields';
import { OverlaySheet } from './overlay-sheet';
import { SegmentedChoice } from './segmented-choice';

export type ClubSubmitResult = { ok: true; noticeId?: string } | { ok: false; message: string };
export interface OwnClub { id: number; name: string }
const OTHER = 'other';

/** 모집 공고 올리기 창. 올린 글은 다른 학생에게도 보인다(작성자는 어디에도 보이지 않는다). 글을 먼저 올리고 사진을 붙이며, 사진만 다시 올릴 수 있다.
 *  승인된 운영진(own)은 자기 동아리를 고르면 공식 공고로 올라간다. */
export function ClubSubmitSheet({ names, own, onSubmit, onOfficial, onLoadLast, onPhotos, onDone, onClose }: {
  names: readonly { name: string }[] | null;
  own: readonly OwnClub[];
  /** hasPhotos면 창을 닫지 않고 글 번호를 돌려준다. */
  onSubmit: (form: ClubForm, hasPhotos: boolean) => Promise<ClubSubmitResult>;
  onOfficial: (clubId: number, form: ClubForm, hasPhotos: boolean) => Promise<ClubSubmitResult>;
  onLoadLast: (clubId: number) => Promise<Partial<ClubForm> | null>;
  onPhotos: SendPhotos;
  onDone: () => void;
  onClose: () => void;
}) {
  const [form, setForm] = useState<ClubForm>(EMPTY_CLUB_FORM);
  const [errors, setErrors] = useState<ClubFormErrors>({});
  const [serverError, setServerError] = useState('');
  const [busy, setBusy] = useState(false);
  const listId = useId();
  const store = useClubPhotos();
  const [posted, setPosted] = useState('');
  // 고르기 전: 내 동아리가 하나뿐이고 아직 아무것도 적지 않았으면 그 동아리를 미리 고른다. 적기 시작하면 그때의 선택을 지킨다
  // (내 동아리 목록이 늦게 와도 학생 올리기가 저절로 공식 공고로 바뀌지 않는다).
  const [picked, setPicked] = useState<string | null>(null);
  const choice = picked ?? (own.length === 1 && !form.name ? String(own[0].id) : OTHER);
  useEffect(() => { if (store.photos.length) setPicked((current) => current ?? choice); }, [store.photos.length]);
  const mine = own.find((club) => String(club.id) === choice);
  const value: ClubForm = mine ? { ...form, name: mine.name } : form;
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
    const found = validateClubForm(value, Date.now(), hasPhotos);
    if (mine) delete found.name;
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    const sent = { ...value, title: clubTitle(value).trim() };
    const result = await (mine ? onOfficial(mine.id, sent, hasPhotos) : onSubmit(sent, hasPhotos));
    if (!result.ok) { setBusy(false); setServerError(result.message); return; }
    if (hasPhotos && result.noticeId) { setPosted(result.noticeId); await sendPhotos(result.noticeId); return; }
    setBusy(false);
  };
  const loadLast = async (clubId: number) => {
    const last = await onLoadLast(clubId);
    if (last) { setForm((current) => ({ ...current, ...last })); setErrors({}); setServerError(''); }
  };
  const club = <>
    {own.length ? <div className="grid gap-[4px]">
      <span className="text-[13px] font-medium text-ink-2">올릴 동아리</span>
      <SegmentedChoice label="올릴 동아리" options={[...own.map((item) => [String(item.id), item.name] as const), [OTHER, '다른 동아리'] as const]} value={choice} onPick={(next) => { setPicked(next); setErrors({}); setServerError(''); }} grid columns={2} touchHeight />
      {mine ? <span className="text-[13px] leading-[19px] text-ink-3">운영진 공식 공고로 올라가요</span> : null}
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
  return <OverlaySheet title="모집 공고 올리기" onClose={onClose}>
    <p className={`${NOTE_TEXT} mt-[4px]`}>다른 학생에게도 보여요</p>
    <form lang="ko" className="mt-[16px] grid grid-cols-[minmax(0,1fr)] gap-[16px]" noValidate onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <ClubPostFields form={value} set={set} errors={errors} store={store} posted={!!posted} club={club} onLoadLast={mine ? () => { void loadLast(mine.id); } : undefined} />
      {store.result ? <p role="alert" className={CLUB_ERROR}>{photoFailureText(store)}</p> : null}
      {serverError ? <p role="alert" className={CLUB_ERROR}>{serverError}</p> : null}
      {/* 창이 낮아도 단추가 가려지지 않게 창 아래에 붙인다. 창의 아래 여백까지 덮는다. */}
      <div className={`${FORM_ACTIONS} sticky bottom-[calc(-20px-env(safe-area-inset-bottom))] -mt-[4px] -mb-[calc(20px+env(safe-area-inset-bottom))] border-t border-line bg-surface pt-[12px] pb-[calc(20px+env(safe-area-inset-bottom))]`}>
        <button type="button" className={GHOST_BUTTON} onClick={onClose}>닫기</button>
        {posted && store.result && !store.result.retry ? null : <button type="submit" className={SOLID_BUTTON} disabled={busy || store.preparing} aria-busy={busy}>{posted && !busy ? '사진 다시 올리기' : '올리기'}</button>}
      </div>
    </form>
  </OverlaySheet>;
}
