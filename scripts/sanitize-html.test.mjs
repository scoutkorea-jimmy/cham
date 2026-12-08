/**
 * 글·상품 본문 HTML 여과기(functions/_shared/sanitize-html.js) 회귀 검사.
 *
 * 여과기는 워커 내장 HTMLRewriter 를 쓰므로 Node 에서 바로 부를 수 없다 —
 * wrangler 가 함께 설치하는 miniflare(로컬 workerd)에서 돌린다. `npm ci` 뒤:
 *   node --test scripts/sanitize-html.test.mjs
 *
 * 2026-12-08 점검에서 재현된 우회가 다시 열리지 않는지 본다.
 */
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';

const SANITIZER = fileURLToPath(new URL('../functions/_shared/sanitize-html.js', import.meta.url));

let mf;
before(async () => {
  mf = new Miniflare({
    modules: [
      { type: 'ESModule', path: 'worker.mjs', contents:
        "import { sanitizeHtml } from './sanitize-html.js';" +
        'export default { async fetch(r) { return new Response(await sanitizeHtml(await r.text())); } };' },
      { type: 'ESModule', path: 'sanitize-html.js', contents: await (await import('node:fs/promises')).readFile(SANITIZER, 'utf8') },
    ],
    // 로컬 workerd 가 운영 호환일(wrangler.toml)보다 낡을 수 있다 — HTMLRewriter 동작은 같다
    compatibilityDate: '2026-06-01',
  });
});
after(async () => { if (mf) await mf.dispose(); });

async function clean(html) {
  const r = await mf.dispatchFetch('http://local/', { method: 'POST', body: html });
  return r.text();
}

const RUNNABLE = /<img[^>]*\son\w+=|<script|javascript:/i;

test('원문 텍스트 태그 안에 숨긴 태그가 되살아나지 않는다', async () => {
  for (const tag of ['xmp', 'noembed', 'noframes', 'title', 'plaintext']) {
    const out = await clean(`<p>앞</p><${tag}><img src=x onerror=alert(1)></${tag}><p>뒤</p>`);
    assert.doesNotMatch(out, RUNNABLE, tag + ': ' + out);
    assert.match(out, /<p>앞<\/p>/);
  }
});

test('엔티티로 숨긴 javascript: 링크를 지운다', async () => {
  for (const href of [
    'java&#x09;script:alert(1)', 'javascript&colon;alert(1)', 'jav&#97;script:alert(1)',
    '&#106;avascript:alert(1)', 'javascript&#x3A;alert(1)', 'java&amp;#x09;script:alert(1)',
    'java&Tab;script:alert(1)', 'JaVaScRiPt:alert(1)',
  ]) {
    const out = await clean(`<a href="${href}">x</a>`);
    assert.doesNotMatch(out, /href=/, href + ' → ' + out);
  }
});

test('편집기가 만드는 정상 본문은 그대로 남는다', async () => {
  const ok = '<p style="text-align: center">가운데 <strong>굵게</strong> <a href="https://charmjt.org/news?a=1&amp;b=2" target="_blank">링크</a></p>' +
    '<p><a href="/product?id=p1">상대</a> <a href="mailto:a@b.kr">메일</a></p>' +
    '<img src="/api/images/i123" alt="사진">';
  const out = await clean(ok);
  assert.match(out, /href="https:\/\/charmjt\.org\/news\?a=1&amp;b=2"/);
  assert.match(out, /href="\/product\?id=p1"/);
  assert.match(out, /href="mailto:a@b\.kr"/);
  assert.match(out, /rel="noopener noreferrer"/);
  assert.match(out, /src="\/api\/images\/i123"/);
  assert.match(out, /style="text-align: center"/);
});

test('유튜브 프레임은 남기되 안쪽 원문은 비운다', async () => {
  const out = await clean('<iframe src="https://www.youtube-nocookie.com/embed/x"><img src=x onerror=alert(1)></iframe>');
  assert.match(out, /<iframe[^>]+youtube-nocookie/);
  assert.match(out, /sandbox=/);
  assert.doesNotMatch(out, /onerror/);
});

test('기존 차단은 그대로다', async () => {
  assert.equal(await clean('<p>ok</p><script>alert(1)</script>'), '<p>ok</p>');
  assert.doesNotMatch(await clean('<img src=x onerror=alert(1)>'), /onerror/);
  assert.doesNotMatch(await clean('<iframe src="https://evil.example/"></iframe>'), /iframe/);
  assert.doesNotMatch(await clean('<p style="background-color: u&#x72;l(x)">a</p>'), /style=/);
  assert.doesNotMatch(await clean('<p style="color: red&quot; onclick=&quot;alert(1)">a</p>'), /onclick/);
});
