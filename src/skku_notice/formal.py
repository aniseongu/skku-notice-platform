"""저장된 해요체 글(AI 판정 이유)을 알림에 넣을 때 합니다체로 바꾼다.

web/src/formal.ts와 같은 규칙이다. 한쪽을 고치면 다른 쪽도 고친다.
둘은 tests/fixtures/formal-cases.json의 같은 사례로 시험한다.
확실한 서술어만 바꾸고 모르는 말끝은 그대로 둔다.
"""
from __future__ import annotations

import re

_RIEUL, _BIEUP = 8, 17
_OPEN = {9: 8, 14: 13, 10: 11, 6: 20}  # 봐→보, 줘→주, 돼→되, 보여→보이
_WORDS: list[tuple[str, str | None]] = sorted([
    *((word, None) for word in (
        "때문에", "밖에", "들어", "물어", "걸어", "실어", "이어", "그래")),
    ("아니에", "아닙니다"), ("도와", "돕습니다"), ("지어", "짓습니다"), ("나아", "낫습니다"),
    ("들러", "들릅니다"), ("따라", "따릅니다"), ("치러", "치릅니다"), ("써", "씁니다"), ("꺼", "끕니다"),
    ("커", "큽니다"), ("떠", "뜹니다"), ("바빠", "바쁩니다"), ("나빠", "나쁩니다"),
    ("켜", "켭니다"), ("펴", "폅니다"),
    *((word, f"{word[:-1]}{chr(ord(word[-1]) + _BIEUP)}니다") for word in (
        "놀라", "바라", "자라", "내", "빼", "깨", "올라가", "내려가", "들어가", "넘어가", "돌아가", "나가",
        "벗어나", "일어나", "나타나", "만나", "끝나", "지나", "떠나")),
], key=lambda pair: -len(pair[0]))
_U_VERB = tuple("배채비세키외치재피태깨지메띄끼")
_TARGET = re.compile(
    r"‘[^’\n]*’|“[^”\n]*”|\"[^\"\n]*\"|'[^'\n]*'|「[^」\n]*」"
    r"|([가-힣A-Za-z0-9)\]%]*[가-힣])요(?![가-힣A-Za-z0-9])(?!\s*[?？])")


def _parts(char: str) -> tuple[int, int, int] | None:
    code = ord(char) - 0xAC00 if char else -1
    return (code // 588, code % 588 // 28, code % 28) if 0 <= code < 11172 else None


def _join(cho: int, jung: int, jong: int) -> str:
    return chr(0xAC00 + cho * 588 + jung * 28 + jong)


def _ending(stem: str) -> str | None:
    if stem == "거예":
        return "겁니다"
    for word, to in _WORDS:
        if stem.endswith(word):
            return None if to is None else stem[:-len(word)] + to
    if stem.endswith(("이에", "이예")):
        return f"{stem[:-2]}입니다"
    if stem.endswith(("예", "에")):
        return f"{stem[:-1]}입니다"
    last, head = stem[-1], stem[:-1]
    cho, jung, jong = _parts(last) or (0, 0, 1)
    if jong:
        return None
    before = _parts(head[-1:])
    if last == "해":
        return f"{head}합니다"
    if last in "어아" and before:
        if before[2] not in (0, _RIEUL):
            return f"{head}습니다"
        return f"{head[:-1]}{_join(before[0], before[1], _BIEUP)}니다"
    if last == "워" and before and before[2] == 0 and not head.endswith(_U_VERB):
        return f"{head[:-1]}{_join(before[0], before[1], _BIEUP)}습니다"
    if last in "라러" and before and before[2] == _RIEUL:
        return f"{head[:-1]}{_join(before[0], before[1], 0)}릅니다"
    return None if jung not in _OPEN or last == "셔" else f"{head}{_join(cho, _OPEN[jung], _BIEUP)}니다"


def formal(text: str) -> str:
    def swap(match: re.Match[str]) -> str:
        stem = match.group(1)
        return match.group(0) if stem is None else _ending(stem) or match.group(0)

    return _TARGET.sub(swap, text)
