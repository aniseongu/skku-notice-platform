"""바뀐 것이 없으면 무거운 DB 함수 호출을 건너뛴다(reuse_duplicate_ai, enqueue_graduation_assessments).

함수가 읽는 입력의 서명(건수·가장 늦은 시각·작은 표의 행)을 호출 **전에** 읽고,
호출 결과가 0건일 때만 저장한다.
다음 실행에서 서명이 같으면 건너뛴다. 호출 중이나 뒤에 생긴 변화는 서명이 달라져 다음 실행에서 부른다.
서명으로 못 잡는 것(시간이 지나 생기는 재시도, 늦게 커밋된 갱신)은 2시간마다 한 번 부르는 것으로 막는다.
상태·서명을 읽거나 쓰지 못하면 언제나 부른다.
"""
import hashlib
import json
from collections.abc import Callable
from datetime import datetime, timedelta
from pathlib import Path

# 타이머가 10분 간격이라 50분이 지나면 부른다(시간이 지나 생기는 재시도도 1시간 안에 처리된다).
SAFETY_INTERVAL = timedelta(minutes=50)


def gated_call(
    state_dir: str | None, name: str, now: datetime, signature: Callable[[], object],
    call: Callable[[], tuple[int, bool]], errors: tuple[type[Exception], ...] = (),
) -> int:
    """call은 (처리 건수, 모두 성공했는지)를 준다. 건너뛰면 0."""
    if not state_dir:
        return call()[0]
    path = Path(state_dir) / f"gate-{name}.json"
    try:
        current = hashlib.sha256(json.dumps(signature(), sort_keys=True).encode()).hexdigest()
    except (*errors, ValueError, KeyError, TypeError):
        current = None
    if current is not None:
        try:
            saved = json.loads(path.read_text())
            age = now - datetime.fromisoformat(saved["at"])
            if saved["signature"] == current and timedelta(0) <= age < SAFETY_INTERVAL:
                return 0
        except (OSError, ValueError, KeyError, TypeError):
            pass
    try:
        path.unlink(missing_ok=True)   # 호출이 실패하거나 처리한 것이 있으면 다음 실행에도 부른다
    except OSError:
        return call()[0]
    count, complete = call()
    if current is not None and complete and count == 0:
        try:
            path.write_text(json.dumps({"signature": current, "at": now.isoformat()}))
        except OSError:
            pass
    return count
