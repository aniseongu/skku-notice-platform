import type { ReactNode } from 'react';

/* 본 사이트(notice-shell의 BellIcon·GearIcon)와 같은 선 아이콘: 24px 좌표, 선 두께 1.75, 둥근 끝. 새 아이콘 라이브러리는 쓰지 않는다. */
const base = 'i size-[18px] flex-none fill-none stroke-current [stroke-width:1.75] [stroke-linecap:round] [stroke-linejoin:round]';
const make = (paths: ReactNode) => function AdminIcon() { return <svg className={base} aria-hidden="true" viewBox="0 0 24 24">{paths}</svg>; };

export const PulseIcon = make(<path d="M3 12h4l3-8 4 16 3-8h4" />);
export const UsersIcon = make(<><circle cx="9" cy="8" r="3.2" /><path d="M3 20a6 6 0 0 1 12 0" /><path d="M16 5.2a3.2 3.2 0 0 1 0 5.6M18 20a6 6 0 0 0-2.6-5" /></>);
export const FlagIcon = make(<path d="M5 21V4h11l-2 4 2 4H5" />);
export const MessageIcon = make(<path d="M4 5h16v11H10l-4 4v-4H4z" />);
export const CheckCircleIcon = make(<><circle cx="12" cy="12" r="9" /><path d="m8 12.5 2.6 2.6L16 9.5" /></>);
export const ServerIcon = make(<><rect x="3" y="4" width="18" height="7" rx="2" /><rect x="3" y="13" width="18" height="7" rx="2" /><path d="M7 7.5h.01M7 16.5h.01" /></>);
export const ChartIcon = make(<><path d="M4 4v16h16" /><path d="m7 15 4-5 3 3 5-6" /></>);
export const BarsIcon = make(<path d="M6 20v-8M12 20V5M18 20v-5" />);
export const ClockIcon = make(<><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>);
export const AlertIcon = make(<><path d="M12 4 3 20h18z" /><path d="M12 10v4M12 17h.01" /></>);
export const WorkerIcon = make(<><path d="M12 3 3 8l9 5 9-5z" /><path d="m3 13 9 5 9-5" /></>);
export const PlusSquareIcon = make(<><rect x="4" y="4" width="16" height="16" rx="3" /><path d="M12 8v8M8 12h8" /></>);
export const InfoIcon = make(<><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></>);
export const DatabaseIcon = make(<><ellipse cx="12" cy="6" rx="8" ry="3" /><path d="M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6" /></>);
export const InboxIcon = make(<><path d="M4 13l2.2-7h11.6L20 13v6H4z" /><path d="M4 13h4.5l1 2h5l1-2H20" /></>);
