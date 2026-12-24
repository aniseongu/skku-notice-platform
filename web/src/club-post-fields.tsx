import type { ReactNode } from 'react';
import { CLUB_TITLE_MAX, clubTitle, type ClubForm, type ClubFormErrors } from './club-apply';
import { ClubStoryFields, type useClubPhotos } from './club-story-fields';
import { SETTINGS_INPUT, TEXT_BUTTON } from './cls';
import { SwitchRow } from './ui';

export const CLUB_LABEL = 'grid gap-[4px] text-[13px] font-medium text-ink-2';
export const CLUB_ERROR = 'm-0 text-[13px] leading-[19px] text-danger';

/** 학생 올리기와 공식 공고가 함께 쓰는 입력 칸. 순서는 제목 → 고르는 정보 → 본문 → 사진 → 선택 링크다.
 *  club은 동아리를 정하는 칸(이름·분류·내 동아리)이고 고르는 정보의 맨 앞에 온다. posted면 글은 올라갔고 사진만 남았다. */
export function ClubPostFields({ form, set, errors, store, posted, club, onLoadLast }: {
  form: ClubForm;
  set: <K extends keyof ClubForm>(key: K, value: ClubForm[K]) => void;
  errors: ClubFormErrors;
  store: ReturnType<typeof useClubPhotos>;
  posted: boolean;
  club?: ReactNode;
  onLoadLast?: () => void;
}) {
  const tomorrow = new Date(Date.now() + 9 * 3600_000 + 86_400_000).toISOString().slice(0, 10);
  const field = (key: keyof ClubFormErrors) => errors[key] ? { 'aria-invalid': true, 'aria-describedby': `club-${key}-error` } : {};
  const error = (key: keyof ClubFormErrors) => errors[key] ? <span id={`club-${key}-error`} role="alert" className={CLUB_ERROR}>{errors[key]}</span> : null;
  return <>
    <fieldset className="m-0 grid min-w-0 gap-[16px] border-0 p-0" disabled={posted}>
      {onLoadLast ? <div className="flex justify-end"><button type="button" className={`${TEXT_BUTTON} -mr-[8px]`} onClick={onLoadLast}>지난 공고 불러오기</button></div> : null}
      <label className={CLUB_LABEL}>제목
        <input className={`${SETTINGS_INPUT} w-full`} value={clubTitle(form)} maxLength={CLUB_TITLE_MAX} autoComplete="off" placeholder="예: 로봇 동아리 부원 모집"
          onChange={(event) => set('title', event.currentTarget.value)} {...field('title')} />
        {error('title')}
      </label>
      {club}
      <div className="grid gap-[8px]">
        <SwitchRow checked={form.alwaysOpen} onChange={(next) => set('alwaysOpen', next)} label="상시 모집" />
        {form.alwaysOpen ? null : <label className={CLUB_LABEL}>마감일
          <input type="date" lang="ko" className={`${SETTINGS_INPUT} w-full`} value={form.deadline} min={tomorrow} onChange={(event) => set('deadline', event.currentTarget.value)} {...field('deadline')} />
          {error('deadline')}
        </label>}
      </div>
    </fieldset>
    <ClubStoryFields body={form.body} onBody={(value) => set('body', value)} error={errors.body} store={store} posted={posted} />
    <fieldset className="m-0 grid min-w-0 gap-[16px] border-0 p-0" disabled={posted}>
      <label className={CLUB_LABEL}>지원 링크 (선택)
        <input type="url" inputMode="url" className={`${SETTINGS_INPUT} w-full`} placeholder="https://forms.gle/…" autoComplete="off" value={form.applyUrl}
          onChange={(event) => set('applyUrl', event.currentTarget.value)} {...field('applyUrl')} />
        {error('applyUrl')}
      </label>
      <label className={CLUB_LABEL}>인스타그램 게시물 링크 (선택)
        <input type="url" inputMode="url" className={`${SETTINGS_INPUT} w-full`} placeholder="https://www.instagram.com/p/…" autoComplete="off" value={form.instagramUrl}
          onChange={(event) => set('instagramUrl', event.currentTarget.value)} {...field('instagramUrl')} />
        {error('instagramUrl')}
      </label>
    </fieldset>
  </>;
}
