import { formal } from './formal.ts';
import { SegmentedChoice } from './segmented-choice';
import { Reason } from './reason';
import { createRoot, type Root } from 'react-dom/client';
import { recruitmentClosed } from './notice-view';
import { cleanTitle, deadlineDetail, deadlinePassed, deadlineText, daysLeft, koreanDate, safeUrl, type Notice, type NoticeBody, type Verdict } from './data';
import { useEffect, useRef, useState } from 'react';
import { authClient } from './auth';
import { LOGIN_REQUIRED_BOARDS } from './skku-boards';
import { mediaHtml, watchLoginMedia, type MediaState, type MediaUrls } from './login-media';
import { useDelayed } from './ui';
import { summaryLines } from './summary-lines';
import type { GradPart } from './graduation-assessment';
import { AiConnectHint } from './ai-connect-hint';
import { GraduationNotes, GraduationSection, type GraduationModel } from './graduation-assessment-view';
import { OPPORTUNITY_LABELS, OPPORTUNITY_STATUSES, NOTE_MAX, type OpportunityStatus } from './opportunities';
import { DETAIL_SECTION, IMAGE_MISSING_CLASS, NOTE_TEXT, SECTION_TITLE, SETTINGS_INPUT, SKELETON_BAR, SOLID_BUTTON, TEXT_BUTTON, GHOST_BUTTON } from './cls';
import { MoreMenu } from './more-menu';
import type { ClubStatus } from './club-directory-model';
import { TeamSection, type TeamModel } from './team-section';
import { QuestionsSection, type CommentsModel } from './questions-section';
import { cleanHtml, fileType, IMAGE_MISSING, replaceBrokenImage } from './rich';
import { watchTableScroll } from './rich-table';

export interface NoticeDetailModel {
  notice: Notice;
  source: string;
  saveCount?: number;
  subscription?: { pending: boolean; onSubscribe: () => void };
  guest?: { onSignIn: () => void; graduation: boolean; stopped?: boolean };   // stopped: 로그인할 수 없는 동안은 로그인 권유를 숨긴다
  today: string;
  body: NoticeBody | null | 'loading';
  /** 내 Gemini 키로 만든 요약(없으면 null) */
  mySummary?: string | null;
  summarizing?: boolean;
  /** 키가 없는 사용자에게 요약 자리에서 AI 연결을 권하는 한 줄. 없으면 안 보인다. */
  aiHint?: { connect: () => void };
  interests: string[];
  ai: { verdict: Verdict; reason: string } | null;
  rule: string | null;
  /** 내 AI가 아직 이 공지를 보지 않았다(목록 줄과 같은 조건). 제목 아래에 "AI가 확인하고 있어요"를 적는다. */
  pending?: boolean;
  notified: boolean;
  /** 톨게이트 현장실습 공고(원문이 학교 로그인이 필요한 페이지). */
  coop?: boolean;
  /** 게시판 이름 옆에 적는 분류. 없으면 notice.category를 쓴다. */
  category?: string | null;
  /** 동아리·학회 모집 글. 상시 모집이면 마감 자리에 "상시 모집"을 적는다. */
  club?: { alwaysOpen: boolean; status?: ClubStatus | null; instagram?: string | null;
    menu?: { mine: boolean; onWithdraw: () => void; onReport: () => void };
    /** 이 동아리 운영진이 자기 공식 글을 볼 때만: 모집 마감, 홍보 문구 복사, "아직 모집 중인가요?" 확인. */
    operator?: { needsConfirm: boolean; onClose: () => void; onCopy: (channel: 'everytime' | 'instagram') => void; onConfirmOpen: () => void } };
  /** 원문이 학교 로그인이 필요한 학과 게시판(예: 반도체융합공학과). */
  loginOnly?: boolean;
  retry: () => void;
  /** 내 기회함: 저장했거나 기록이 있는 공지에서만 있다(표가 없으면 없다). */
  opportunity?: OpportunityModel;
  /** 소프트웨어학과 원전공이 인턴 공고를 열었을 때만 있다. */
  /** 팀을 꾸릴 만한 공고(공모전·대회 등)에서 로그인했을 때만 있다. */
  team?: TeamModel;
  questions?: CommentsModel;
  graduation?: GraduationModel;
  grad?: GradPart[];
}

export interface OpportunityModel {
  status: OpportunityStatus | null;
  note: string;
  hasRecord: boolean;
  onStatus: (status: OpportunityStatus) => void;
  onNote: (note: string) => Promise<boolean>;
  onRemove: () => void;
}


/** 메모 칸: 쓰기 전·후 모두 입력칸과 같은 자리·모양의 상자다(누르면 같은 자리에서 입력칸으로 바뀐다). 폭을 채워 오른쪽이 비지 않는다. */
const MEMO_BOX = `${SETTINGS_INPUT} block w-full cursor-pointer text-left leading-[22px] whitespace-pre-wrap [overflow-wrap:anywhere] [@media(hover:hover)]:hover:bg-hover active:bg-hover`;

const OPPORTUNITY_OPTIONS = OPPORTUNITY_STATUSES.map((status) => [status, OPPORTUNITY_LABELS[status]] as const);

function OpportunitySection({ model }: { model: OpportunityModel }) {
  const [editingMemo, setEditingMemo] = useState(false);
  const [savingMemo, setSavingMemo] = useState(false);
  const returnToMemo = useRef(false);
  const saveMemo = async (input: HTMLTextAreaElement, fromKeyboard = false) => {
    if (savingMemo) return;
    returnToMemo.current = fromKeyboard;
    const value = input.value.trim();
    if (value === model.note) { setEditingMemo(false); return; }
    setSavingMemo(true);
    const saved = await model.onNote(value);
    setSavingMemo(false);
    if (saved) setEditingMemo(false);
  };
  return <section className={`${DETAIL_SECTION} opportunity`} aria-labelledby="sec-opportunity">
    <div className="flex min-h-[44px] items-center">
      <h3 id="sec-opportunity" className={`${SECTION_TITLE} !mb-0`}>내 진행 상태</h3>
      {model.hasRecord ? <MoreMenu actions={[{
        label: '기록 지우기',
        confirm: { question: '진행 상태와 메모를 지울까요?', label: '지우기' },
        run: model.onRemove,
      }]} /> : null}
    </div>
    <SegmentedChoice label="내 진행 상태" options={OPPORTUNITY_OPTIONS} value={model.status} onPick={model.onStatus} grid touchHeight noWrap />
    <div className="mt-[6px]">
      {editingMemo
        ? <textarea autoFocus rows={Math.max(2, Math.min(4, model.note.split('\n').length))} className={`${SETTINGS_INPUT} block w-full resize-y leading-[22px]`} aria-label="메모" placeholder="메모 입력" maxLength={NOTE_MAX} defaultValue={model.note}
          readOnly={savingMemo} aria-busy={savingMemo}
          onBlur={(event) => { void saveMemo(event.currentTarget); }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            void saveMemo(event.currentTarget, true);
          }} />
        : <button type="button" ref={(button) => {
          if (!button || !returnToMemo.current) return;
          returnToMemo.current = false;
          button.focus();
        }} className={`${MEMO_BOX} ${model.note ? 'text-ink' : 'text-ink-3'}`}
          aria-label={model.note ? `메모 고치기: ${model.note}` : undefined} onClick={() => setEditingMemo(true)}>
          {model.note || '메모 남기기'}
        </button>}
    </div>
  </section>;
}

/** 그림의 대체 텍스트: 자동으로 읽은 글이 있으면 앞부분을 함께 알려 준다. */
function imageAlt(index: number, body: NoticeBody): string {
  const text = (body.ocr_text ?? []).flatMap((chunk) => chunk.split(/\n+/)).map((line) => line.trim()).filter(Boolean).join(' ');
  return text ? `본문 그림 ${index + 1}. 자동으로 읽은 글: ${text.slice(0, 120)}` : `본문 그림 ${index + 1}`;
}

/** innerHTML 그림의 error는 React가 못 보므로 직접 capture로 받는다. 같은 함수라 중복 등록되지 않는다. */
function watchBody(node: HTMLDivElement | null) {
  if (!node) return;
  node.addEventListener('error', replaceBrokenImage, true);
  return watchTableScroll(node);
}

/** React가 관리하는 그림: DOM을 바꾸지 않고 상태로 안내 글을 보여 준다. */
function BodyImage({ src, alt }: { src: string; alt: string }) {
  const [broken, setBroken] = useState(false);
  if (broken) return <span className={IMAGE_MISSING_CLASS}>{IMAGE_MISSING}</span>;
  return <img className="block max-w-full h-auto m-0 mb-[12px] rounded-sm bg-sunken" src={src} alt={alt} loading="lazy" referrerPolicy="no-referrer" onError={() => setBroken(true)} />;
}

/** 글자가 거의 없는(줄표뿐인) 본문은 본문이 없는 것으로 본다. 그림을 보여 준다. */
const readable = (text: string | null | undefined): boolean => (text ?? '').replace(/<[^>]*>/g, '').replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, ' ').match(/[0-9A-Za-z가-힣]/g)?.length! >= 3;

const NOTE = 'mt-[20px] text-[13px] leading-[19px] text-ink-3';
const NOTE_BODY = 'm-0 mb-[10px] text-[13px] leading-[19px] text-ink-2 whitespace-pre-line';
const BODY_P = 'm-0 mb-[10px] text-[15px] leading-[26px] text-ink whitespace-pre-line';
const SUMMARY_P = 'm-0 mb-[4px] text-[15px] leading-[24px]';
const FACT = 'grid grid-cols-[56px_1fr] gap-[12px] py-[4px] text-[13px] leading-[19px] text-ink-2';
const FACT_DT = 'font-medium text-ink-3';
const RICH = 'rich text-[15px] leading-[26px] text-ink [overflow-wrap:anywhere] [&_p]:m-0 [&_p]:mb-[10px] [&_p]:whitespace-pre-line [&_h3]:text-ink-3 [&>:is(h1,h2,h3,h4):first-child]:mt-0 [&_li]:mb-[2px] [&_img]:bg-sunken [&_:is(h1,h2,h3,h4)]:mt-[16px] [&_:is(h1,h2,h3,h4)]:mb-[8px] [&_:is(h1,h2,h3,h4)]:text-[15px] [&_:is(h1,h2,h3,h4)]:leading-[22px] [&_:is(h1,h2,h3,h4)]:font-bold [&_:is(ul,ol)]:m-0 [&_:is(ul,ol)]:mb-[10px] [&_:is(ul,ol)]:pl-[20px] [&_a]:text-accent [&_img]:block [&_img]:max-w-full [&_img]:h-auto [&_img]:m-0 [&_img]:mb-[12px] [&_img]:rounded-sm [&_hr]:border-0 [&_hr]:border-t [&_hr]:border-line [&_hr]:my-[16px] [&_blockquote]:m-0 [&_blockquote]:mb-[10px] [&_blockquote]:p-0 [&_blockquote]:pl-[12px] [&_blockquote]:text-ink-2 [&_.table-scroll]:max-w-full [&_.table-scroll]:overflow-x-auto [&_.table-scroll]:mb-[12px] [&_table]:m-0 [&_table]:border-collapse [&_table]:text-[13px] [&_table]:leading-[19px] [&_table]:[overflow-wrap:normal] [&_table]:[word-break:keep-all] [&_:is(th,td)]:px-[8px] [&_:is(th,td)]:py-[6px] [&_:is(th,td)]:border [&_:is(th,td)]:border-line [&_:is(th,td)]:align-top [&_:is(th,td)]:text-left [&_:is(th,td)_p]:mb-0 [&_:is(th,td)>:last-child]:mb-0 [&_:is(th,thead_td)]:bg-sunken [&_th]:font-semibold';

/** 본문에 붙여 넣은 그림(data: 주소)만 있는 글도 내용이 있는 본문으로 본다(톨게이트 운영 일정 글). */
const hasPastedImage = (html: string | null | undefined): boolean => /<img\b[^>]*\bsrc="data:image\//i.test(html ?? '');
/** OCR이 원문 쪽에서 그림을 다시 꺼내려고 쓰는 내부 주소. 화면에 그리지 않는다. */
const embeddedImageRef = (url: string): boolean =>
  /^https:\/\/tollgate\.skku\.edu\/main\/board\/notice\/view\.do\?encBbsSeq=[0-9a-f]{32}#embedded-image-[0-9a-f]{16}$/.test(url);

function Body({ body: rawBody, heading = '본문', media = {}, hold }: { body: NoticeBody; heading?: string; media?: MediaUrls; hold?: MediaState['status'] }) {
  if (rawBody.body_private) return <p className={NOTE}>자세한 내용은 원문에서 확인해 주세요</p>;
  const empty = !readable(rawBody.body) && !readable(rawBody.body_html) && !hasPastedImage(rawBody.body_html);
  const body: NoticeBody = empty ? { ...rawBody, body: '', body_html: null } : rawBody;
  if (!body.body && !body.body_html && !body.images?.length && body.body_status !== 'ready') {
    const status = body.body_status ?? (body.fetched_at ? 'ready' : 'pending');
    const messages = { pending: '본문을 준비하고 있습니다. 원문은 바로 열 수 있습니다', retrying: '본문을 다시 가져옵니다. 원문은 바로 열 수 있습니다', unavailable: '본문을 가져오지 못했습니다. 나중에 다시 확인합니다. 원문은 바로 열 수 있습니다', ready: '본문에 내용이 없습니다. 원문에서 확인해 주세요' };
    return <p className={NOTE} role="status">{messages[status]}</p>;
  }
  if (body.body_html && !body.body_from_image) return <section className={`${DETAIL_SECTION} body-text`} aria-label={heading}>
    <h3 className={SECTION_TITLE}>{heading}</h3><div className={RICH} ref={watchBody} dangerouslySetInnerHTML={{ __html: mediaHtml(cleanHtml(body.body_html), media, hold && { pending: hold === 'loading', className: IMAGE_MISSING_CLASS, text: IMAGE_MISSING }) }} />
  </section>;
  const paragraphs = (body.body ?? '').split(/\n+/).filter(Boolean);
  // hold(동아리 글): 서명 주소가 있는 그림만 요청한다. 매핑이 없으면 원본 주소 대신 빈 자리('')를 둔다.
  const images = (body.images ?? []).filter((url) => !embeddedImageRef(url)).map((url) => media[url] ? safeUrl(media[url]) : hold ? '' : safeUrl(url)).filter((url) => url !== '#');
  if (!paragraphs.length && !images.length) return <p className={NOTE}>본문에 글자가 없습니다. '원문 열기'에서 확인해 주세요</p>;
  // 글자가 없고 그림만 있으면 빈 "본문" 제목을 달지 않고 그림만 보여 준다.
  return <section className={`${DETAIL_SECTION} body-text`} aria-label={paragraphs.length ? '본문' : '본문 그림'}>
    {paragraphs.length ? <h3 className={SECTION_TITLE}>{body.body_from_image ? `${heading} (그림에서 읽은 글)` : heading}</h3> : null}
    {body.body_from_image && paragraphs.length > 0 ? <p className={NOTE_BODY}>그림 속 글자를 자동으로 읽어서 틀릴 수 있습니다. 아래 그림과 원문이 정확합니다</p> : null}
    {paragraphs.map((para, index) => <p className={BODY_P} key={index}>{para}</p>)}
    {images.map((src, index) => src ? <BodyImage key={`${src}-${index}`} src={src} alt={imageAlt(index, body)} />
      : hold === 'loading' ? null : <span key={index} className={IMAGE_MISSING_CLASS}>{IMAGE_MISSING}</span>)}
  </section>;
}

/** 본문을 기다리는 자리. 0.3초 안에 오면 아무것도 그리지 않고, 길어지면 움직이지 않는 막대만 둔다. 낭독용 상태 글은 처음부터 있다. */
function BodyLoading() {
  const shown = useDelayed();
  return <div role="status" className={DETAIL_SECTION}><span className="visually-hidden">본문을 불러오는 중</span>
    {shown ? <h3 className={SECTION_TITLE} aria-hidden="true">본문</h3> : null}
    {shown ? <div className="grid gap-[12px]" aria-hidden="true"><span className={`${SKELETON_BAR} w-full`}></span><span className={`${SKELETON_BAR} w-[92%]`}></span><span className={`${SKELETON_BAR} w-full`}></span><span className={`${SKELETON_BAR} w-[64%]`}></span></div> : null}</div>;
}

/** 요약을 만드는 동안의 자리. 요약 세 줄(24px)과 같은 높이라 도착해도 아래 글이 밀리지 않는다. */
function SummaryLoading() {
  const shown = useDelayed();
  return <section className={DETAIL_SECTION} aria-labelledby="sec-summary"><h3 id="sec-summary" className={`${SECTION_TITLE} ${shown ? '' : 'invisible'}`}>요약</h3><span className="visually-hidden" role="status">요약을 만드는 중</span>
    <div className={`grid gap-[16px] py-[5px] ${shown ? '' : 'invisible'}`} aria-hidden="true"><span className={`${SKELETON_BAR} w-full`}></span><span className={`${SKELETON_BAR} w-[88%]`}></span><span className={`${SKELETON_BAR} w-[56%]`}></span></div></section>;
}

/** AI 키가 없는 사용자에게 요약이 들어갈 자리에서 연결을 권한다. 카드가 아니라 한 줄이고 글자 단추 하나다. 키를 연결할 때까지 계속 둔다(아래 시트는 따로 2일에 한 번). */
function LockedDetailLine({ onClick, hidden, children }: { onClick: () => void; hidden?: boolean; children: string }) {
  if (hidden) return null;
  return <div className="mt-[8px] border-t border-line pt-[4px]">
    <button type="button" className={`${TEXT_BUTTON} ${NOTE_TEXT} flex w-full text-[13px]! items-center gap-[8px] text-left underline decoration-ink-3 underline-offset-4`} onClick={onClick}>
      <svg className="size-[16px] flex-none fill-none stroke-current [stroke-width:1.75]" viewBox="0 0 24 24" aria-hidden="true">
        <rect x="5" y="10" width="14" height="11" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3" />
      </svg>
      {children}
    </button>
  </div>;
}

function NoticeDetail({ model }: { model: NoticeDetailModel }) {
  const { notice, body, ai, interests, guest, subscription } = model;
  // 동아리·학회 글의 그림도 같은 비공개 버킷에 옮겨 둔다(로그인 전용 게시판 목록에는 넣지 않는다).
  const enabledMedia = !guest && (LOGIN_REQUIRED_BOARDS.has(notice.source_id) || notice.source_id.startsWith('club-'));
  const [mediaState, setMediaState] = useState<{ id: string } & MediaState>({ id: '', status: 'loading', urls: {} });
  useEffect(() => {
    if (!enabledMedia || !authClient) return;
    return watchLoginMedia(authClient, notice.id, (state) => setMediaState({ id: notice.id, ...state }));
  }, [notice.id, enabledMedia]);
  const media: MediaUrls = enabledMedia && mediaState.id === notice.id ? mediaState.urls : {};
  const hold: MediaState['status'] | undefined = !notice.source_id.startsWith('club-') ? undefined
    : !enabledMedia || !authClient ? 'ready' : mediaState.id === notice.id ? mediaState.status : 'loading';
  const loaded = body === 'loading' ? null : body;
  const mirroredFiles = loaded?.attachments?.some((file) => !!media[file.url]) ?? false;
  const hasMedia = mirroredFiles || (loaded?.images?.some((url) => !!media[url]) ?? false);
  const summary = model.mySummary || loaded?.summary || null;
  const title = cleanTitle(notice.title_ko || notice.title);
  const closed = recruitmentClosed(notice.title) || model.club?.status === 'closed';
  const passed = closed || (!!notice.deadline && deadlinePassed(notice.deadline));
  const urgent = !!notice.deadline && !passed && daysLeft(notice.deadline, model.today) <= 3;
  // 인턴십 충족 표시는 아래 "인턴십 요건 확인" 한 곳에서만 말한다(제목 아래와 구역에서 같은 말을 두 번 하지 않는다). 목록 줄에는 구역이 없어 그대로 둔다.
  const hasReason = interests.length > 0 || !!ai || !!model.rule || !!model.pending;
  return <div className="detail min-[720px]:max-[1079px]:px-[16px] min-[720px]:max-[1079px]:py-[16px] min-[1080px]:px-[32px] min-[1080px]:py-[24px]">
    {subscription ? <div className="share-subscription mb-[6px] flex items-center justify-between gap-[4px] rounded-md bg-sunken px-[8px]">
      <p className={NOTE_TEXT}>구독하지 않은 게시판입니다</p>
      <button type="button" className={`${TEXT_BUTTON} shrink-0 font-semibold text-accent! underline underline-offset-4`} disabled={subscription.pending} onClick={subscription.onSubscribe}>이 게시판도 받기</button>
    </div> : null}
    <div className="flex items-start gap-[4px]">
      <p className="meta flex min-w-0 flex-wrap gap-[6px] mb-[6px] min-w-0 flex-1 [&>span+span]:before:mr-[6px] [&>span+span]:before:content-['·'] text-[13px] leading-[18px] font-medium text-ink-3"><span className="min-w-0 max-w-full [overflow-wrap:anywhere]">{model.source}</span>{guest ? <span><time dateTime={notice.posted_on}>{koreanDate(notice.posted_on)}</time></span> : null}{(model.category === undefined ? notice.category : model.category) ? <span className="min-w-0 max-w-full [overflow-wrap:anywhere]">{model.category === undefined ? notice.category : model.category}</span> : null}{model.saveCount ? <span>{model.saveCount}명이 저장했습니다</span> : null}</p>
    {model.club && (model.club.menu || model.club.instagram) ? <MoreMenu className="-my-[10px] -mr-[8px]" actions={[...(model.club.instagram ? [{ label: '인스타그램에서 보기', run: () => { window.open(model.club!.instagram!, '_blank', 'noopener,noreferrer'); } }] : []),
        ...(!model.club.menu ? [] : model.club.operator
      ? [
        ...(model.club.status === 'closed' ? [] : [{ label: '모집 마감하기', confirm: { question: '이 모집을 마감할까요? 되돌릴 수 없습니다', label: '마감하기' }, run: model.club.operator.onClose }]),
        { label: '에브리타임 홍보 문구 복사', run: () => model.club?.operator?.onCopy('everytime') },
        { label: '인스타그램 홍보 문구 복사', run: () => model.club?.operator?.onCopy('instagram') },
      ]
      : model.club.menu.mine
      ? [{ label: '내리기', confirm: { question: '이 모집 공고를 내릴까요?', label: '내리기' }, run: model.club.menu.onWithdraw }]
      : [{ label: '신고하기', confirm: { question: '이 글을 신고할까요? 신고가 모이면 숨겨집니다', label: '신고하기' }, run: model.club.menu.onReport }])]} /> : null}
    </div>
    <h2 className="detail-title text-[20px] leading-[28px] font-bold tracking-[-0.02em]" title={title}>{title}</h2>
    {notice.title_ko ? <p className="detail-original mt-[4px] text-[13px] leading-[19px] text-ink-3" lang="en">{cleanTitle(notice.title)}</p> : null}
    {hasReason ? <p className="detail-reason mt-[10px] text-[14px] leading-[21px] text-ink-2"><Reason interests={interests} ai={ai} rule={model.rule} pending={model.pending} /></p> : null}
    {closed ? <p className="detail-deadline mt-[6px] text-[14px] leading-[21px] font-semibold text-ink-3">마감</p> : notice.deadline ? <p className="detail-deadline mt-[6px] text-[14px] leading-[21px] font-semibold tabular-nums">{notice.deadline_kind ?? '마감'} {deadlineDetail(notice.deadline)} <span className={`dday ${urgent ? 'urgent' : ''} ${passed ? 'ended' : ''} ml-[6px] text-[14px] leading-[18px] tabular-nums ${passed ? 'font-medium' : 'font-bold'} ${urgent ? 'text-danger' : passed ? 'text-ink-3' : ''}`}>{deadlineText(notice.deadline, model.today)}</span></p> : model.club?.alwaysOpen ? <p className="detail-deadline mt-[6px] text-[14px] leading-[21px] font-semibold">상시 모집</p> : null}
    {notice.changed_at ? <p className="detail-change mt-[4px] text-[13px] leading-[19px] text-ink-2">{koreanDate(notice.changed_at.slice(0, 10))}에 원문 {notice.change_kind === '제목' ? '제목이' : '본문이'} 바뀌었습니다</p> : null}
    {model.club?.operator?.needsConfirm ? <div className="mt-[8px] flex flex-wrap items-center gap-[8px] rounded-md bg-sunken px-[12px] py-[4px]" role="group" aria-label="모집 확인">
      <p className="m-0 min-w-0 flex-1 text-[14px] font-medium">아직 모집 중인가요?</p>
      <button type="button" className={TEXT_BUTTON} onClick={model.club.operator.onConfirmOpen}>계속 모집</button>
      <button type="button" className={TEXT_BUTTON} onClick={model.club.operator.onClose}>마감하기</button>
    </div> : null}
    {guest ? <LockedDetailLine hidden={guest.stopped} onClick={guest.onSignIn}>로그인하면 이 공지의 세 줄 요약을 볼 수 있습니다</LockedDetailLine>
      : summary ? <section key={`summary-${notice.id}`} className={`${DETAIL_SECTION} summary`} aria-labelledby="sec-summary"><h3 id="sec-summary" className={SECTION_TITLE}>요약</h3>{summaryLines(summary).map(formal).map((line, index) => <p className={SUMMARY_P} key={index}>{line}</p>)}</section>
      : model.summarizing ? <SummaryLoading key={`summary-${notice.id}`} />
      : model.aiHint ? <AiConnectHint key={`aihint-${notice.id}`} text="AI 키를 연결하면 세 줄로 요약해 줍니다" connect={model.aiHint.connect} />
      : null}
    {guest?.graduation ? <LockedDetailLine hidden={guest.stopped} onClick={guest.onSignIn}>로그인하고 인턴십 요건 확인하기</LockedDetailLine> : null}
    {model.graduation ? <GraduationSection key={`grad-${notice.id}`} title={title} model={model.graduation} /> : null}
    {guest ? <LockedDetailLine hidden={guest.stopped} onClick={guest.onSignIn}>로그인하고 내 진행 상태 기록하기</LockedDetailLine> : null}
    {model.opportunity ? <OpportunitySection key={`opportunity-${notice.id}`} model={model.opportunity} /> : null}
    {model.team ? <TeamSection key={`team-${notice.id}`} model={model.team} /> : null}
    {body === 'loading' ? <BodyLoading key={`body-${notice.id}`} /> : !loaded ? <><p className={NOTE} role="status">본문을 불러오지 못했습니다. 다시 불러오거나 원문을 확인해 주세요</p><button type="button" className="text-button [@media(hover:hover)]:hover:text-ink active:text-ink self-start px-0 py-[10px] border-0 bg-transparent text-ink-2 text-[14px] font-semibold underline underline-offset-[3px]" onClick={model.retry}>본문 다시 불러오기</button></>
      : loaded.translation?.body ? <><section className={`${DETAIL_SECTION} body-text`} aria-label="한국어로 옮긴 본문"><h3 className={SECTION_TITLE}>본문 (한국어로 옮긴 글)</h3><p className={NOTE_BODY}>Gemini 번역입니다. 정확한 내용은 아래 영어 원문을 확인해 주세요</p>{loaded.translation.body.split(/\n+/).filter(Boolean).map((para, index) => <p className={BODY_P} key={index}>{para}</p>)}</section><div className="original-body" lang="en"><Body body={loaded} heading="영어 원문" media={media} hold={hold} /></div></> : <Body body={loaded} media={media} hold={hold} />}
    {model.coop ? <p className={NOTE}>신청은 톨게이트에 학교 계정으로 로그인한 뒤 할 수 있습니다</p> : null}
    {model.loginOnly && !hasMedia ? <p className={NOTE}>원문과 첨부는 학교 계정으로 로그인해야 열립니다</p> : null}
    {/* 그림에서 읽은 글은 판정에만 쓰고 화면에는 보이지 않는다(틀린 글자가 섞여 있고 그림이 더 정확하다). */}
    {loaded?.attachments?.length ? <section className={DETAIL_SECTION} aria-labelledby="sec-files">
      <h3 id="sec-files" className={SECTION_TITLE}>첨부 {loaded.attachments.length}개</h3>
      <ul className="attachments m-0 p-0 list-none [&>li+li]:border-t [&>li+li]:border-line">
        {loaded.attachments.map((file, index) => <li key={index}>
          <a className="file flex items-center gap-[10px] min-h-[48px] rounded-[8px] text-[14px] text-ink no-underline hover:bg-hover active:bg-line"
            href={safeUrl(media[file.url] ?? file.url)} target="_blank" rel="noopener">
            <span className="file-type flex-none min-w-[40px] px-0 py-[2px] border border-line rounded-[4px] text-[11px] font-semibold text-center text-ink-2">{fileType(file.name, file.type)}</span>
            <span className="file-name flex-1 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap" title={file.name}>{file.name}</span>
            {file.size ? <span className="file-size flex-none text-[12px] text-ink-3 tabular-nums">{file.size}</span> : null}
            <span className="sr-only">파일 받기</span>
            <svg className="size-[18px] flex-none fill-none stroke-current text-ink-2" viewBox="0 0 24 24" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 3v12m-5-5 5 5 5-5M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />
            </svg>
          </a>
        </li>)}
      </ul>
    </section> : null}
    {guest ? <LockedDetailLine hidden={guest.stopped} onClick={guest.onSignIn}>로그인하고 댓글 보기</LockedDetailLine> : null}
    {model.questions ? <QuestionsSection key={model.questions.key} model={model.questions} /> : null}
    {guest ? <a className={`${SOLID_BUTTON} mt-[16px]`} href={safeUrl(notice.url)} target="_blank" rel="noopener noreferrer">원문 보기</a>
      : <dl className="facts m-0 mt-[24px] border-t border-line pt-[4px]" aria-label="글 정보"><div className={FACT}><dt className={FACT_DT}>게시일</dt><dd className="m-0">{koreanDate(notice.posted_on)}</dd></div>
      {notice.previous_title ? <div className={FACT}><dt className={FACT_DT}>이전 제목</dt><dd className="m-0">{cleanTitle(notice.previous_title)}</dd></div> : null}
      {model.notified ? <div className={FACT}><dt className={FACT_DT}>알림</dt><dd className="m-0">보냄</dd></div> : null}</dl>}
    {model.graduation ? <GraduationNotes model={model.graduation} /> : null}
  </div>;
}
class NoticeDetailElement extends HTMLElement {
  private root: Root | null = null;
  private current: NoticeDetailModel | null = null;
  set model(value: NoticeDetailModel) { this.current = value; this.renderReact(); }
  connectedCallback() { this.root = createRoot(this); this.renderReact(); }
  disconnectedCallback() { this.root?.unmount(); this.root = null; }
  private renderReact() { if (this.root && this.current) this.root.render(<NoticeDetail key={this.current.guest ? 'guest' : 'member'} model={this.current} />); }
}
customElements.define('notice-detail-screen', NoticeDetailElement);
