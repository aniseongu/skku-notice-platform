/** 창 몫의 방문 기록 한 칸(history.state[key]). 뒤로 가기가 화면이 아니라 창만 닫게 한다. */
export function sheetEntry<T>(key: string, { holdScroll = true } = {}) {
  let leaving = false, reopen: T | undefined, mode: ScrollRestoration | null = null;
  const held = () => history.state?.[key] as T | undefined;
  /** `patch`는 새 칸을 쌓을 때만 함께 적는다. */
  const open = (value: T, patch?: Record<string, unknown>): void => {
    if (leaving) { reopen = value; return; }   // 나가는 중인 칸에는 얹지 않고, 도착한 뒤에 다시 쌓는다.
    if (held() !== undefined) { history.replaceState({ ...history.state, [key]: value }, ''); return; }
    // 돌아올 때 브라우저가 옛 스크롤로 되돌리면 창에서 바꾼 만큼 보던 줄이 밀린다.
    if (holdScroll) { mode = history.scrollRestoration; history.scrollRestoration = 'manual'; }
    history.pushState({ ...history.state, ...patch, [key]: value }, '');
  };
  /** 연달아 불러도 뒤로 가기는 한 번만 나간다. */
  const close = (): void => {
    reopen = undefined;
    if (!leaving && held() !== undefined) { leaving = true; history.back(); }
  };
  const popped = (): T | undefined => {
    leaving = false;
    if (held() === undefined && mode) { history.scrollRestoration = mode; mode = null; }
    if (reopen !== undefined) { const value = reopen; reopen = undefined; open(value); }
    return held();
  };
  return {
    held, open, close,
    /** 뒤로 가기가 아직 끝나지 않았다. 이때 기록을 더 바꾸면 엉킨다. */
    leaving: () => leaving,
    /** 창이 사라지며 popstate를 더 듣지 못할 때: 칸을 걷고, 도착한 뒤의 정리까지 맡는다. */
    release(): void {
      close();
      if (leaving) window.addEventListener('popstate', () => { popped(); }, { once: true });
    },
    /** 새로고침으로 창은 사라지고 칸만 남았을 때 걷는다. */
    drop(): void { if (held() !== undefined) { mode = 'auto'; close(); } },
    /** popstate에서 부른다. 도착한 곳이 창의 칸이면 그 값. */
    popped,
  };
}
