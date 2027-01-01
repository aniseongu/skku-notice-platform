import { Component, type ReactNode } from 'react';
import { SOLID_BUTTON } from './cls';

interface State { failures: number }

/**
 * 화면을 그리다 오류가 나면 흰 화면으로 두지 않는다(토스 기준: 사용자에게 해결을 떠넘기지 않고, 스스로 먼저 복구한다).
 * 1) 처음 오류는 조용히 한 번 다시 그려 본다(일시적인 데이터 모양 문제는 이걸로 풀린다).
 * 2) 그래도 같은 오류가 나면 이유 설명 대신 단추 하나("다시 불러오기")만 준다. 새로고침이라는 말은 쓰지 않는다.
 * 오류 내용은 notice-app의 보고 함수가 이미 서버로 남긴다.
 */
export class AppErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { failures: 0 };

  componentDidCatch(): void {
    this.setState((state) => ({ failures: state.failures + 1 }));
  }

  render() {
    if (this.state.failures >= 2) {
      return <main className="flex min-h-dvh flex-col items-center justify-center gap-[16px] bg-bg px-[24px] text-center" role="alert">
        <p className="m-0 text-[20px] leading-[28px] font-bold text-ink break-keep">화면을 불러오지 못했습니다</p>
        <p className="m-0 text-[15px] leading-[22px] text-ink-2 break-keep">잠시 뒤에 다시 불러오면 됩니다</p>
        <button type="button" className={`${SOLID_BUTTON} w-full max-w-[320px]`} onClick={() => { location.reload(); }}>다시 불러오기</button>
      </main>;
    }
    return this.props.children;
  }
}
