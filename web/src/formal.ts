// AI 판정·요약과 서버 오류는 해요체로 저장돼 있다. 화면은 합니다체라서 보여 줄 때만 문장 끝을 바꾼다(저장된 글은 그대로 둔다).
// 확실하지 않은 낱말은 바꾸지 않는다. 물음("~나요?")과 요청("~세요")은 합니다체 글에서도 그대로 쓴다.
const BASE = 0xac00;
const parts = (ch: string) => { const c = ch.charCodeAt(0) - BASE; return c >= 0 && c < 11172 ? [Math.floor(c / 588), Math.floor((c % 588) / 28), c % 28] : null; };
const join = (cho: number, jung: number, jong: number) => String.fromCharCode(BASE + cho * 588 + jung * 28 + jong);
const RIEUL = 8, BIEUP = 17, EU = 18;
/** 줄어든 모음을 되돌린다: 봐→보, 줘→주, 돼→되, 보여→보이. 나머지 모음은 그대로 ㅂ니다가 붙는다. */
const OPEN: Record<number, number> = { 9: 8, 14: 13, 10: 11, 6: 20 };

// 규칙으로 가를 수 없는 낱말(불규칙 활용, '-요'로 끝나는 이름씨). 긴 것부터 맞춘다.
const WORDS: [string, string][] = ([
  ['아니에', '아닙니다'], ['도와', '돕습니다'], ['물어', '묻습니다'], ['지어', '짓습니다'], ['나아', '낫습니다'], ['이어', '잇습니다'],
  ['그래', '그렇습니다'], ['들러', '들릅니다'], ['따라', '따릅니다'], ['치러', '치릅니다'], ['놀라', '놀랍니다'],
  ['켜', '켭니다'], ['펴', '폅니다'], ['건너', '건넙니다'], ['지나', '지납니다'], ['끝나', '끝납니다'],
] as [string, string][]).sort((a, b) => b[0].length - a[0].length);
const KEEP = /(?:세|셔|까|네|데|지|죠|게|래|개)$/;
const U_VERB = /[배채비세키외치재피태깨지메띄끼]$/;

/** '요'를 뗀 줄기를 합니다체로. 모르면 null. */
function ending(stem: string): string | null {
  for (const [from, to] of WORDS) if (stem.endsWith(from)) return stem.slice(0, -from.length) + to;
  if (stem.endsWith('이에')) return `${stem.slice(0, -2)}입니다`;
  if (stem.endsWith('예')) return `${stem.slice(0, -1)}입니다`;
  if (KEEP.test(stem)) return null;
  const last = stem.at(-1)!, head = stem.slice(0, -1);
  const [cho, jung, jong] = parts(last) ?? [0, 0, 1];
  if (jong !== 0) return null; // '필요', '주요' 같은 이름씨는 아래에서 모음으로 걸러진다
  const before = head ? parts(head.at(-1)!) : null;
  if ((last === '어' || last === '아') && before) {
    const root = head.slice(0, -1);
    if (before[2] === 0 || before[2] === RIEUL) return `${root}${join(before[0], before[1], BIEUP)}니다`;
    return `${head}습니다`;
  }
  if (last === '해') return `${head}합니다`;
  if (last === '워' && before && before[2] === 0 && !U_VERB.test(head)) return `${head.slice(0, -1)}${join(before[0], before[1], BIEUP)}습니다`;
  // 르 불규칙: 골라→고르, 눌러→누르
  if ((last === '라' || last === '러') && before?.[2] === RIEUL) return `${head.slice(0, -1)}${join(before[0], before[1], 0)}릅니다`;
  const open = OPEN[jung];
  if (open !== undefined) return `${head}${join(cho, open, BIEUP)}니다`;
  if (jung === 4) return last === '서' ? `${head}섭니다` : 'ㄱㄲㄷㄸㅆㅋㅌㅍㅃ'.includes('ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ'[cho]) ? `${head}${join(cho, EU, BIEUP)}니다` : null; // 써→쓰, 꺼→끄
  if (last === '빠' || last === '파') return `${head}${join(cho, EU, BIEUP)}니다`;
  if (jung === 0 || jung === 1 || jung === 5) return `${head}${join(cho, jung, BIEUP)}니다`;
  return null;
}

export function formal(text: string): string {
  return text.replace(/([가-힣A-Za-z0-9)\]"'%]*[가-힣])요(?=$|[^가-힣A-Za-z0-9])/g, (all, stem: string, at: number, whole: string) =>
    (whole[at + all.length] === '?' ? all : ending(stem) ?? all));
}
