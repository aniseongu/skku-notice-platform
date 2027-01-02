/** 1월 1일 이용약관 변경 안내. */
export const POLICY = {
  /** 계정별로 "봤음"을 남기는 판 번호. */
  version: '2027-01-01',
  /** 시행일(KST). */
  effective: '2027-01-01',
  /** 공개 당일에 가입한 계정까지 안내하고 다음 날(KST)부터 제외한다. */
  released: '2027-01-02',
  change: '새로 가입할 때는 성균관대 구글 계정(@g.skku.edu)이 필요합니다. 이미 가입한 계정은 그대로 씁니다',
} as const;

const DECEMBER_POLICY = {
  version: '2026-12-28',
  released: '2026-12-29',
  changes: [
    '권리침해를 신고하는 방법과 처리 절차가 생겼습니다',
    '만 14세 이상만 가입하고 쓸 수 있습니다',
    '맞춤 판정과 요약을 함께 요청할 때 AI 업체에 보내는 정보를 안내합니다',
  ],
} as const;

/** 아이캠퍼스가 AWS Lambda(서울)를 거치게 된 변경. 아이캠퍼스를 연결한 계정에만 알리고 본 기록은 따로 남긴다. */
export const GATEWAY = {
  version: '2026-12-27-revised',
  effective: '2026-12-27',
  /** 안내 공개 전 가입자를 빠뜨리지 않도록 변경 당일에 가입한 계정까지 알린다. */
  released: '2026-12-28',
  changes: [
    '아이캠퍼스 정보 처리 변경일을 12월 28일에서 12월 27일 안내 공개 시점으로 앞당겼습니다',
    '학교에 직접 연결이 안 되면 아이캠퍼스 토큰과 과제 마감 같은 아이캠퍼스 정보가 AWS를 거칩니다',
    '원하지 않으면 설정의 아이캠퍼스에서 연결을 끊으면 됩니다',
  ],
} as const;

/** Supabase가 막힌 동안 계정 정보를 OCI 서버로 옮긴 변경. 모든 기존 계정에 알리고 본 기록은 따로 남긴다.
 *  옮기기 전 예정 안내('2027-01-02-server')를 본 계정에도 한 번 알리도록 판 번호가 다르다. */
export const SERVER = {
  version: '2027-01-02-server-moved',
  effective: '2027-01-02',
  released: '2027-01-03',
  changes: [
    '계정과 저장한 정보를 성공의 OCI 서버로 옮겨 다시 쓸 수 있습니다',
    '옮기기 전에 저장한 일부 모집 글의 그림은 Supabase 이용량 제한이 풀릴 때까지 보이지 않습니다. 새 사진은 올리고 볼 수 있습니다',
    '제한이 풀리면 Supabase로 되돌립니다. OCI 서버 보관을 원하지 않으면 처리방침 8번의 메일로 요청해 주시기 바랍니다',
  ],
} as const;

/** 앱이 OCI 서버에 연결된 빌드인지. Supabase 주소로 되돌리면 옮김 안내는 뜨지 않는다. */
export const onServer = (url: string | undefined) => url === 'https://skku-notice-db.asw3521.workers.dev';

type Notice = { effective: string; released: string };

/** 시행일 뒤 이 날수가 지나면 더 띄우지 않는다. */
const KEEP_DAYS = 60;
const DAY = 86_400_000;
const kstStart = (date: string) => Date.parse(`${date}T00:00:00+09:00`);

type PolicyPhase = 'upcoming' | 'changed';
type MainPolicy = { phase: PolicyPhase; includeDecember: boolean };
export type PolicyShowing = { main: MainPolicy | null; gateway: PolicyPhase | null; server?: PolicyPhase | null };

/** 이 계정에 지금 알릴 것이 있는지. 가입 시각을 모르면 띄우지 않는다. */
export function policyPhase(createdAt: string | null | undefined, now: number, notice: Notice = POLICY): PolicyPhase | null {
  const joined = createdAt ? Date.parse(createdAt) : NaN;
  if (!(joined < kstStart(notice.released))) return null;
  const effective = kstStart(notice.effective);
  if (now >= effective + (KEEP_DAYS + 1) * DAY) return null;
  return now < effective ? 'upcoming' : 'changed';
}

/** OCI 서버 안내. 옮긴 날부터 띄운다. */
export function pendingServer(createdAt: string | null | undefined, now: number, seen: string | null): PolicyPhase | null {
  return seen !== SERVER.version && policyPhase(createdAt, now, SERVER) === 'changed' ? 'changed' : null;
}

export function pendingPolicy(createdAt: string | null | undefined, now: number, seen: string | null): MainPolicy | null {
  if (seen === POLICY.version) return null;
  const phase = policyPhase(createdAt, now);
  if (!phase) return null;
  const includeDecember = seen !== DECEMBER_POLICY.version && Date.parse(createdAt ?? '') < kstStart(DECEMBER_POLICY.released);
  return { phase, includeDecember };
}

function policySince(notice: Notice): string {
  const [, month, day] = notice.effective.split('-').map(Number);
  return `${month}월 ${day}일부터`;
}

export function policyContent({ main, gateway, server = null }: PolicyShowing) {
  const phase = main?.phase ?? gateway ?? server;
  if (!phase) return null;
  const showTerms = !!main;
  const showPrivacy = !!gateway || !!server || !!main?.includeDecember;
  const subject = showTerms
    ? (showPrivacy ? '약관·처리방침' : `${policySince(POLICY)} 약관`)
    : `${policySince(server ? SERVER : GATEWAY)} 개인정보 처리방침`;
  const items = [
    ...(server ? SERVER.changes : []),
    ...(gateway ? GATEWAY.changes : []),
    ...(main ? [POLICY.change] : []),
    ...(main?.includeDecember ? DECEMBER_POLICY.changes : []),
  ];
  return { title: `${subject}이 ${phase === 'upcoming' ? '바뀝니다' : '바뀌었습니다'}`, items, showTerms, showPrivacy };
}
