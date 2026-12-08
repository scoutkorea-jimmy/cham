/** POST /api/members/logout — 회원 세션 쿠키를 지우고 그 토큰을 서버에서도 끊는다. 세션이 없어도 성공으로 답한다. */
import { clearMemberCookies, isSecureRequest, revokeSession } from '../../_shared/auth.js';
import { methodNotAllowed } from '../../_shared/http.js';

export async function onRequestPost({ request, env }) {
  await revokeSession(request, env, 'member');   // 빼앗긴 쿠키도 이 순간부터 못 쓴다
  const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8' });
  for (const c of clearMemberCookies({ secure: isSecureRequest(request) })) {
    headers.append('Set-Cookie', c);
  }
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
}

export const onRequestGet = methodNotAllowed;
