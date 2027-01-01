// 화면 맨 아래의 안내 한 줄과 링크: 로그인, 비로그인 공유, 설정, 그리고 모든 공지 목록의 끝(한 번만).
// 아래 탭 막대에는 두지 않는다. 운영자 메일은 적지 않고 처리방침의 문의 절로 잇는다.
export const UNOFFICIAL_NOTE = '성균관대 공식 서비스가 아닙니다';

const LINKS = {
  terms: { label: '이용약관', href: './terms.html' },
  privacy: { label: '개인정보 처리방침', href: './privacy.html' },
  // 처리방침 9번(문의와 개인정보 보호책임자). 로그인하지 않아도 문의할 곳을 찾을 수 있다.
  contact: { label: '문의·신고', href: './privacy.html#s9' },
  source: { label: '오픈소스', href: 'https://github.com/aniseongu/skku-notice-platform', external: true },
} as const;

/** `onContact`가 있으면(로그인한 사람) 문의는 처리방침이 아니라 앱의 문의하기로 바로 간다. */
/** `strong`은 더 알아보기 쉽게 굵게 둘 링크, `start`는 왼쪽 맞춤이다(로그인 화면). */
export function SiteNote({ links = [], className = '', onContact, strong, start = false }: { links?: (keyof typeof LINKS)[]; className?: string; onContact?: () => void; strong?: keyof typeof LINKS; start?: boolean }) {
  return <footer className={`site-note ${start ? 'text-left' : 'text-center'} text-[12px] leading-[18px] text-ink-3 break-keep ${className}`}>
    <p className="m-0">{UNOFFICIAL_NOTE}</p>
    {links.length ? <div className={`flex flex-wrap items-center gap-x-[8px] ${start ? '-ml-[6px] justify-start' : 'justify-center'}`}>
      {links.map((key) => {
        const link = LINKS[key];
        const look = `inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-sm px-[6px] underline underline-offset-2 ${key === strong ? 'font-bold text-ink-2' : 'text-ink-3'} active:bg-hover [@media(hover:hover)]:hover:bg-hover`;
        if (key === 'contact' && onContact) return <button key={key} type="button" className={`${look} cursor-pointer border-0 bg-transparent py-0 text-[12px]`} onClick={onContact}>{link.label}</button>;
        return <a key={key} className={look} href={link.href}
          {...('external' in link ? { target: '_blank', rel: 'noopener noreferrer' } : {})}>{link.label}</a>;
      })}
    </div> : null}
  </footer>;
}
