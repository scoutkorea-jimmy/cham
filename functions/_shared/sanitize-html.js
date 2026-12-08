/**
 * 글 본문 HTML 여과 — **저장할 때 한 번**, 허용 목록 방식.
 *
 * **왜.** 소식마당 글은 강사 회원도 쓴다(2026-07-31 글쓰기 권한). 에디터가 만든 HTML 을 그대로 저장하고
 * 그대로 내보내면(공개 화면 `board.js` · 서버 렌더 `post-seo.js` 둘 다) 스크립트 한 줄로 **방문자 전원의
 * 브라우저에서 코드가 돈다**(저장형 XSS). 계정 하나가 잘못 쓰이거나 뚫리면 사이트 전체가 위험하다.
 * 화면에서 거르면 화면을 거치지 않는 요청은 못 거른다 — 그래서 서버가 저장 직전에 거른다.
 *
 * **무엇을 남기나.** 편집기(Tiptap)가 만드는 것만: 문단·제목·굵게·밑줄·형광펜·정렬·목록·체크리스트·인용·
 * 코드·표·그림·유튜브. 모르는 태그는 **글자만 남기고** 태그를 벗기고, 위험한 태그(script·style·object·form…)는
 * 내용까지 버린다. 속성은 아는 것만, 주소는 http(s)·mailto·tel·상대 주소(그림은 data:image 도)만,
 * 인라인 style 은 색·정렬·크기 같은 것만.
 *
 * HTMLRewriter 는 워커의 내장 파서라 따로 받을 라이브러리가 없고, 200KB 본문도 스트림으로 지나간다.
 */
const KEEP = new Set([
  'p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'del', 'mark', 'span', 'a', 'small', 'sub', 'sup',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'hr',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'colgroup', 'col',
  'img', 'figure', 'figcaption', 'div', 'label', 'input', 'iframe', 'video', 'source',
]);
// 내용까지 버린다 — 글자로 남겨 봐야 코드 조각이다
/* xmp·noembed·noframes·title·plaintext 는 **안을 원문 텍스트로 읽는 태그**다. 파서가 안쪽을 태그로 보지 않으므로
   아래 처리기도 안쪽 <img onerror> 를 만나지 못한다. 껍데기만 벗기면(removeAndKeepContent) 그 원문이
   그대로 저장돼 화면에서 태그로 되살아난다 — 2026-12-08 점검에서 다섯 가지 모두 재현됐다. 내용째 버린다. */
const DROP = new Set(['script', 'style', 'noscript', 'template', 'object', 'embed', 'applet', 'meta', 'link', 'base', 'form', 'svg', 'math', 'textarea', 'select', 'button',
  'xmp', 'noembed', 'noframes', 'title', 'plaintext']);
const ATTRS = new Set([
  'href', 'src', 'alt', 'title', 'class', 'style', 'colspan', 'rowspan', 'width', 'height', 'target', 'rel',
  'start', 'type', 'checked', 'disabled', 'data-type', 'data-checked', 'align', 'controls', 'poster', 'loading',
  'allow', 'allowfullscreen', 'frameborder',
]);
const STYLE_PROPS = new Set([
  'color', 'background-color', 'text-align', 'font-size', 'font-family', 'font-weight', 'font-style',
  'text-decoration', 'line-height', 'width', 'height', 'max-width', 'margin-left', 'padding-left',
  'border', 'border-collapse', 'vertical-align', 'white-space',
]);
const FRAME_SRC = /^https:\/\/(www\.)?(youtube\.com|youtube-nocookie\.com|player\.vimeo\.com)\//i;
// 제어문자·공백 — 스킴 사이에 끼워 넣어 검사를 피하는 수법을 막는다 (예: java + 줄바꿈 + script:)
const CONTROL = /[\x00-\x20\x7f]/g;

/* HTMLRewriter 는 속성값을 **엔티티를 풀지 않은 채** 준다. 브라우저는 풀어서 읽으므로
   `java&#x09;script:` · `javascript&colon;` 이 검사를 지나 `javascript:` 로 실행됐다(2026-12-08 재현).
   숫자 엔티티와 스킴을 숨기는 데 쓰이는 이름 엔티티를 풀고 나서 본다. */
const NAMED = { colon: ':', tab: '\t', newline: '\n', nbsp: ' ', amp: '&', sol: '/', quot: '"', apos: "'", lpar: '(', rpar: ')' };
// 범위를 넘는 번호는 fromCodePoint 가 던진다 — 저장이 500 으로 죽지 않게 대체 문자로
const cp = (n) => String.fromCodePoint(Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? n : 0xfffd);
function decodeEntities(v) {
  let prev;
  let s = String(v || '');
  do {          // &amp;#x09; 처럼 겹쳐 쓴 것도 끝까지 푼다
    prev = s;
    s = s.replace(/&#x([0-9a-f]+);?/gi, (_, h) => cp(parseInt(h, 16)))
      .replace(/&#(\d+);?/g, (_, d) => cp(Number(d)))
      .replace(/&([a-z]+);?/gi, (m, n) => (Object.prototype.hasOwnProperty.call(NAMED, n.toLowerCase()) ? NAMED[n.toLowerCase()] : m));
  } while (s !== prev);
  return s;
}

/** 주소가 안전한가. */
function safeUrl(v, allowDataImage) {
  const s = decodeEntities(v).replace(CONTROL, '').toLowerCase();
  if (!s) return false;
  // 스킴이 놓일 자리(첫 / ? # 앞)에 풀리지 않은 엔티티가 남아 있으면 무엇으로 읽힐지 장담할 수 없다
  if (/&/.test(s.split(/[/?#]/)[0])) return false;
  if (/^(https?:|mailto:|tel:)/.test(s)) return true;
  if (allowDataImage && /^data:image\/(png|jpe?g|gif|webp|avif);base64,/.test(s)) return true;
  if (/^[a-z][a-z0-9+.-]*:/.test(s)) return false;     // 그 밖의 스킴(javascript: · vbscript: · data:)
  return true;                                        // 상대 주소
}

/** 인라인 style — 아는 속성만, 값에 url()·expression·꺾쇠·역슬래시가 없을 때만 */
function safeStyle(v) {
  /* 먼저 푼다. 쪼갠 뒤에 풀면 `u&#x72;l(` 의 세미콜론에서 잘려 검사를 비켜 간다.
     푼 값을 다시 속성에 넣으므로 따옴표도 막는다. */
  return decodeEntities(v).split(';').map((d) => d.trim()).filter(Boolean).map((d) => {
    const i = d.indexOf(':');
    if (i < 0) return null;
    const prop = d.slice(0, i).trim().toLowerCase();
    const val = d.slice(i + 1).trim();
    if (!STYLE_PROPS.has(prop)) return null;
    if (/url\s*\(|expression|javascript|["<>\\]/i.test(val)) return null;
    return prop + ': ' + val;
  }).filter(Boolean).join('; ');
}

const handler = {
  element(el) {
    const tag = el.tagName.toLowerCase();
    if (DROP.has(tag)) { el.remove(); return; }
    if (!KEEP.has(tag)) { el.removeAndKeepContent(); return; }

    const attrs = [];
    for (const [name, value] of el.attributes) attrs.push([name.toLowerCase(), value]);

    for (const [name, value] of attrs) {
      if (!ATTRS.has(name) || name.startsWith('on')) { el.removeAttribute(name); continue; }
      if (name === 'href' || name === 'src' || name === 'poster') {
        if (!safeUrl(value, tag === 'img' && name === 'src')) el.removeAttribute(name);
        continue;
      }
      if (name === 'style') {
        const clean = safeStyle(value);
        if (clean) el.setAttribute('style', clean); else el.removeAttribute('style');
      }
    }

    // 새 창 링크는 여는 쪽이 부모 창을 못 만지게
    if (tag === 'a' && String(el.getAttribute('target') || '').toLowerCase() === '_blank') {
      el.setAttribute('rel', 'noopener noreferrer');
    }
    // 체크리스트의 체크박스만 — 다른 입력 칸은 글에 있을 이유가 없다
    if (tag === 'input' && String(el.getAttribute('type') || '').toLowerCase() !== 'checkbox') el.remove();
    // 끼워 넣는 프레임은 영상 사이트만
    if (tag === 'iframe') {
      const src = String(el.getAttribute('src') || '');
      if (!FRAME_SRC.test(src)) { el.remove(); return; }
      el.removeAttribute('srcdoc');
      el.setInnerContent('');          // 프레임 안쪽도 원문 텍스트다 — 남길 이유가 없다
      el.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation allow-popups');
      el.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
    }
  },
};

/** 여과된 HTML 문자열. 빈 값은 그대로 돌려준다. */
export async function sanitizeHtml(html) {
  if (html == null || html === '') return html;
  const res = new HTMLRewriter().on('*', handler)
    .transform(new Response(String(html), { headers: { 'content-type': 'text/html; charset=utf-8' } }));
  return await res.text();
}

/* 본문 밖에서 받는 주소(팝업 링크·파트너 누리집·로고 사진)도 같은 기준으로 본다 — 기준이 둘이면 한쪽만 고쳐진다. */
export const safeLink = (v, allowDataImage = false) => safeUrl(v, allowDataImage);
