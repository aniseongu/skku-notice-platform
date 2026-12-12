/** 앱이 다시 보일 때 다른 기기에서 바뀐 계정 값을 조용히 다시 받는 단계들을 차례로 돌린다. */
export interface PullStep {
  name: string;
  /** true이면 이 단계는 건너뛴다(사용자가 지금 편집·저장 중인 값). */
  skip?: () => boolean;
  run: () => Promise<void>;
}

export const PULL_MIN_GAP_MS = 30_000;

export function pullDue(now: number, last: number, ready: boolean, busy: boolean, gap = PULL_MIN_GAP_MS): boolean {
  return ready && !busy && now - last >= gap;
}

/**
 * 단계를 하나씩(동시에 보내지 않는다) 실행한다. 단계가 실패해도 조용히 넘어가고,
 * 계정이 바뀌었으면 이후 단계를 실행하지 않는다. 실제로 실행한 단계 이름을 돌려준다.
 */
export async function runPullSteps(steps: readonly PullStep[], isCurrent: () => boolean): Promise<string[]> {
  const ran: string[] = [];
  for (const step of steps) {
    if (!isCurrent()) break;
    if (step.skip?.()) continue;
    ran.push(step.name);
    try { await step.run(); } catch { /* 행동할 수 없는 오류는 알리지 않는다. 다음에 앱을 열 때 다시 맞춘다 */ }
  }
  return ran;
}
