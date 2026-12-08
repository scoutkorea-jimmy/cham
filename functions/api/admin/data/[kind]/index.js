/**
 * 관리자 데이터 읽기·쓰기 단일 창구.
 *
 *   GET  /api/admin/data/:kind          → { items|doc, version }
 *   PUT  /api/admin/data/:kind          → 통째로 교체. { items|doc, version }
 *
 * kind: orders | applications | inquiries | products | posts
 *       cohorts | partners | popups | settings | consents | kms | visits
 *
 * '통째로 교체'로 둔 이유 — 관리자 코드가 전부 `배열을 통째로 다시 저장`하는
 * 모양이다(setProducts(a) 등). 같은 모양을 유지해야 화면 코드를 안 건드린다.
 *
 * 그 대신 두 가지를 지킨다.
 *
 * 1) **건수 제한이 없어야 한다.**
 *    예전엔 `DELETE ... WHERE id NOT IN (?,?,?…)` 로 항목마다 물음표를 하나씩 썼다.
 *    D1 은 쿼리당 바인딩 값이 100개까지라, **101건째부터 저장이 통째로 실패**했다
 *    (운영에서 재현: 100건 200 OK / 101건 500). 주문은 손님이 넣는 대로 쌓이므로
 *    반드시 닿는 한계였다. json_each 로 목록을 값 하나로 넘겨 상한을 없앤다.
 *
 * 2) **남의 작업을 조용히 덮지 않아야 한다.**
 *    두 사람이 같은 시점의 목록을 각자 읽고 각자 저장하면 나중 저장이 앞 사람 작업을
 *    되돌린다(재현됨). 읽을 때 준 version 을 저장할 때 되돌려받아, 그 사이 누가
 *    바꿨으면 409 로 거절하고 **누가 언제 바꿨는지** 알려 준다.
 */
import {
  orderRowToObj, ORDER_INSERT, orderObjToBind, attachOrderItems,
  recordRowToObj, APP_INSERT, INQ_INSERT, appBind, inqBind,
  productRowToObj, PRODUCT_INSERT, productObjToBind,
  postRowToObj, POST_INSERT, postBind,
  readCollection, writeCollection, readDoc, writeDoc, bumpVersion,
} from '../../../../_shared/store.js';
import { json, badRequest, forbidden, notFound, methodNotAllowed, readJson } from '../../../../_shared/http.js';
import { getOwnerSession } from '../../../../_shared/auth.js';
import { sanitizeHtml, safeLink } from '../../../../_shared/sanitize-html.js';
import { can, READ_PERM, WRITE_PERM } from '../../../../_shared/perm.js';
import { pruneOrphanImages } from '../../../../_shared/media.js';

const COLLECTIONS = new Set(['cohorts', 'partners', 'popups']);
const DOCS = new Set(['settings', 'consents', 'kms', 'texts']);
// 설정은 계좌·사업자정보라 owner 만 바꾼다. 나머지는 staff 도 일상 운영으로 다룬다.
const OWNER_ONLY_WRITE = new Set(['settings']);

/* 목록 버전 — 동시 편집 판정용. 표가 아직 없으면(마이그레이션 전) 0 을 주고 검사를 건너뛴다. */
async function readVersion(env, kind) {
  try {
    const row = await env.DB.prepare(
      `SELECT version, updated_at, updated_by FROM list_versions WHERE kind = ?`).bind(kind).first();
    return row ? { version: row.version, at: row.updated_at, by: row.updated_by } : { version: 0 };
  } catch { return { version: 0 }; }
}

/** 목록을 값 하나로 넘긴다 — 항목마다 물음표를 쓰면 100건에서 막힌다. */
function keepClause(table, windowed) {
  // 화면이 최근 자료만 들고 있을 때는 **그 기간 안에서만** 지운다.
  // 그러지 않으면 1년치만 보낸 저장이 그 이전 자료를 통째로 지운다.
  return windowed
    ? `DELETE FROM ${table} WHERE created_at >= ? AND id NOT IN (SELECT value FROM json_each(?))`
    : `DELETE FROM ${table} WHERE id NOT IN (SELECT value FROM json_each(?))`;
}

/* 시간이 흐르며 계속 쌓이는 표 — 기본으로 최근 것만 준다.
   상품·교육과정처럼 '지금 쓰는 것'만 있는 표는 대상이 아니다. */
const TIMED = { orders: 'orders', applications: 'applications', inquiries: 'inquiries', posts: 'posts' };

/** ?since=ISO 를 받아 검증한다. 형식이 아니면 창을 열지 않는다(전체를 준다). */
function sinceOf(url) {
  const raw = url && url.searchParams ? url.searchParams.get('since') : null;
  if (!raw) return null;
  const t = Date.parse(raw);
  if (!Number.isFinite(t)) return null;
  return new Date(t).toISOString();
}

export async function onRequestGet({ request, params, env, data }) {
  const kind = String(params.kind || '');
  /* 권한 그룹은 화면의 메뉴만 거르는 게 아니다 — 서버가 같은 키로 막아야 '보기만' 그룹이 주문의
     이름·연락처·주소를 통째로 받아 가지 못한다(2026-09-17 검토에서 잡힘: 여기와 한 건 창구·사진 창구가
     세션 유무만 보고 있었다). */
  if (READ_PERM[kind] && !can(data && data.session, READ_PERM[kind])) return forbidden('이 자료를 볼 권한이 없습니다.');
  // 화면은 이 version 을 들고 있다가 저장할 때 되돌려준다 → 그 사이 남이 바꿨는지 가린다
  const ver = await readVersion(env, kind);

  let url = null;
  try { url = new URL(request.url); } catch {}
  const since = TIMED[kind] ? sinceOf(url) : null;

  /* 기간창 안의 것만 읽고, 그 밖에 몇 건이 더 있는지 세어 함께 준다.
     화면은 그 수를 보고 '지난 자료 N건 더 보기'를 띄운다 — 있는 줄도 모르면
     운영자는 자료가 사라진 줄 안다. */
  async function timed(table, toObj, after) {
    if (!since) {
      const { results } = await env.DB.prepare(
        `SELECT * FROM ${table} ORDER BY created_at DESC`).all();
      let items = (results || []).map(toObj);
      if (after) items = await after(items);
      return json({ items, version: ver.version, since: null, older: 0 });
    }
    const [rows, older] = await Promise.all([
      env.DB.prepare(`SELECT * FROM ${table} WHERE created_at >= ? ORDER BY created_at DESC`).bind(since).all(),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE created_at < ?`).bind(since).first(),
    ]);
    let items = (rows.results || []).map(toObj);
    if (after) items = await after(items);
    return json({
      items, version: ver.version,
      since: since, older: (older && older.n) || 0,
    });
  }

  // 여러 품목 주문은 줄 목록을 함께 붙인다 — 붙이지 않으면 관리자가 '외 2건'만 보고 만다
  if (kind === 'orders')       return timed('orders', orderRowToObj, (items) => attachOrderItems(env, items));
  if (kind === 'applications') return timed('applications', (r) => recordRowToObj(r, 'apply'));
  if (kind === 'inquiries')    return timed('inquiries', (r) => recordRowToObj(r, 'inquiry'));
  if (kind === 'posts')        return timed('posts', postRowToObj);
  if (kind === 'products') {
    const { results } = await env.DB.prepare(
      `SELECT * FROM products ORDER BY sort_order, id`).all();
    return json({ items: (results || []).map(productRowToObj), version: ver.version });
  }
  if (kind === 'visits') {
    const [v, s] = await Promise.all([
      env.DB.prepare(`SELECT day, pv, uv FROM visits ORDER BY day`).all(),
      env.DB.prepare(`SELECT kind, n FROM visit_sources`).all(),
    ]);
    const visits = {}; (v.results || []).forEach((r) => { visits[r.day] = { pv: r.pv, uv: r.uv }; });
    const sources = {}; (s.results || []).forEach((r) => { sources[r.kind] = r.n; });
    return json({ visits, sources });
  }
  if (COLLECTIONS.has(kind)) return json({ items: await readCollection(env, kind), version: ver.version });
  if (DOCS.has(kind)) return json({ doc: await readDoc(env, kind), version: ver.version });

  return notFound('알 수 없는 항목입니다.');
}

export async function onRequestPut({ request, params, env, data }) {
  const kind = String(params.kind || '');
  const session = data && data.session;

  if (OWNER_ONLY_WRITE.has(kind) && (!session || session.role !== 'owner')) {
    return forbidden('설정은 관리자(owner)만 바꿀 수 있습니다.');
  }

  if (WRITE_PERM[kind] && !can(session, WRITE_PERM[kind])) return forbidden('이 자료를 바꿀 권한이 없습니다.');

  const body = await readJson(request);
  if (!body) return badRequest();

  // list_versions.updated_by 는 표시 이름 — 세션에 displayName 이라는 칸은 없다(user.display_name 이다)
  const who = (session && ((session.user && session.user.display_name) || session.username)) || null;

  /* 동시 편집 차단 — 읽을 때 준 version 과 지금 버전이 다르면 그 사이 누가 바꾼 것이다.
     그대로 저장하면 그 사람 작업이 조용히 사라진다. version 을 안 보내는 옛 화면은
     검사하지 않는다(배포 중 두 판이 섞여 돌아도 저장이 막히지 않게). */
  const cur = await readVersion(env, kind);
  if (cur.version > 0 && body.version != null && Number(body.version) !== cur.version) {
    return json({
      error: (cur.by ? cur.by + '님이' : '다른 사람이') + ' 먼저 저장했습니다. 화면을 새로 불러온 뒤 다시 해주세요.',
      code: 'conflict', by: cur.by || null, at: cur.at || null, version: cur.version,
    }, 409);
  }

  if (DOCS.has(kind)) {
    if (typeof body.doc !== 'object' || body.doc === null) return badRequest();
    await writeDoc(env, kind, body.doc);
    await bumpVersion(env, kind, who).run();
    return json({ ok: true, version: cur.version + 1 });
  }

  if (COLLECTIONS.has(kind)) {
    if (!Array.isArray(body.items)) return badRequest();
    /* 팝업·파트너의 주소는 방문자 화면에 링크·사진으로 그대로 실린다. `javascript:` 같은 주소를 받으면
       누르는 순간 그 사람 화면에서 코드가 돈다(2026-12-08 점검). 안전하지 않은 주소는 비워서 저장한다. */
    const LINKS = { partners: { url: false, logo: true }, popups: { link: false, img: true } }[kind];
    if (LINKS) {
      for (const it of body.items) {
        if (!it || typeof it !== 'object') continue;
        for (const [k, img] of Object.entries(LINKS)) {
          if (it[k] && !safeLink(it[k], img)) it[k] = '';
        }
      }
    }
    await writeCollection(env, kind, body.items);
    await bumpVersion(env, kind, who).run();
    return json({ ok: true, count: body.items.length, version: cur.version + 1 });
  }

  if (!Array.isArray(body.items)) return badRequest();
  const items = body.items;

  // 목록형은 '보낸 것이 전부' — 빠진 행은 지운다(삭제를 별도 API 없이 처리).
  // 남길 id 는 **JSON 값 하나**로 넘긴다. 항목마다 물음표를 쓰면 100건에서 막힌다.
  const keepJson = JSON.stringify(items.map((x) => String(x.id)));

  /* 화면이 최근 자료만 들고 있으면 그 기간을 함께 보낸다. 지우는 범위를 그 안으로 묶어
     **1년 이전 자료가 통째로 사라지는 사고**를 막는다. 기간을 안 보냈는데 그 표가
     기간형이면(= 전체를 들고 있다고 주장하면) 그대로 전체 교체다. */
  const putSince = TIMED[kind] ? sinceOf(new URL(request.url)) : null;
  const scoped = (table) => (putSince
    ? env.DB.prepare(keepClause(table, true)).bind(putSince, keepJson)
    : env.DB.prepare(keepClause(table, false)).bind(keepJson));

  if (kind === 'orders') {
    await env.DB.batch([
      scoped('orders'),
      ...items.map((o) => env.DB.prepare(ORDER_INSERT).bind(...orderObjToBind(o))),
      bumpVersion(env, kind, who),
    ]);
    return json({ ok: true, count: items.length, version: cur.version + 1 });
  }
  if (kind === 'applications') {
    await env.DB.batch([
      scoped('applications'),
      ...items.map((r) => env.DB.prepare(APP_INSERT).bind(...appBind(r))),
      bumpVersion(env, kind, who),
    ]);
    return json({ ok: true, count: items.length, version: cur.version + 1 });
  }
  if (kind === 'inquiries') {
    await env.DB.batch([
      scoped('inquiries'),
      ...items.map((r) => env.DB.prepare(INQ_INSERT).bind(...inqBind(r))),
      bumpVersion(env, kind, who),
    ]);
    return json({ ok: true, count: items.length, version: cur.version + 1 });
  }
  if (kind === 'products') {
    // 상세설명도 글과 같은 여과를 거친다 — 상품 권한만 있는 계정이 심은 스크립트가 소유자 화면에서 돌 수 있다
    for (const p of items) if (p.descHtml != null) p.descHtml = await sanitizeHtml(p.descHtml);
    await env.DB.batch([
      scoped('products'),
      ...items.map((p, i) => env.DB.prepare(PRODUCT_INSERT).bind(...productObjToBind(p, i))),
      bumpVersion(env, kind, who),
    ]);
    // 통째 저장은 무엇이 지워졌는지 모른다 — 주인 없는 사진을 뒤에서 정리한다
    try { await pruneOrphanImages(env, 'product'); } catch { /* 정리 실패가 저장을 되돌리진 않는다 */ }
    return json({ ok: true, count: items.length, version: cur.version + 1 });
  }
  if (kind === 'posts') {
    // 관리자 창구도 같은 여과를 거친다 — 글이 어느 문으로 들어오든 저장된 HTML 은 한 기준이다
    for (const p of items) p.html = await sanitizeHtml(p.html);
    await env.DB.batch([
      scoped('posts'),
      ...items.map((p) => env.DB.prepare(POST_INSERT).bind(...postBind(p))),
      bumpVersion(env, kind, who),
    ]);
    try { await pruneOrphanImages(env, 'post'); } catch { /* 정리 실패가 저장을 되돌리진 않는다 */ }
    return json({ ok: true, count: items.length, version: cur.version + 1 });
  }

  return notFound('알 수 없는 항목입니다.');
}

export const onRequestDelete = methodNotAllowed;
