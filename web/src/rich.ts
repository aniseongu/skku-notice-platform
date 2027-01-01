// 서버가 nh3로 정제한 본문 HTML을 화면에 그리기 전에 한 번 더 거른다(D-016).
// 학교 게시판에서 온 내용이라 허용 목록 밖의 태그, 속성, 주소는 모두 버린다.
import DOMPurify from 'dompurify';
import { allowAiBootcampBodyUrl } from './aibootcamp-url.ts';
import { allowMedBodyUrl } from './med-url.ts';
import { allowPharmBodyUrl } from './pharm-url.ts';
import { allowStartupBodyUrl } from './startup-url.ts';
import { frameTables, safeSpan, URI_RULES } from './rich-table.ts';
import { IMAGE_MISSING_CLASS } from './cls';

const ALLOWED_TAGS = ['p', 'br', 'strong', 'b', 'em', 'i', 'u', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'a', 'img', 'h1', 'h2', 'h3', 'h4', 'blockquote', 'hr', 'span', 'div'];
const ALLOWED_ATTR = ['href', 'src', 'alt', 'colspan', 'rowspan'];

// 톨게이트 편집기는 붙여 넣은 그림을 data: 주소로 본문에 싣는다. 그림 태그의 래스터 그림만 허용한다(SVG·HTML 등은 버림).
export const DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

DOMPurify.addHook('uponSanitizeAttribute', (node, attr) => {
  const span = safeSpan(attr.attrName, attr.attrValue);
  if (span === null) { attr.keepAttr = false; return; }
  attr.attrValue = span;
  if (/^\s*data:/i.test(attr.attrValue)) {
    if (!(attr.attrName === 'src' && node.nodeName === 'IMG' && DATA_IMAGE.test(attr.attrValue))) attr.keepAttr = false;
    return;
  }
  if ((attr.attrName === 'href' || attr.attrName === 'src')
    && (!allowAiBootcampBodyUrl(attr.attrValue, attr.attrName === 'src')
      || !allowMedBodyUrl(attr.attrValue, attr.attrName === 'src')
      || !allowPharmBodyUrl(attr.attrValue, attr.attrName === 'src')
      || !allowStartupBodyUrl(attr.attrValue, attr.attrName === 'src'))) attr.keepAttr = false;
});

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  // 링크는 새 탭에서, 이 앱의 창을 건드리지 못하게 연다. 그림은 볼 때만 받는다.
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
  if (node.tagName === 'IMG') {
    node.setAttribute('loading', 'lazy');
    node.setAttribute('referrerpolicy', 'no-referrer');
  }
});

export function cleanHtml(html: string): string {
  return frameTables(DOMPurify.sanitize(html, { ALLOWED_TAGS, ALLOWED_ATTR, ...URI_RULES }));
}

// 첨부 형식은 확장자를 글자로 보여 준다(아이콘 대신, docs/DESIGN.md).
export function fileType(name: string, type?: string): string {
  const ext = (type ?? name.split('.').pop() ?? '').replace(/^\./, '').toUpperCase();
  return /^[A-Z0-9]{2,5}$/.test(ext) ? ext : '파일';
}

// 학교가 글을 고치며 그림을 바꾸면 옛 주소는 지워져 깨진 그림과 alt 글자만 남는다.
// 깨진 그림 자리에 짧은 안내를 두고, 연달아 깨지면 안내는 한 번만 보인다.
export const IMAGE_MISSING = '그림을 불러오지 못했습니다. 원문에서 확인해 주세요';

export function replaceBrokenImage(event: Event): void {
  const image = event.target;
  if (!(image instanceof HTMLImageElement)) return;
  if (image.previousElementSibling?.classList.contains('image-missing')) {
    image.remove();
    return;
  }
  const note = document.createElement('span');
  note.className = IMAGE_MISSING_CLASS;
  note.textContent = IMAGE_MISSING;
  image.replaceWith(note);
}

// error는 거품처럼 올라오지 않아서 본문 묶음에서 capture로 받는다.
export const brokenImageListener = { handleEvent: replaceBrokenImage, capture: true };
