"""앱 아이콘, 화면용 SVG 스프라이트, ntfy 알림 아이콘(PNG)을 한 곳의 선 정의에서 만든다.

실행: uv run --no-project --with resvg-py python scripts/build_icons.py
웨일 확장(icampus-check-icon/gen.py)처럼 원본 선은 여기에만 두고, 결과 파일은 손으로 고치지 않는다.
"""

# ruff: noqa: E501 - SVG 경로와 생성 마크업 문자열은 줄바꿈하기 어렵다.

import re
from pathlib import Path

import resvg_py

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web" / "public"
SRC = Path(__file__).resolve().parent / "icon_src"

# 성균관대 상징색 진녹색(Pantone 3435C). 웨일 확장 아이콘과 같은 값이다.
BRAND = "#124532"
GINKGO_YELLOW = "#f2c14e"

# 24 격자, 선 1.75, 둥근 끝. 한 세트만 쓴다(웨일 DESIGN 5절).
ICONS = {
    # 아래 lucide 아이콘(ISC, https://github.com/lucide-icons/lucide/blob/main/icons/): share, check, select-list(list-checks), mail, mail-open, write(square-pen). 화면 스프라이트에만 쓴다(NOTIFY 아님).
    "share": '<path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><path d="m16 6-4-4-4 4"/><path d="M12 2v13"/>',
    "check": '<path d="M20 6 9 17l-5-5"/>',
    # 은행잎(성균관대 상징): 아래 꼭짓점에서 퍼지는 부채꼴, 위 가장자리 가운데가 갈라진다.
    "ginkgo": '<path d="M12 15.5V21"/><path d="M12 15.5 3.8 8.2C5.6 5.4 8.6 4.1 11.2 4.5L12 7.6l.8-3.1c2.6-.4 5.6.9 7.4 3.7z"/>',
    "coin": '<circle cx="12" cy="12" r="8.5"/><path d="M8.2 8.8l1.6 6.4 2.2-5 2.2 5 1.6-6.4M7.6 11.6h8.8"/>',
    "briefcase": '<rect x="3.5" y="7" width="17" height="13" rx="2"/><path d="M8.5 7V5.5A1.5 1.5 0 0 1 10 4h4a1.5 1.5 0 0 1 1.5 1.5V7M3.5 12.5h17"/>',
    "calendar": '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M8.5 3v4M15.5 3v4M4 10h16M9.5 14h5v3h-5z"/>',
    "trophy": '<path d="M8 4h8v5.5a4 4 0 0 1-8 0zM8 6H5.5v1.2A2.8 2.8 0 0 0 8 10M16 6h2.5v1.2A2.8 2.8 0 0 1 16 10M12 13.5V17M9 20h6M10 17h4v3h-4z"/>',
    "book": '<path d="M12 6.5C10.5 5 8.3 4.5 4 4.5v13c4.3 0 6.5.5 8 2 1.5-1.5 3.7-2 8-2v-13c-4.3 0-6.5.5-8 2zM12 6.5v13"/>',
    "alarm": '<circle cx="12" cy="13" r="7"/><path d="M12 9.5V13l2.5 1.5M5 4 3 6M19 4l2 2"/>',
    "search": '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/>',
    "refresh": '<path d="M19.5 11A7.5 7.5 0 1 0 17.6 16M19.5 5v6h-6"/>',
    "plus": '<path d="M12 5v14M5 12h14"/>',
    "close": '<path d="M6 6l12 12M18 6 6 18"/>',
    "back": '<path d="M15 5l-7 7 7 7"/>',
    "panel": '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M14.5 4.5v15"/>',
    "clip": '<path d="M15.5 7.5 9 14a1.8 1.8 0 0 0 2.5 2.5L18 10a3.5 3.5 0 0 0-5-5l-6.6 6.6a5.2 5.2 0 0 0 7.4 7.4L19 14"/>',
    "list": '<path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>',
    "select-list": '<path d="M13 5h8M13 12h8M13 19h8M3 17l2 2 4-4M3 7l2 2 4-4"/>',
    "user-check": '<circle cx="10" cy="8" r="4"/><path d="M3.5 20a6.5 6.5 0 0 1 10.3-5.3M15 19l2 2 4-4"/>',
    # 출처: https://github.com/lucide-icons/lucide/blob/main/icons/bookmark.svg (선 굵기만 이 세트에 맞춤)
    "bookmark": '<path d="M17 3a2 2 0 0 1 2 2v15a1 1 0 0 1-1.496.868l-4.512-2.578a2 2 0 0 0-1.984 0l-4.512 2.578A1 1 0 0 1 5 20V5a2 2 0 0 1 2-2z"/>',
    # 저장한 상태: 같은 모양을 채운다.
    "bookmark-on": '<path fill="currentColor" d="M17 3a2 2 0 0 1 2 2v15a1 1 0 0 1-1.496.868l-4.512-2.578a2 2 0 0 0-1.984 0l-4.512 2.578A1 1 0 0 1 5 20V5a2 2 0 0 1 2-2z"/>',
    "mail": '<rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/>',
    "write": '<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z"/>',
    "mail-open": '<path d="M21.2 8.4c.5.38.8.97.8 1.6v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V10a2 2 0 0 1 .8-1.6l8-6a2 2 0 0 1 2.4 0l8 6Z"/><path d="m22 10-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 10"/>',
}

# 알림 종류별 아이콘 이름 (ntfy 알림과 화면 목록 앞 표시에 같이 쓴다)
NOTIFY = ["ginkgo", "coin", "briefcase", "calendar", "trophy", "book", "alarm"]

STROKE = 'fill="none" stroke="{color}" stroke-width="{width}" stroke-linecap="round" stroke-linejoin="round"'


def tile(name: str, size: int = 128, radius: int = 28, scale: float = 3.3) -> str:
    """진녹색 타일 위 흰 선. 웨일 알림 아이콘(notify-*.svg)과 같은 틀이다."""
    offset = (size - 24 * scale) / 2
    stroke = STROKE.format(color="#ffffff", width=1.75)
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{size}" height="{size}" viewBox="0 0 {size} {size}">'
        f'<rect width="{size}" height="{size}" rx="{radius}" fill="{BRAND}"/>'
        f'<g transform="translate({offset:.2f} {offset:.2f}) scale({scale})" {stroke}>{ICONS[name]}</g></svg>'
    )


# 다크 모드: 바탕은 진녹색 그대로, 도형만 맑은 초록. SVG는 안에 미디어 쿼리를 넣어 스스로 바뀌고,
# PNG는 미디어 쿼리가 없으므로 *-dark.png를 따로 만들어 index.html의 <link media="(prefers-color-scheme: dark)">로 골라 쓴다.
DARK_LINE = "#4fd896"
LIGHT_LINE = "#ffffff"
THEME_STYLE = f"<style>.art{{color:{LIGHT_LINE}}}@media(prefers-color-scheme:dark){{.art{{color:{DARK_LINE}}}}}</style>"

# 성공 V6.1 FINAL 원본(scripts/icon_src/README.md 참고). 경로 데이터는 읽어서 그대로 쓴다.
TILE_TRANSFORM = "translate(6.4 9.55) scale(.9)"
SAFE_TRANSFORM = "translate(17.92 20.44) scale(.72)"


def _inner(name: str) -> str:
    """원본 SVG의 <title> 뒤부터 닫는 </svg> 앞까지(메타데이터 제외)."""
    text = (SRC / name).read_text(encoding="utf-8")
    return re.search(r"</title>(.*)</svg>", text, re.S).group(1).strip()


def app_icon(size: int, full_bleed: bool, variant: str = "auto", safe: bool = False) -> str:
    """진녹색 타일 위 성공 심볼. full_bleed는 maskable·Apple Touch(가장자리가 잘림)용이고, 아니면 둥근 타일이다.

    safe는 안전 영역용 축소 배치(maskable·monochrome·Apple Touch). 도형은 어느 경우에나 같다.
    """
    art = _inner("brand-symbol.svg")
    transform = SAFE_TRANSFORM if safe or full_bleed else TILE_TRANSFORM
    style = ""
    if variant == "auto":
        style = THEME_STYLE
    elif variant == "monochrome":
        art = art.replace("currentColor", "#ffffff").replace("#f2c14e", "#ffffff")
    else:
        art = art.replace("currentColor", DARK_LINE if variant == "dark" else LIGHT_LINE)
    if variant == "monochrome":
        background = ""
    elif full_bleed:
        background = f'<rect width="128" height="128" fill="{BRAND}"/>'
    else:
        background = f'<rect width="128" height="128" rx="28" fill="{BRAND}"/>'
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{size}" height="{size}" viewBox="0 0 128 128">'
        f'{style}{background}<g class="art" transform="{transform}">{art}</g></svg>'
    )


def brand_symbol() -> str:
    """배경 없는 성공 심볼(currentColor). 사이드바·헤더처럼 화면 바탕 위에 그릴 때 쓴다."""
    return f'<symbol id="brand" viewBox="0 0 128 128">{_inner("brand-symbol.svg")}</symbol>'


def brand_wordmark() -> str:
    """성공 워드마크(currentColor, 직접 만든 경로)."""
    return f'<symbol id="wordmark" viewBox="-1 0 119 65">{_inner("brand-wordmark.svg")}</symbol>'


SPRITE_NOTE = "<!-- 출처(ISC): https://github.com/lucide-icons/lucide/blob/main/icons/list-checks.svg , share.svg, check.svg -->\n"


def sprite() -> str:
    stroke = STROKE.format(color="currentColor", width=1.75)
    symbols = "".join(f'<symbol id="{name}" viewBox="0 0 24 24" {stroke}>{body}</symbol>' for name, body in ICONS.items())
    return f'{SPRITE_NOTE}<svg xmlns="http://www.w3.org/2000/svg">{symbols}{brand_symbol()}{brand_wordmark()}</svg>\n'


def png(svg: str, path: Path, size: int) -> None:
    path.write_bytes(bytes(resvg_py.svg_to_bytes(svg_string=svg, width=size, height=size)))


def main() -> None:
    (WEB / "icons" / "notify").mkdir(parents=True, exist_ok=True)
    (WEB / "favicon.svg").write_text(app_icon(32, full_bleed=False) + "\n", encoding="utf-8")
    (WEB / "icon.svg").write_text(app_icon(128, full_bleed=False) + "\n", encoding="utf-8")
    for suffix, variant in (("", "light"), ("-dark", "dark")):
        for size in (48, 192, 512):
            png(app_icon(size, False, variant), WEB / f"icon-{size}{suffix}.png", size)
        png(app_icon(512, True, variant), WEB / f"icon-maskable-512{suffix}.png", 512)
        png(app_icon(180, True, variant), WEB / f"apple-touch-icon{suffix}.png", 180)
    png(app_icon(512, True, "monochrome", safe=True), WEB / "icon-monochrome-512.png", 512)
    (WEB / "icons" / "sprite.svg").write_text(sprite(), encoding="utf-8")
    for name in NOTIFY:
        svg = tile(name)
        (WEB / "icons" / "notify" / f"{name}.svg").write_text(svg + "\n", encoding="utf-8")
        png(svg, WEB / "icons" / "notify" / f"{name}.png", 256)


if __name__ == "__main__":
    main()
