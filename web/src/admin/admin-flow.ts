/** 관리자 운영 화면의 조회를 한 줄로 세운다. 무료 DB가 한꺼번에 몰리면 8초 제한에 걸리므로 최초·새로고침·자동 갱신·기간 바꾸기 모두
 *  앞 요청이 끝난 뒤에만 다음을 시작한다. 갱신 한 바퀴(cycle)가 이미 돌고 있으면 새 바퀴는 시작하지 않고 건너뛴다. */
export function createFlow() {
  let tail: Promise<unknown> = Promise.resolve();
  let pending = 0;
  let cycling = false;
  let active = 0;
  let peak = 0;
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    pending += 1;
    const run = tail.then(async () => {
      active += 1; peak = Math.max(peak, active);
      try { return await fn(); } finally { active -= 1; }
    });
    tail = run.then(() => undefined, () => undefined).then(() => { pending -= 1; });
    return run;
  };
  return {
    enqueue,
    /** 기다리거나 도는 요청이 있으면 참. 실시간 조회처럼 끼어들 수 있는 것은 이때 쉰다. */
    busy: () => pending > 0,
    /** 같은 순서(상태 → 개요 → 게시판·저장 공간 → 그래프·실시간)로 한 바퀴. 돌고 있으면 false를 돌려주고 건너뛴다. */
    cycle(steps: readonly (() => Promise<unknown>)[]): Promise<boolean> {
      if (cycling) return Promise.resolve(false);
      cycling = true;
      return enqueue(async () => {
        try { for (const step of steps) { try { await step(); } catch { /* 한 단계가 실패해도 다음 단계는 계속한다 */ } } } finally { cycling = false; }
        return true;
      });
    },
    /** 시험용: 동시에 돈 요청의 최대 수. */
    peak: () => peak,
  };
}
export type Flow = ReturnType<typeof createFlow>;
