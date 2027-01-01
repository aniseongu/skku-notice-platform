// 로그인 예시의 시간표. 모든 움직임이 같은 길이(LOOP)의 반복 하나를 나눠 쓰므로 서로 어긋나지 않는다.
// 흐름과 값은 공개된 제품 시연 제작기를 참고했다(다가간 뒤 누르고, 장면이 바뀔 때만 물러난다: dev.to/vein05). 라이브러리 없이 브라우저의 Web Animations만 쓴다.
// transform과 opacity만 움직인다. 시각은 모두 밀리초다.
import { SPOTS } from './showcase-spots';

export const LOOP = 13_200;
/** 공지 목록, 지원 자격, 마감 알림이 시작하는 시각. */
export const SCENE_AT = [0, 4100, 9500];

const OUT = 'cubic-bezier(0.16, 1, 0.3, 1)', IN_OUT = 'cubic-bezier(0.65, 0, 0.35, 1)', POP = 'cubic-bezier(0.34, 1.56, 0.64, 1)';
const TAP = 3580, OPEN = 3750, SAVE = 8000, LATER = 9750, PUSH = 10_200, END = 12_700;
type Step = [at: number, look: Keyframe, easing?: string];

/** 그 시각까지 앞 모습을 지키고, 마지막 모습은 끝까지 간다. easing은 그 모습에서 다음 모습으로 갈 때의 것이다. */
function keyframes(steps: Step[]): Keyframe[] {
  const list = steps.map(([at, look, easing = 'linear']) => ({ ...look, offset: at / LOOP, easing }));
  if (list[0].offset > 0) list.unshift({ ...list[0], offset: 0, easing: 'linear' });
  const last = list[list.length - 1];
  if (last.offset < 1) list.push({ ...last, offset: 1 });
  return list;
}

const move = (x: number, y: number, scale = 1) => `translate(${x.toFixed(2)}%, ${y.toFixed(2)}%) scale(${scale})`;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const middle = ([x, y, w, h]: readonly [number, number, number, number]) => [x + w / 2, y + h / 2] as const;

/** PC: 화면의 (x, y)를 가운데로 데려온다. 화면 끝은 넘지 않는다. */
const laptop = (x: number, y: number, zoom: number) => move(clamp(50 - x * zoom, 100 - 100 * zoom, 0), clamp(50 - y * zoom, 100 - 100 * zoom, 0), zoom);
/** 휴대폰: 기기째 다가간다. 보이는 칸은 기기 높이의 61.5%다. (x, y)는 앱 화면의 자리다. */
function phone(x: number, y: number, zoom: number) {
  const px = 3.9 + 0.922 * x, py = 1.66 + (6.18 + 0.9153 * y) * 0.9668;
  return move(clamp((50 - px) * zoom, -5, 5), clamp(32 - py * zoom, 61.5 - 100 * zoom, 0), zoom);
}

function tracks(wide: boolean, reduced: boolean): Record<string, Step[]> {
  const spot = wide ? SPOTS.pc : SPOTS.phone;
  const shot = wide ? laptop : phone;
  const [heroX, heroY] = middle(spot.hero), [saveX, saveY] = middle(spot.save), [reasonX, reasonY] = middle(spot.reason), [sumX, sumY] = middle(spot.summary[1]);
  const scrolled = wide ? 30 / spot.rows[3] * 100 : 24;
  const still = move(0, 0);
  const gone: Keyframe = { opacity: 0 }, shown: Keyframe = { opacity: 1 };
  const all: Record<string, Step[]> = {
    scroll: [[1550, { transform: still }, IN_OUT], [2250, { transform: move(0, -scrolled) }], [2450, { transform: move(0, -scrolled) }, IN_OUT], [3050, { transform: still }]],
    press: [[TAP, { opacity: 0 }], [TAP + 80, { opacity: 0.12 }], [TAP + 220, { opacity: 0.12 }], [TAP + 370, { opacity: 0 }]],
    mark: [[5000, { opacity: 0, transform: 'scaleX(0)' }], [5001, { opacity: 0.16, transform: 'scaleX(0)' }, OUT], [5500, { opacity: 0.16, transform: 'scaleX(1)' }], [8800, { opacity: 0.16, transform: 'scaleX(1)' }], [9100, { opacity: 0, transform: 'scaleX(1)' }]],
    reason: wipe(4500, 560),
    saved: [[SAVE + 40, { opacity: 0, transform: 'scale(0.5)' }], [SAVE + 60, { opacity: 1, transform: 'scale(0.5)' }, POP], [SAVE + 420, { opacity: 1, transform: 'scale(1)' }]],
    ring: [[SAVE + 40, { opacity: 0.8, transform: 'scale(0.6)' }, OUT], [SAVE + 700, { opacity: 0, transform: 'scale(1.9)' }]],
    push: [[PUSH, { opacity: 0, transform: 'translateY(-140%) scale(0.96)' }, 'cubic-bezier(0.34, 1.35, 0.64, 1)'], [PUSH + 620, { opacity: 1, transform: 'translateY(0) scale(1)' }], [END - 350, { opacity: 1, transform: 'translateY(0) scale(1)' }, 'ease-in'], [END - 50, { opacity: 0, transform: 'translateY(-140%) scale(0.96)' }]],
    days: [[LATER - 150, { opacity: 0, transform: 'scale(0.9)' }, OUT], [LATER + 50, { opacity: 1, transform: 'scale(1)' }], [PUSH, { opacity: 1, transform: 'scale(1)' }], [PUSH + 200, { opacity: 0, transform: 'scale(1)' }]],
    later: [[LATER, gone], [LATER + 250, shown], [END, shown], [END + 250, gone]],
  };
  const wideView = { transform: shot(wide ? 0 : 50, 0, 1) }, onSave = { transform: shot(saveX, saveY, wide ? 1.55 : 1.2) };
  if (wide) {
    const onReason = { transform: shot(reasonX, reasonY, 1.55) }, onSummary = { transform: shot(sumX, sumY, 1.55) };
    all.camera = [[4000, wideView, IN_OUT], [4800, onReason], [5600, onReason, IN_OUT], [6250, onSummary], [6900, onSummary, IN_OUT], [7600, onSave], [8950, onSave, IN_OUT], [9650, wideView]];
  } else {
    // 좁은 화면에서 자주 움직이면 눈이 따라가기 어렵다. 이유와 요약은 한 구도에 담고 저장 단추로 한 번만 옮긴다.
    const onText = { transform: shot(50, (reasonY + spot.summary[2][1]) / 2, 1.2) };
    all.camera = [[4000, wideView, IN_OUT], [4800, onText], [6900, onText, IN_OUT], [7650, onSave], [8950, onSave, IN_OUT], [9650, wideView]];
  }
  all.ring.unshift([SAVE + 39, { opacity: 0, transform: 'scale(0.6)' }]);
  for (let i = 0; i < spot.cuts.length; i++) {
    const from = 120 + i * 110;
    all[`row-${i}`] = [[from, { opacity: 0, transform: 'translateY(70%) scale(0.97)' }, OUT], [from + 620, { opacity: 1, transform: 'translateY(0) scale(1)' }], [END - 100, { opacity: 1, transform: 'translateY(0) scale(1)' }], [END - 99, { opacity: 0, transform: 'translateY(0) scale(1)' }]];
  }
  spot.summary.forEach((_, i) => { all[`summary-${i}`] = wipe(5600 + i * 340, 430); });
  SCENE_AT.forEach((from, i) => {
    const to = SCENE_AT[i + 1] ?? LOOP;
    all[`bar-${i}`] = [[from, { transform: 'scaleX(0)' }], [to - 1, { transform: 'scaleX(1)' }], [to, { transform: `scaleX(${to === LOOP ? 1 : 0})` }]];
  });
  const open: Step[] = [[OPEN, { opacity: 1, transform: 'translateX(100%)' }, OUT], [OPEN + 550, { opacity: 1, transform: 'translateX(0)' }], [END, { opacity: 1, transform: 'translateX(0)' }], [END + 250, { opacity: 0, transform: 'translateX(0)' }]];
  const fade: Step[] = [[OPEN, gone], [OPEN + 250, shown], [END, shown], [END + 250, gone]];
  all.detail = reduced ? fade : open;
  if (wide) {
    all.marks = all.detail;
    all.beside = fade;
    const point = (x: number, y: number, opacity = 1): Keyframe => ({ opacity, transform: move(x, y) });
    all.cursor = [[700, point(88, 96, 0), OUT], [1400, point(62, 62)], [1550, point(62, 62), IN_OUT], [2250, point(61, 66)], [2700, point(61, 64), IN_OUT], [3480, point(heroX - 12, heroY + 1)], [3950, point(heroX - 12, heroY + 1), IN_OUT],
      [4850, point(89, 34)], [6850, point(90, 58), IN_OUT], [7750, point(saveX, saveY)], [8900, point(saveX, saveY), IN_OUT], [9500, point(74, 30)], [9700, point(74, 30, 0)]];
    all.tap = clicks([TAP, SAVE - 40], 1, 0.82);
    all.ripple = [TAP, SAVE - 40].flatMap((at): Step[] => [[at, { opacity: 0, transform: 'scale(0.3)' }], [at + 20, { opacity: 0.45, transform: 'scale(0.3)' }, OUT], [at + 520, { opacity: 0, transform: 'scale(2)' }]]);
  } else {
    if (!reduced) all.under = [[OPEN, { transform: 'translateX(0)' }, OUT], [OPEN + 550, { transform: 'translateX(-25%)' }], [END, { transform: 'translateX(-25%)' }], [END + 1, { transform: 'translateX(0)' }]];
    // 손가락은 목록과 같은 거리만큼 끌고, 뗄 때 사라진다.
    const finger = (x: number, y: number, opacity: number): Keyframe => ({ opacity, transform: move(x, y) });
    all.cursor = [[1300, finger(86, 55, 0)], [1480, finger(86, 55, 1)], [1550, finger(86, 55, 1), IN_OUT], [2250, finger(86, 31, 1)], [2330, finger(86, 31, 0)], [2331, finger(86, 31, 0)], [2450, finger(86, 31, 1), IN_OUT], [3050, finger(86, 55, 1)], [3150, finger(86, 55, 0)],
      [3200, finger(heroX + 24, heroY, 0)], [3400, finger(heroX + 24, heroY, 1)], [TAP + 200, finger(heroX + 24, heroY, 1)], [TAP + 380, finger(heroX + 24, heroY, 0)], [7250, finger(saveX, saveY, 0)], [7500, finger(saveX, saveY, 1)], [SAVE + 60, finger(saveX, saveY, 1)], [SAVE + 260, finger(saveX, saveY, 0)]];
    all.tap = clicks([TAP, SAVE - 40], 1, 0.72);
  }
  // 움직임 줄이기: 화면 전체가 다가가고 밀리는 것만 뺀다. 휴대폰은 저장 단추가 보이는 칸 아래라 다가가지 않으면 손가락도 보이지 않는다.
  if (reduced) delete all.camera;
  return all;
}

/** 덮은 판이 오른쪽으로 걷힌다. 다음 바퀴를 위해 상세가 사라진 뒤 다시 덮는다. */
function wipe(from: number, ms: number): Step[] {
  return [[from, { transform: 'scaleX(1)' }, 'ease-in-out'], [from + ms, { transform: 'scaleX(0)' }], [LOOP - 1, { transform: 'scaleX(0)' }], [LOOP, { transform: 'scaleX(1)' }]];
}

function clicks(times: number[], up: number, down: number): Step[] {
  return times.flatMap((at): Step[] => [[at - 90, { transform: `scale(${up})` }, 'ease-out'], [at, { transform: `scale(${down})` }, POP], [at + 220, { transform: `scale(${up})` }]]);
}

/** data-m 표지가 붙은 요소를 움직인다. 멈춘 채로 돌려주며, 첫 것의 currentTime이 지금 시각이다. */
export function playShowcase(root: HTMLElement, { wide, reduced, from }: { wide: boolean; reduced: boolean; from: number }): Animation[] {
  const plan = tracks(wide, reduced);
  const made: Animation[] = [];
  try {
    for (const element of root.querySelectorAll<HTMLElement>('[data-m]')) {
      const steps = plan[element.dataset.m!];
      if (!steps) continue;
      const animation = element.animate(keyframes(steps), { duration: LOOP, iterations: Infinity });
      made.push(animation);
      animation.id = element.dataset.m!;
      animation.pause();
      animation.currentTime = from;
    }
    return made;
  } catch {
    // 지원하지 않는 브라우저에서는 일부만 움직이지 않게 모두 거두고 목록 화면을 그대로 둔다.
    made.forEach((animation) => animation.cancel());
    return [];
  }
}
