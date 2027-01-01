/** 동아리·학회 탭에 들어온 사람을 위한 판단: 어느 게시판을 보이나, 알림을 물을 때인가. */
export const CLUB_CAMPUS = 'club-campus';

/** 목록에 보일 동아리 게시판. 교내 글은 로그인한 누구에게나, 그 밖(외부 연합)은 받기를 켠 사람에게만. 로그인 전에는 없다. */
export function visibleClubSources(authed: boolean, sources: readonly { id: string; club?: boolean }[], subscriptions: readonly string[]): string[] {
  if (!authed) return [];
  return sources.filter((source) => source.club === true && (source.id === CLUB_CAMPUS || subscriptions.includes(source.id))).map((source) => source.id);
}

export interface ClubAlertState {
  asked: boolean;
  online: boolean;
  hasBoard: boolean;
  /** 구독 정보를 서버에서 받았는지(불러오는 중이거나 실패가 아닌지). */
  subscriptionsReady: boolean;
  subscribed: boolean;
  /** 구독한 게시판의 알림 값. 아직 못 읽었으면 undefined. */
  notify: boolean | undefined;
  /** 이 기기 알림을 브라우저에서 막았거나 스스로 껐는지. */
  deviceRefused: boolean;
}

/** 물어도 되는지. 알림이 이미 켜져 있거나 켜져 있는지 모르면 묻지 않는다. */
export function shouldAskClubAlert(state: ClubAlertState): boolean {
  if (state.asked || state.deviceRefused || !state.online || !state.hasBoard || !state.subscriptionsReady) return false;
  return !state.subscribed || state.notify === false;
}

/** [알림 받기]를 누른 뒤 보일 말. */
export function clubAlertMessage(pushStatus: string, pushError: string): string {
  if (pushStatus === 'denied') return '브라우저가 알림을 막아 두었습니다. 브라우저 설정에서 허용해 주세요';
  if (pushStatus === 'unsupported') return '알림 설정을 켰습니다. 이 브라우저에서는 알림을 받을 수 없습니다';
  if (pushStatus === 'off') return pushError || '이 기기 알림은 켜지 못했습니다. 설정 › 알림에서 다시 켤 수 있습니다';
  return '동아리 모집 알림을 켰습니다';
}
