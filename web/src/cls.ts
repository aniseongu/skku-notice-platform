// 여러 화면이 같이 쓰는 Tailwind 클래스 묶음. Tailwind는 소스에서 완성된 문자열을 찾으므로 이어 붙이지 않고 통째로 적는다.

/** 상세의 구역(위 구분선) */
export const DETAIL_SECTION = 'detail-section mt-[20px] border-t border-line pt-[16px]';
/** 구역 제목(h3) */
export const SECTION_TITLE = 'm-0 mb-[8px] text-[13px] leading-[18px] font-semibold text-ink-3';
/** 본문에서 깨진 그림 자리에 보이는 안내 */
export const IMAGE_MISSING_CLASS = 'image-missing block mb-[12px] px-[14px] py-[12px] rounded-sm bg-sunken text-[13px] leading-[19px] text-ink-2';
/** 선택 모드의 체크 칸(input). 체크 표시는 base.css의 .check-mark가 그린다. */
export const CHECKBOX = 'check-mark relative m-0 size-[18px] flex-none cursor-pointer appearance-none rounded-sm border-[1.5px] border-ink-3 bg-transparent [transition:background-color_.12s,border-color_.12s] checked:border-ink checked:bg-ink indeterminate:border-ink indeterminate:bg-ink';

/** 오른쪽 화살표(›) */
/** 왼쪽 꺾쇠(되돌아가기). CHEVRON_RIGHT와 같은 크기와 굵기다. */
export const CHEVRON_LEFT = 'size-[8px] flex-none ml-[4px] border-b-[1.5px] border-l-[1.5px] border-ink-3 [transform:rotate(45deg)]';
/** 되돌아가기 줄의 왼쪽 꺾쇠. 눌리는 줄임을 보이도록 CHEVRON_LEFT보다 진하다. Tailwind는 완성된 이름만 찾으므로 문자열을 바꿔 만들지 않는다. */
export const CHEVRON_LEFT_STRONG = 'size-[8px] flex-none ml-[4px] border-b-[1.5px] border-l-[1.5px] border-ink-2 [transform:rotate(45deg)]';
export const CHEVRON_RIGHT = 'size-[8px] flex-none mr-[4px] border-t-[1.5px] border-r-[1.5px] border-ink-3 [transform:rotate(45deg)]';
/** 가로로 넘기는 칩 묶음(휴대폰 목록 위, 설정의 관심 키워드). 설정 줄 안에서는 줄바꿈하고 바깥 여백을 없앤다. */
export const CHIPS = 'chips mt-[4px] mb-0 mx-[calc(-1*var(--gutter))] flex gap-[8px] overflow-x-auto px-[var(--gutter)] py-[4px] [scrollbar-width:none] select-none [-webkit-user-select:none] [.setting-control_&]:m-0 [.setting-control_&]:flex-wrap [.setting-control_&]:overflow-visible [.setting-control_&]:p-0';
export const CHIP = 'chip [@media(hover:hover)]:[&:hover:not([aria-pressed=true])]:bg-hover active:[&:not([aria-pressed=true])]:bg-hover relative min-h-[36px] flex-none rounded-pill border border-line bg-surface px-[14px] py-0 text-[14px] font-medium text-ink-2 before:absolute before:inset-x-0 before:inset-y-[-5px] before:content-[\'\'] aria-pressed:border-ink aria-pressed:bg-ink aria-pressed:font-semibold aria-pressed:text-bg [.setting-control_&[aria-pressed=true]]:border-line [.setting-control_&[aria-pressed=true]]:bg-sunken [.setting-control_&[aria-pressed=true]]:font-semibold [.setting-control_&[aria-pressed=true]]:text-ink [.setting-control_&[aria-pressed=false]]:text-ink-3 [.setting-control_&[aria-pressed=false]]:line-through';
export const CHIP_ADD = 'chip-add [@media(hover:hover)]:hover:bg-hover active:bg-hover relative inline-flex min-h-[36px] flex-none items-center gap-[4px] rounded-pill border border-line bg-transparent py-0 pr-[14px] pl-[10px] text-[14px] font-medium text-ink-2 before:absolute before:inset-x-0 before:inset-y-[-5px] before:content-[\'\'] [&_.i]:size-[18px]';
/** 켜고 끄는 줄과 스위치. 켜짐은 aria-checked가 정한다. */
export const SWITCH_ROW = 'switch-row group/sw [@media(hover:hover)]:hover:enabled:bg-hover active:enabled:bg-hover flex min-h-[52px] w-full items-center justify-between gap-[12px] border-0 border-t border-line bg-transparent px-0 py-[6px] has-[.switch-note]:py-[12px] text-left text-ink disabled:opacity-[0.55] [.setting-control>&:first-child]:border-t-0 [.box>&:first-child]:border-t-0';
export const SWITCH_ONLY = 'switch-row switch-only group/sw [@media(hover:hover)]:hover:enabled:bg-hover active:enabled:bg-hover flex min-h-[44px] w-auto flex-none items-center justify-between gap-[12px] border-0 bg-transparent p-0 ml-auto text-left text-ink disabled:opacity-[0.55]';
export const SWITCH = 'switch relative h-[28px] w-[46px] flex-none rounded-pill border border-ink-2 bg-[color-mix(in_oklch,var(--text-3)_16%,var(--surface))] [transition:background_.15s,border-color_.15s] group-aria-checked/sw:border-accent group-aria-checked/sw:bg-accent after:absolute after:top-[2px] after:left-[2px] after:size-[22px] after:rounded-[50%] after:bg-[light-dark(var(--surface),var(--text-2))] group-aria-checked/sw:after:bg-surface after:content-[\'\'] after:[box-shadow:0_1px_2px_oklch(0.2_0.02_var(--h)/0.25)] after:[transition:transform_.15s] group-aria-checked/sw:after:[transform:translateX(18px)] motion-reduce:[transition:none] motion-reduce:after:[transition:none]';
export const BADGE = 'badge rounded-pill bg-sunken px-[8px] py-[1px] text-[12px] font-semibold text-ink-2';
/** BADGE의 글자색 변형. BADGE에 text-* 를 덧붙이면 어느 쪽이 이길지 정해지지 않아서 색마다 완성된 이름으로 둔다. */
export const BADGE_TONE = {
  soon: 'badge rounded-pill bg-sunken px-[8px] py-[1px] text-[12px] font-semibold text-soon',
  danger: 'badge rounded-pill bg-sunken px-[8px] py-[1px] text-[12px] font-semibold text-danger',
  accent: 'badge rounded-pill bg-sunken px-[8px] py-[1px] text-[12px] font-semibold text-accent',
} as const;
/** 탭 모서리에 다는 건수 표시(진한 면 + 밝은 글자). 빨간 알림 점이 아니라 선택 칩과 같은 ink 면을 쓴다. */
export const BADGE_COUNT = 'badge inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-pill bg-ink px-[5px] text-[11px] leading-none font-semibold text-bg tabular-nums';

/** 같은 폭으로 나누는 세그먼트. 열 수는 쓰는 화면에서 정한다. */
const SEGMENTED = 'segmented rounded-md bg-sunken p-[3px] [align-self:flex-start]';
// 넓은 화면에서 끝까지 늘리면 짧은 글자 사이가 멀어져 포인터가 많이 움직인다. 휴대폰만 전체 폭이다(사용자 지시 2026-12-25).
export const SEGMENTED_GRID = `${SEGMENTED} grid w-full gap-[2px] min-[720px]:max-w-[480px]`;
export const SEGMENTED_INLINE = `${SEGMENTED} inline-flex [&_button]:px-[14px]`;
export const SEGMENTED_OPTION = 'min-h-[38px] rounded-[8px] border-0 bg-transparent p-0 text-[14px] font-medium text-ink-2 max-[719px]:min-h-[44px] [@media(pointer:coarse)]:min-h-[44px] [@media(hover:hover)]:[&:hover:enabled:not([aria-checked=true])]:bg-hover active:[&:enabled:not([aria-checked=true])]:bg-hover aria-checked:bg-[light-dark(var(--surface),color-mix(in_oklch,var(--line)_80%,var(--text-3)))] aria-checked:font-semibold aria-checked:text-ink aria-checked:[box-shadow:0_1px_2px_light-dark(oklch(0_0_0/0.08),transparent)]';

export const CHOICE = 'choice group/ch [@media(hover:hover)]:[&:hover:not([aria-checked=true])]:bg-hover active:[&:not([aria-checked=true])]:bg-hover relative flex min-h-[56px] items-center justify-between gap-[12px] rounded-none border-0 bg-surface px-[16px] py-[8px] text-left text-[15px] font-normal text-ink aria-checked:font-bold [.choice+&]:before:absolute [.choice+&]:before:top-0 [.choice+&]:before:right-[16px] [.choice+&]:before:left-[16px] [.choice+&]:before:h-[1px] [.choice+&]:before:bg-line [.choice+&]:before:content-[\'\']';
export const CHOICE_CHECK = 'choice-check grid size-[20px] flex-none place-items-center rounded-[50%] border-[1.5px] border-ink-3 group-aria-checked/ch:border-ink group-aria-checked/ch:after:size-[8px] group-aria-checked/ch:after:rounded-[50%] group-aria-checked/ch:after:bg-ink group-aria-checked/ch:after:content-[\'\']';

/** 기다리는 자리의 조용한 막대(움직이지 않는다). 목록 뼈대와 상세의 본문·요약 자리가 같이 쓴다. sunken은 면과 거의 같아 보여 한 단계 진한 line을 쓴다. */
export const SKELETON_BAR = 'block h-[14px] rounded-sm bg-line';

/** 설정 입력과 강조 텍스트 단추의 공통 모양. */
export const SETTINGS_INPUT = 'input min-h-[44px] px-[12px] py-[10px] border border-line rounded-md bg-surface text-ink text-[15px] placeholder:text-ink-3 focus:outline-2 focus:outline-accent focus:outline-offset-[-1px]';
export const SETTINGS_ACTION = 'rounded-sm [@media(hover:hover)]:hover:bg-hover active:bg-hover min-h-[44px] cursor-pointer border-0 bg-transparent px-[8px] py-0 text-[14px] font-semibold text-accent [font-family:inherit] [line-height:inherit] [&:hover]:underline [&:hover]:underline-offset-[3px] focus-visible:rounded-sm';
/** 단추가 막혔을 때의 모양. 채운 단추와 보조 단추 모두 같다(테두리만 남기고 흐린 글자). */
export const BUTTON_DISABLED = 'disabled:border disabled:border-line disabled:bg-transparent disabled:text-ink-3 disabled:opacity-60';
/** 설정의 기본 강조 단추(채운 단추). */
export const SOLID_BUTTON = 'solid-button [@media(hover:hover)]:enabled:hover:bg-[color-mix(in_oklch,var(--accent)_88%,var(--text))] enabled:active:bg-[color-mix(in_oklch,var(--accent)_88%,var(--text))] inline-flex items-center justify-center min-h-[44px] px-[16px] py-0 rounded-md border-0 bg-accent text-on-accent text-[15px] font-semibold no-underline whitespace-nowrap select-none [-webkit-user-select:none] disabled:border disabled:border-line disabled:bg-transparent disabled:text-ink-3 disabled:opacity-60';
/** 작성 칸 아래 두 단추 줄(토스 배치): 왼쪽 보조(닫기·취소), 오른쪽 주 동작이 폭을 1:2로 채운다. 두 단추에 w-full을 준다. */
export const FORM_ACTIONS = 'grid grid-cols-[1fr_2fr] gap-[8px]';
/** 설정의 보조 단추(테두리 단추). */
export const GHOST_BUTTON = 'ghost-button [@media(hover:hover)]:hover:bg-hover active:bg-hover inline-flex items-center justify-center min-h-[44px] px-[16px] py-0 rounded-md border border-line bg-surface text-ink text-[15px] font-semibold no-underline whitespace-nowrap select-none [-webkit-user-select:none] disabled:border disabled:border-line disabled:bg-transparent disabled:text-ink-3 disabled:opacity-60';
/** 지우기·연결 끊기·삭제처럼 되돌리기 어려운 동작의 단추. 보조 단추에 빨간 글자만 더한다. */
export const DANGER_BUTTON = 'ghost-button danger-button [@media(hover:hover)]:hover:bg-hover active:bg-hover inline-flex items-center justify-center min-h-[44px] px-[16px] py-0 rounded-md border border-line bg-surface text-danger text-[15px] font-semibold no-underline whitespace-nowrap select-none [-webkit-user-select:none] disabled:border disabled:border-line disabled:bg-transparent disabled:text-ink-3 disabled:opacity-60';

/** 목록 줄 안의 작은 보조 단추(기기 이름 바꾸기·지우기). 터치에서는 44px. */
export const DEVICE_ACTION = 'ghost-button [@media(hover:hover)]:hover:bg-hover active:bg-hover inline-flex min-h-[36px] items-center justify-center self-start rounded-md border border-line bg-surface px-[12px] py-0 text-[14px] font-medium text-ink-2 whitespace-nowrap select-none [@media(pointer:coarse)]:min-h-[44px] disabled:opacity-60';

/** 글자 단추 1종(눌림 44px). 구역 안의 보조 동작(지우기·취소·더 보기)에 쓴다. 위험한 동작은 TEXT_BUTTON_DANGER. */
const TEXT_BUTTON_BASE = 'rounded-sm [@media(hover:hover)]:hover:bg-hover active:bg-hover min-h-[44px] cursor-pointer border-0 bg-transparent px-[8px] disabled:text-ink-3';
export const TEXT_BUTTON = `${TEXT_BUTTON_BASE} py-0 text-[14px] font-medium text-ink-2`;
export const TEXT_BUTTON_DANGER = `${TEXT_BUTTON_BASE} py-0 text-[14px] font-semibold text-danger`;
/** 눌러서 수정하는 본문 글. */
export const TEXT_BUTTON_BODY = `${TEXT_BUTTON_BASE} py-[8px] text-left text-[15px] font-normal text-ink underline decoration-ink-3 underline-offset-[3px] whitespace-pre-wrap [overflow-wrap:anywhere]`;
/** 구역·카드 안의 안내 한 줄(13px). 구역 제목(13px ink-3)보다 진하되 크지 않다. */
export const NOTE_TEXT = 'm-0 text-[13px] leading-[19px] text-ink-2';
/** 설정 구역 안의 안내·빈 상태·불러오는 중 한 줄. 위 구분선에서 16px, 아래 12px 띄운다. 불러오는 중과 빈 상태의 높이가 같다. */
export const SECTION_NOTE = 'settings-lead m-0 pt-[16px] pb-[12px] text-[14px] leading-[20px] text-ink-2 [word-break:keep-all] [text-wrap:pretty]';
/** 오류 한 줄. NOTE_TEXT에 text-danger를 더하면 NOTE_TEXT의 회색이 이겨 따로 둔다. */
export const ERROR_TEXT = 'm-0 text-[13px] leading-[19px] text-danger';
/** 고르는 칩(상태·인원 등 하나를 고르는 것). 고른 것은 채움이 아니라 중립 면+굵기+체크다. aria-checked로 정한다. */
export const OPTION_CHIP = 'inline-flex min-h-[44px] items-center justify-center gap-[4px] rounded-pill border border-line bg-surface px-[14px] py-0 text-[14px] font-medium text-ink-2 [@media(hover:hover)]:[&:hover:not([aria-checked=true])]:bg-hover active:[&:not([aria-checked=true])]:bg-hover aria-checked:border-ink-3 aria-checked:bg-sunken aria-checked:font-semibold aria-checked:text-ink';
/** 접히는 구역의 머리 한 줄(제목 ··· 현재 값 ⌄). h3 안에 넣는 단추다. */
export const COLLAPSE_HEAD = '[@media(hover:hover)]:hover:bg-hover active:bg-hover -mx-[8px] flex min-h-[44px] w-[calc(100%+16px)] items-center justify-between gap-[8px] rounded-sm border-0 bg-transparent px-[8px] py-0 text-left text-[13px] font-semibold text-ink-3';
/** 저장 목록 메타 줄의 진행 상태: 배지·점·굵기 없이 메타와 같은 크기의 글자색만 바꾼다(메타는 보조 정보라 위계를 지킨다).
 *  기본 '관심 있음'은 저장한 모든 줄의 값이라 보이지 않는다. 색은 이미 쓰는 뜻을 따른다: 할 일이 남음=soon, 냈음=accent, 끝남=중립. */
export const STATUS_META = 'status-meta inline-flex flex-none items-center whitespace-nowrap text-[13px] leading-[18px] font-medium';
export const STATUS_TONE = { preparing: 'text-soon', applied: 'text-accent', result: 'text-ink-2' } as const;

/** 화면 아래 패널에서 공유하는 배치와 움직임. */
export const BOTTOM_SHEET = 'fixed inset-x-0 bottom-0 max-h-[75dvh] overflow-y-auto rounded-t-lg border border-line bg-surface shadow-lg';
export const BOTTOM_SHEET_MOTION = '[animation:install-rise_240ms_ease-out_both] motion-reduce:animate-none';
export const BOTTOM_SHEET_PADDING = 'px-[20px] pt-[20px] pb-[calc(20px+env(safe-area-inset-bottom))]';
export const BOTTOM_SHEET_CARD = `${BOTTOM_SHEET} z-[4] min-[720px]:inset-x-auto min-[720px]:right-[24px] min-[720px]:bottom-[24px] min-[720px]:w-[400px] min-[720px]:rounded-lg`;
export const SHEET_SOLID_BUTTON = 'mt-[16px] inline-flex min-h-[48px] w-full items-center justify-center rounded-md border-0 bg-accent px-[16px] text-[16px] font-semibold text-on-accent active:opacity-80';
export const SHEET_GHOST_BUTTON = 'mt-[8px] inline-flex min-h-[48px] w-full items-center justify-center rounded-md border-0 bg-sunken px-[16px] text-[16px] font-semibold text-ink [@media(hover:hover)]:hover:bg-line active:bg-line';

export const HEADER_ICON_BUTTON = 'icon-button grid place-items-center flex-none size-[44px] border-0 rounded-pill bg-transparent text-ink-2 active:bg-hover disabled:text-ink-3 min-[720px]:size-[36px] min-[720px]:rounded-sm [@media(hover:hover)]:[&:hover:not(:disabled)]:bg-hover';

/** 글자 단추 공용 hover·눌림(비활성에는 없음). */
export const OPTION_HOVER = 'rounded-[var(--r-md)] [@media(hover:hover)]:enabled:hover:bg-hover enabled:active:bg-hover';

/** 선택 모드 단추(읽음·읽지 않음 표시, 끝내기): PC는 모두 같은 글자 단추, 휴대폰은 아래 고정 막대의 같은 무게의 테두리 단추 둘. */
const BAR_BASE = 'inline-flex items-center justify-center gap-[6px] [&_.i]:size-[18px] min-h-[44px] rounded-[var(--r-md)] py-0 whitespace-nowrap no-underline select-none [-webkit-user-select:none] min-[720px]:min-w-[44px] min-[720px]:px-[8px] min-[720px]:text-[14px] min-[720px]:font-medium min-[720px]:border-0 min-[720px]:bg-transparent min-[720px]:text-ink-2 min-[720px]:[@media(hover:hover)]:enabled:hover:bg-hover min-[720px]:enabled:active:bg-hover min-[720px]:disabled:text-ink-3 max-[719px]:flex-1 max-[719px]:px-[14px] max-[719px]:text-[15px] max-[719px]:font-semibold max-[719px]:disabled:opacity-60';
export const SELECT_BAR_GHOST = `ghost-button ${BAR_BASE} max-[719px]:border max-[719px]:border-line max-[719px]:bg-surface max-[719px]:text-ink max-[719px]:[@media(hover:hover)]:enabled:hover:bg-hover max-[719px]:enabled:active:bg-hover max-[719px]:disabled:bg-transparent max-[719px]:disabled:text-ink-3`;
/** 선택 끝내기: 위 줄 글자 단추(TEXT_BUTTON과 같은 반응). */
export const SELECT_BAR_TEXT = 'inline-flex min-h-[44px] items-center justify-center gap-[6px] [&_.i]:size-[18px] border-0 bg-transparent px-[8px] py-0 text-[14px] font-medium whitespace-nowrap text-ink-2 disabled:text-ink-3 '+OPTION_HOVER;

/** 화면 아래 토스트와 업데이트 알림 줄이 같이 쓰는 껍데기와 자리(아래 가운데). */
export const TOAST_SHELL = 'text-balance rounded-lg border border-line bg-toast px-[20px] py-[14px] text-[15px] leading-[22px] font-medium text-on-toast [box-shadow:var(--shadow-pop)]';
export const TOAST_PLACE = 'fixed bottom-[calc(var(--tabbar-h)+16px+env(safe-area-inset-bottom))] left-1/2 min-[720px]:bottom-[24px] z-[4] w-max max-w-[calc(100%-32px)] [transform:translateX(-50%)]';
/** 어두운 토스트 위의 글자 단추(눌림 44px는 위아래 여백으로 늘려 줄 높이를 키우지 않는다). 강조는 밑줄·굵기, 보조는 흐린 글자. */
const TOAST_BUTTON = 'inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-sm border-0 bg-transparent px-[8px] [font:inherit] [@media(hover:hover)]:hover:bg-on-toast/10 active:bg-on-toast/10 -my-[11px]';
export const TOAST_BUTTON_MAIN = `${TOAST_BUTTON} font-semibold text-on-toast underline underline-offset-[3px]`;
export const TOAST_BUTTON_SUB = `${TOAST_BUTTON} font-normal text-on-toast/70`;

/** 설명 문장 뒤에 이어지는 밑줄 글자 단추(AI 키 연결하기 등). 눌림 44px은 위아래 음수 여백으로 줄 높이를 밀지 않고 얻는다. */
export const INLINE_LINK_BUTTON = 'text-button [@media(hover:hover)]:hover:bg-hover active:bg-hover -my-[13px] inline-flex min-h-[44px] items-center rounded-sm border-0 bg-transparent px-[6px] py-0 align-middle text-[14px] font-semibold text-accent underline underline-offset-[3px]';

/** 목록 위 검색칸(돋보기 + 입력). 공지 검색과 동아리 검색이 같이 쓴다. */
export const SEARCH_BOX = 'search flex h-[44px] items-center gap-[8px] rounded-md bg-sunken px-[16px] text-ink-3 focus-within:outline-2 focus-within:outline-accent [&_.i]:size-[20px] [&_input]:h-full [&_input]:min-w-0 [&_input]:flex-1 [&_input]:border-0 [&_input]:bg-transparent [&_input]:text-ink [&_input]:[outline:0] [&_input]:placeholder:text-ink-3';
