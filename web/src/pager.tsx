// 쪽 넘김: 이전 · 쪽 · 다음을 가운데에 모은다. 구조는 shadcn/ui Pagination(MIT, ui.shadcn.com/docs/components/radix/pagination)의
// nav > ul > li, aria-current="page", 말줄임표를 가져오고 모양은 cls.ts 토큰을 쓴다. 쪽은 주소가 아니라 상태라 링크 대신 button이다.
import { GHOST_BUTTON } from './cls';

// 끝 쪽·첫 쪽에서도 disabled 대신 aria-disabled를 써서 키보드 초점이 본문으로 튀지 않고 자리도 그대로다.
const STEP = `${GHOST_BUTTON} gap-[2px] aria-disabled:cursor-default aria-disabled:bg-transparent! aria-disabled:text-ink-3! aria-disabled:opacity-60`;
const NUMBER = 'grid size-[44px] place-items-center rounded-md border-0 bg-transparent p-0 text-[15px] tabular-nums text-ink-2 [@media(hover:hover)]:hover:bg-hover active:bg-hover aria-[current=page]:bg-sunken aria-[current=page]:font-bold aria-[current=page]:text-ink';
const ICON = 'i size-[18px] flex-none fill-none stroke-current [stroke-width:1.75] [stroke-linecap:round] [stroke-linejoin:round]';

/** 보여 줄 번호(0은 말줄임). 7쪽이 넘으면 칸 수가 늘 7개라 넘겨도 다음 단추가 같은 자리에 있다. */
function slots(page: number, pages: number): number[] {
  if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1);
  if (page <= 4) return [1, 2, 3, 4, 5, 0, pages];
  if (page >= pages - 3) return [1, 0, pages - 4, pages - 3, pages - 2, pages - 1, pages];
  return [1, 0, page - 1, page, page + 1, 0, pages];
}

/** 한 쪽뿐이면 그리지 않는다. busy(새 쪽을 받는 중)에는 눌러도 움직이지 않는다. 1024px 미만은 번호 대신 "2 / 12"다. */
export function Pager({ label, page, pages, busy, onPage }: { label: string; page: number; pages: number; busy?: boolean; onPage: (page: number) => void }) {
  if (pages <= 1) return null;
  const go = (next: number) => { if (!busy && next !== page && next >= 1 && next <= pages) onPage(next); };
  return <nav aria-label={label} aria-busy={busy || undefined} className="mt-[12px] flex items-center justify-center gap-[8px]">
    <button type="button" className={STEP} aria-label="이전 쪽" aria-disabled={page <= 1} onClick={() => go(page - 1)}>
      <svg className={ICON} aria-hidden="true"><use href="icons/sprite.svg#back" /></svg>이전
    </button>
    <span aria-hidden="true" className="text-center text-[14px] tabular-nums text-ink-2 min-[1024px]:hidden" style={{ minWidth: `${String(pages).length * 2 + 3}ch` }}>{page} / {pages}</span>
    <ul className="m-0 hidden list-none items-center gap-[8px] p-0 min-[1024px]:flex">
      {slots(page, pages).map((n, i) => <li key={n || `gap-${i}`}>
        {n ? <button type="button" className={NUMBER} aria-label={`${n}쪽`} aria-current={n === page ? 'page' : undefined} onClick={() => go(n)}>{n}</button>
          : <span aria-hidden="true" className="grid size-[44px] place-items-center text-ink-3">…</span>}
      </li>)}
    </ul>
    <button type="button" className={STEP} aria-label="다음 쪽" aria-disabled={page >= pages} onClick={() => go(page + 1)}>
      다음<svg className={`${ICON} rotate-180`} aria-hidden="true"><use href="icons/sprite.svg#back" /></svg>
    </button>
    <span className="visually-hidden" role="status">{pages}쪽 중 {page}쪽</span>
  </nav>;
}
