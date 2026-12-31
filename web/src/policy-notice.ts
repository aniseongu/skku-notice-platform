/** 약관·처리방침이 바뀔 때 기존 회원에게 한 번 알리는 창의 내용. 다음 개정 때는 POLICY만 고친다. */
export const POLICY = {
  /** 계정별로 "봤음"을 남기는 판 번호. */
  version: '2027-01-01',
  /** 시행일(KST). */
  effective: '2027-01-01',
  /** 공개 당일에 가입한 계정까지 안내하고 다음 날(KST)부터 제외한다. */
  released: '2027-01-02',
  /** 바뀐 점. upcoming은 시행 전, changed는 시행일부터. */
  changes: [
    { upcoming: '새로 가입할 때는 성균관대 구글 계정(@g.skku.edu)이 필요해요. 이미 가입한 계정은 그대로 써요', changed: '새로 가입할 때는 성균관대 구글 계정(@g.skku.edu)이 필요해요. 이미 가입한 계정은 그대로 써요' },
    { upcoming: '권리침해를 신고하는 방법과 처리 절차가 생겨요', changed: '권리침해를 신고하는 방법과 처리 절차가 생겼어요' },
    { upcoming: '만 14세 이상만 가입하고 쓸 수 있어요', changed: '만 14세 이상만 가입하고 쓸 수 있어요' },
    { upcoming: '맞춤 판정과 요약을 함께 요청할 때 AI 업체에 보내는 정보를 안내해요', changed: '맞춤 판정과 요약을 함께 요청할 때 AI 업체에 보내는 정보를 안내해요' },
  ],
} as const;

/** 아이캠퍼스가 AWS Lambda(서울)를 거치게 된 변경. 아이캠퍼스를 연결한 계정에만 알리고 본 기록은 따로 남긴다. */
export const GATEWAY = {
  version: '2026-12-27-revised',
  effective: '2026-12-27',
  /** 안내 공개 전 가입자를 빠뜨리지 않도록 변경 당일에 가입한 계정까지 알린다. */
  released: '2026-12-28',
  changes: [
    '아이캠퍼스 정보 처리 변경일을 12월 28일에서 12월 27일 안내 공개 시점으로 앞당겼어요',
    '학교에 직접 연결이 안 되면 아이캠퍼스 토큰과 과제 마감 같은 아이캠퍼스 정보가 AWS를 거쳐요',
    '원하지 않으면 설정의 아이캠퍼스에서 연결을 끊으면 돼요',
  ],
} as const;

type Notice = { effective: string; released: string };

/** 시행일 뒤 이 날수가 지나면 더 띄우지 않는다. */
const KEEP_DAYS = 60;
const DAY = 86_400_000;
const kstStart = (date: string) => Date.parse(`${date}T00:00:00+09:00`);

export type PolicyPhase = 'upcoming' | 'changed';

/** 이 계정에 지금 알릴 것이 있는지. 가입 시각을 모르면 띄우지 않는다. */
export function policyPhase(createdAt: string | null | undefined, now: number, notice: Notice = POLICY): PolicyPhase | null {
  const joined = createdAt ? Date.parse(createdAt) : NaN;
  if (!(joined < kstStart(notice.released))) return null;
  const effective = kstStart(notice.effective);
  if (now >= effective + (KEEP_DAYS + 1) * DAY) return null;
  return now < effective ? 'upcoming' : 'changed';
}

/** "1월 1일부터" */
export function policySince(notice: Notice): string {
  const [, month, day] = notice.effective.split('-').map(Number);
  return `${month}월 ${day}일부터`;
}

export function policyTitle(phase: PolicyPhase, notice: Notice = POLICY): string {
  return `${policySince(notice)} ${notice === GATEWAY ? '개인정보 처리방침' : '약관·처리방침'}이 ${phase === 'upcoming' ? '바뀌어요' : '바뀌었어요'}`;
}
