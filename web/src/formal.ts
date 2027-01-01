// AI 판정·요약과 서버 오류는 해요체로 저장돼 있다. 화면은 합니다체라서 보여 줄 때만 문장 끝을 바꾼다(저장된 글은 그대로 둔다).
// 확실한 서술어만 바꾸고 모르는 말끝은 그대로 둔다. 물음("~나요"), 요청("~세요"), 이유("~해서요"), 전언("~대요"), 따옴표 안의 글은 바꾸지 않는다.
// 서버 알림도 같은 규칙을 쓴다(src/skku_notice/formal.py). 한쪽을 고치면 다른 쪽도 고친다(tests/fixtures/formal-cases.json으로 둘을 비교한다).
const BASE = 0xac00;
const parts = (ch: string | undefined) => { const c = ch ? ch.charCodeAt(0) - BASE : -1; return c >= 0 && c < 11172 ? [Math.floor(c / 588), Math.floor((c % 588) / 28), c % 28] : null; };
const join = (cho: number, jung: number, jong: number) => String.fromCharCode(BASE + cho * 588 + jung * 28 + jong);
const RIEUL = 8, BIEUP = 17;
/** 줄어든 모음을 되돌린다: 봐→보, 줘→주, 돼→되, 보여→보이. */
const OPEN: Record<number, number> = { 9: 8, 14: 13, 10: 11, 6: 20 };

// 규칙으로 가를 수 없는 낱말. null이면 뜻이 둘이라(강의를 들어요/손을 들어요) 바꾸지 않는다. 긴 것부터 맞춘다.
const WORDS = ([
  ['때문에', null], ['밖에', null], ['들어', null], ['물어', null], ['걸어', null], ['실어', null], ['이어', null], ['그래', null],
  ['아니에', '아닙니다'], ['도와', '돕습니다'], ['지어', '짓습니다'], ['나아', '낫습니다'],
  ['들러', '들릅니다'], ['따라', '따릅니다'], ['치러', '치릅니다'], ['놀라', '놀랍니다'], ['바라', '바랍니다'], ['자라', '자랍니다'],
  ['켜', '켭니다'], ['펴', '폅니다'], ['써', '씁니다'], ['꺼', '끕니다'], ['커', '큽니다'], ['떠', '뜹니다'], ['내', '냅니다'], ['빼', '뺍니다'], ['깨', '깹니다'], ['바빠', '바쁩니다'], ['나빠', '나쁩니다'],
  ['올라가', '올라갑니다'], ['내려가', '내려갑니다'], ['들어가', '들어갑니다'], ['넘어가', '넘어갑니다'], ['돌아가', '돌아갑니다'], ['나가', '나갑니다'],
  ['벗어나', '벗어납니다'], ['일어나', '일어납니다'], ['나타나', '나타납니다'], ['만나', '만납니다'], ['끝나', '끝납니다'], ['지나', '지납니다'], ['떠나', '떠납니다'],
] as [string, string | null][]).sort((a, b) => b[0].length - a[0].length);
/** '배워요'처럼 ㅂ 불규칙이 아닌 '워' 낱말. 나머지('쉬워요', '가까워요')는 ㅂ을 되살린다. */
const U_VERB = /[배채비세키외치재피태깨지메띄끼]$/;

/** '요'를 뗀 줄기를 합니다체로. 모르면 null. */
function ending(stem: string): string | null {
  if (stem === '거예') return '겁니다'; // 지원할 수 있을 거예요
  for (const [from, to] of WORDS) if (stem.endsWith(from)) return to && stem.slice(0, -from.length) + to;
  if (stem.endsWith('이에') || stem.endsWith('이예')) return `${stem.slice(0, -2)}입니다`;
  if (stem.endsWith('예') || stem.endsWith('에')) return `${stem.slice(0, -1)}입니다`; // '업무에요'는 '업무예요'의 흔한 오타
  const last = stem.at(-1)!, head = stem.slice(0, -1);
  const [cho, jung, jong] = parts(last) ?? [0, 0, 1];
  if (jong !== 0) return null;
  const before = parts(head.at(-1));
  if (last === '해') return `${head}합니다`;
  if ((last === '어' || last === '아') && before) {
    return before[2] === 0 || before[2] === RIEUL ? `${head.slice(0, -1)}${join(before[0], before[1], BIEUP)}니다` : `${head}습니다`;
  }
  if (last === '워' && before?.[2] === 0 && !U_VERB.test(head)) return `${head.slice(0, -1)}${join(before[0], before[1], BIEUP)}습니다`;
  // 르 불규칙: 골라→고르, 눌러→누르
  if ((last === '라' || last === '러') && before?.[2] === RIEUL) return `${head.slice(0, -1)}${join(before[0], before[1], 0)}릅니다`;
  const open = OPEN[jung];
  return open === undefined || last === '셔' ? null : `${head}${join(cho, open, BIEUP)}니다`;
}

export function formal(text: string): string {
  return text.replace(/‘[^’\n]*’|“[^”\n]*”|"[^"\n]*"|'[^'\n]*'|「[^」\n]*」|([가-힣A-Za-z0-9)\]%]*[가-힣])요(?![가-힣A-Za-z0-9])(?!\s*[?？])/g,
    (all, stem?: string) => (stem === undefined ? all : ending(stem) ?? all));
}
