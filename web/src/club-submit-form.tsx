import { useId, useState } from 'react';
import { CLUB_CATEGORIES, CLUB_NAME_MAX, CLUB_SUMMARY_MAX, EMPTY_CLUB_FORM, validateClubForm, type ClubCategory, type ClubForm, type ClubFormErrors } from './club-apply';
import { FORM_ACTIONS, GHOST_BUTTON, NOTE_TEXT, SETTINGS_INPUT, SOLID_BUTTON } from './cls';
import { OverlaySheet } from './overlay-sheet';
import { SegmentedChoice } from './segmented-choice';
import { SwitchRow } from './ui';

const LABEL = 'grid gap-[4px] text-[13px] font-medium text-ink-2';
const ERROR = 'm-0 text-[13px] leading-[19px] text-danger';

/** 모집 공고 올리기 창. 올린 글은 다른 학생에게도 보이므로 이름·마감·링크·한 줄 소개만 받는다(작성자는 어디에도 보이지 않는다). */
export function ClubSubmitSheet({ names, onSubmit, onClose }: {
  names: readonly { name: string }[] | null;
  onSubmit: (form: ClubForm) => Promise<{ ok: true } | { ok: false; message: string }>;
  onClose: () => void;
}) {
  const [form, setForm] = useState<ClubForm>(EMPTY_CLUB_FORM);
  const [errors, setErrors] = useState<ClubFormErrors>({});
  const [serverError, setServerError] = useState('');
  const [busy, setBusy] = useState(false);
  const listId = useId();
  const set = <K extends keyof ClubForm>(key: K, value: ClubForm[K]) => { setForm((current) => ({ ...current, [key]: value })); setErrors((current) => ({ ...current, [key]: undefined })); setServerError(''); };
  const submit = async () => {
    if (busy) return;
    const found = validateClubForm(form);
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    const result = await onSubmit(form);
    setBusy(false);
    if (!result.ok) setServerError(result.message);
  };
  const tomorrow = new Date(Date.now() + 9 * 3600_000 + 86_400_000).toISOString().slice(0, 10);
  const field = (key: keyof ClubFormErrors, id: string) => errors[key] ? { 'aria-invalid': true, 'aria-describedby': id } : {};
  return <OverlaySheet title="모집 공고 올리기" onClose={onClose}>
    <p className={`${NOTE_TEXT} mt-[4px]`}>다른 학생에게도 보여요. 동아리 이름과 마감, 링크만 올려 주세요.</p>
    <form lang="ko" className="mt-[16px] grid grid-cols-[minmax(0,1fr)] gap-[16px]" noValidate onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <label className={LABEL}>동아리 이름
        <input className={`${SETTINGS_INPUT} w-full`} value={form.name} maxLength={CLUB_NAME_MAX} autoComplete="off" list={names?.length ? listId : undefined}
          onChange={(event) => set('name', event.currentTarget.value)} {...field('name', 'club-name-error')} />
        {names?.length ? <datalist id={listId}>{names.map((item) => <option key={item.name} value={item.name} />)}</datalist> : null}
        {errors.name ? <span id="club-name-error" role="alert" className={ERROR}>{errors.name}</span> : null}
      </label>
      <div className="grid gap-[4px]">
        <span className="text-[13px] font-medium text-ink-2">분류</span>
        <SegmentedChoice label="분류" options={CLUB_CATEGORIES} value={form.category} onPick={(value) => set('category', value as ClubCategory)} grid columns={2} wideColumns={4} touchHeight noWrap />
      </div>
      <div className="grid gap-[8px]">
        <SwitchRow checked={form.alwaysOpen} onChange={(next) => set('alwaysOpen', next)} label="상시 모집" />
        {form.alwaysOpen ? null : <label className={LABEL}>마감일
          <input type="date" lang="ko" className={`${SETTINGS_INPUT} w-full`} value={form.deadline} min={tomorrow} onChange={(event) => set('deadline', event.currentTarget.value)} {...field('deadline', 'club-deadline-error')} />
          {errors.deadline ? <span id="club-deadline-error" role="alert" className={ERROR}>{errors.deadline}</span> : null}
        </label>}
      </div>
      <label className={LABEL}>지원 링크 (선택)
        <input type="url" inputMode="url" className={`${SETTINGS_INPUT} w-full`} placeholder="https://forms.gle/…" autoComplete="off" value={form.applyUrl}
          onChange={(event) => set('applyUrl', event.currentTarget.value)} {...field('applyUrl', 'club-apply-error')} />
        {errors.applyUrl ? <span id="club-apply-error" role="alert" className={ERROR}>{errors.applyUrl}</span> : null}
      </label>
      <label className={LABEL}>인스타그램 게시물 링크 (선택)
        <input type="url" inputMode="url" className={`${SETTINGS_INPUT} w-full`} placeholder="https://www.instagram.com/p/…" autoComplete="off" value={form.instagramUrl}
          onChange={(event) => set('instagramUrl', event.currentTarget.value)} {...field('instagramUrl', 'club-insta-error')} />
        {errors.instagramUrl ? <span id="club-insta-error" role="alert" className={ERROR}>{errors.instagramUrl}</span> : null}
      </label>
      <label className={LABEL}>한 줄 소개 (선택)
        <input className={`${SETTINGS_INPUT} w-full`} value={form.summary} maxLength={CLUB_SUMMARY_MAX} autoComplete="off" onChange={(event) => set('summary', event.currentTarget.value)} {...field('summary', 'club-summary-error')} />
        {errors.summary ? <span id="club-summary-error" role="alert" className={ERROR}>{errors.summary}</span> : null}
      </label>
      {serverError ? <p role="alert" className={ERROR}>{serverError}</p> : null}
      {/* 창이 낮아도 단추가 가려지지 않게 창 아래에 붙인다. 창의 아래 여백까지 덮는다. */}
      <div className={`${FORM_ACTIONS} sticky bottom-[calc(-20px-env(safe-area-inset-bottom))] -mt-[4px] -mb-[calc(20px+env(safe-area-inset-bottom))] border-t border-line bg-surface pt-[12px] pb-[calc(20px+env(safe-area-inset-bottom))]`}>
        <button type="button" className={GHOST_BUTTON} onClick={onClose}>닫기</button>
        <button type="submit" className={SOLID_BUTTON} disabled={busy} aria-busy={busy}>올리기</button>
      </div>
    </form>
  </OverlaySheet>;
}
