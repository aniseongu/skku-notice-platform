import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AppController } from './app-controller';
import { SETTINGS_INPUT, SHEET_GHOST_BUTTON } from './cls';
import { cleanTitle, daysLeft, deadlinePassed, deadlineText, kstDateOf, koreanDate, postedGroup, todayKst, type Notice, type NoticesFile } from './data';
import { noticeLink } from './deeplink';
import { Empty } from './empty';
import { LoginStatus } from './login-screen';
import { BrandLockup, Icon, ReadingHeader, ShareButton } from './notice-layout';
import { PreviewDetail } from './notice-preview';
import { SiteNote } from './site-note';

const PAGE = 30;

/** 이용량 제한으로 로그인과 수집이 멈춘 동안의 첫 화면. 마지막으로 모은 학교 공지를 로그인 없이 찾고 읽는다. 제한이 풀리면 다시 열 때 로그인 화면이 나온다. */
export function BackupNotices({ app, feed }: { app: AppController; feed: NoticesFile }) {
  const [query, setQuery] = useState('');
  const [board, setBoard] = useState('');
  const [shown, setShown] = useState(PAGE);
  const scroll = useRef(0);
  const today = todayKst();
  const names = useMemo(() => new Map(feed.sources.map((source) => [source.id, source.name])), [feed]);
  const boards = useMemo(() => [...feed.sources].sort((a, b) => a.name.localeCompare(b.name, 'ko')), [feed]);
  const found = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return feed.notices.filter((notice) => (!board || notice.source_id === board)
      && words.every((word) => `${notice.title} ${names.get(notice.source_id) ?? ''}`.toLowerCase().includes(word)));
  }, [feed, names, query, board]);
  const open = !!app.deepId, reading = open && !app.isWide;
  // 휴대폰에서 본문을 보고 돌아오면 보던 자리로 간다.
  useLayoutEffect(() => { window.scrollTo(0, reading ? 0 : scroll.current); }, [reading]);

  const signIn = () => { void app.signIn(); };
  const detail = !open ? null : app.preview.status === 'idle' || app.preview.status === 'loading'
    ? <LoginStatus /> : <PreviewDetail app={app} onSignIn={signIn} />;
  const share = app.preview.data ? <ShareButton app={app} notice={app.preview.data.notice} /> : null;
  if (reading) return <div className="notice-preview min-h-dvh bg-bg">
    <ReadingHeader onBack={app.leavePreview} actions={share} />
    <main className="reading px-[var(--gutter)] pt-[16px] pb-[calc(32px+env(safe-area-inset-bottom))]">{detail}</main>
  </div>;

  const row = (notice: Notice) => {
    const due = notice.deadline && !deadlinePassed(notice.deadline) ? notice.deadline : null;
    return <li key={notice.id} className="border-b border-line">
      <a className={`row block px-[var(--gutter)] py-[14px] text-ink no-underline [@media(hover:hover)]:hover:bg-hover active:bg-hover ${app.deepId === notice.id ? 'bg-sunken' : ''}`}
        href={noticeLink(notice.id, location.href)} aria-current={app.deepId === notice.id ? 'true' : undefined}
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          scroll.current = window.scrollY;
          app.openBackupNotice(notice.id);
        }}>
        <span className="block text-[16px] leading-[23px] font-medium break-keep [overflow-wrap:anywhere]">{cleanTitle(notice.title)}</span>
        <span className="mt-[4px] block text-[13px] leading-[19px] text-ink-2">{names.get(notice.source_id)} · {postedGroup(notice.posted_on, today)}
          {due ? <span className={daysLeft(due, today) <= 3 ? 'text-soon' : ''}> · 마감 {deadlineText(due, today)}</span> : null}</span>
      </a>
    </li>;
  };
  return <div className={`backup-notices bg-bg min-[1080px]:grid min-[1080px]:h-[calc(100dvh-var(--wco-h,0px))] ${open ? 'min-[1080px]:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]' : 'min-[1080px]:justify-center min-[1080px]:grid-cols-[minmax(0,760px)]'} min-[720px]:max-[1079px]:h-[calc(100dvh-var(--wco-h,0px))] min-[720px]:max-[1079px]:overflow-y-auto`}>
    <main className="min-h-0 bg-surface min-[1080px]:overflow-y-auto max-[719px]:min-h-dvh">
      <header className="px-[var(--gutter)] pt-[calc(16px+env(safe-area-inset-top))]">
        <BrandLockup symbolClass="size-[36px]" wordmarkClass="h-[20px] w-[36.6px]" />
        <section aria-label="서비스 상태" className="mt-[12px] rounded-md bg-sunken px-[16px] pt-[14px] pb-[6px]">
          <p className="m-0 text-[15px] leading-[22px] font-semibold text-ink break-keep">로그인과 새 공지 수집이 잠시 중단됐습니다</p>
          <p className="m-0 mt-[2px] text-[14px] leading-[21px] text-ink-2 break-keep">{koreanDate(kstDateOf(feed.generated_at))}까지 모은 학교 공지입니다. 저장과 알림은 다시 열린 뒤 쓸 수 있습니다</p>
          <button type="button" className="my-[10px] min-h-[44px] rounded-md border border-line bg-surface px-[16px] text-[15px] font-semibold text-ink [@media(hover:hover)]:hover:bg-hover active:bg-hover disabled:opacity-60" disabled={app.authBusy} onClick={signIn}>{app.authBusy ? '확인 중' : '로그인 다시 시도'}</button>
          {app.authError ? <p className="m-0 pb-[8px] text-[14px] leading-[20px] text-danger break-keep" role="alert">{app.authError}</p> : null}
        </section>
        <div className="mt-[12px] flex gap-[8px] pb-[12px]">
          <label className="flex h-[44px] min-w-0 flex-1 items-center gap-[8px] rounded-md bg-sunken px-[14px] text-ink-3 focus-within:outline-2 focus-within:outline-accent">
            <Icon name="search" />
            <input type="search" className="h-full min-w-0 flex-1 border-0 bg-transparent text-[16px] text-ink outline-0 placeholder:text-ink-3" placeholder="공지 찾기" aria-label="공지 찾기" autoComplete="off"
              value={query} onChange={(event) => { setQuery(event.currentTarget.value); setShown(PAGE); }} />
          </label>
          <select className={`${SETTINGS_INPUT} max-w-[42%] text-[16px]!`} aria-label="게시판" value={board} onChange={(event) => { setBoard(event.currentTarget.value); setShown(PAGE); }}>
            <option value="">모든 게시판</option>
            {boards.map((source) => <option key={source.id} value={source.id}>{source.name}</option>)}
          </select>
        </div>
      </header>
      {found.length ? <ul className="m-0 list-none border-t border-line p-0" aria-label="공지 목록">{found.slice(0, shown).map(row)}</ul>
        : <Empty title="찾는 공지가 없습니다" body="다른 낱말로 찾거나 모든 게시판을 골라 주세요" />}
      {found.length > shown ? <div className="px-[var(--gutter)]"><button type="button" className={SHEET_GHOST_BUTTON} onClick={() => setShown(shown + PAGE)}>더 보기</button></div> : null}
      <SiteNote links={['terms', 'privacy', 'contact']} className="px-[var(--gutter)] pt-[16px] pb-[calc(24px+env(safe-area-inset-bottom))]" />
    </main>
    {open ? <section aria-label="공지 내용" className="min-h-0 overflow-y-auto border-l border-line bg-bg px-[28px] pt-[12px] pb-[32px]">
      <div className="mb-[8px] flex justify-between"><button type="button" className="grid size-[44px] place-items-center rounded-md border-0 bg-transparent text-ink [@media(hover:hover)]:hover:bg-hover active:bg-hover" aria-label="상세 칸 닫기" onClick={app.leavePreview}><Icon name="close" /></button>{share}</div>
      {detail}
    </section> : null}
  </div>;
}
