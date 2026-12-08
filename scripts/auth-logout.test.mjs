/** 로그아웃이 서버에서도 세션을 끊는지(functions/_shared/auth.js revokeSession) — node --test scripts/auth-logout.test.mjs */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createToken, createMemberToken, revokeSession, readToken } from '../functions/_shared/auth.js';

const SECRET = 'test-secret-0123456789';

function envWith(calls) {
  return {
    ADMIN_SECRET: SECRET,
    DB: { prepare(sql) { return { bind(...args) { calls.push({ sql, args }); return { run: async () => ({}) }; } }; } },
  };
}
const req = (cookie) => new Request('https://charmjt.org/api/admin/logout', { method: 'POST', headers: { Cookie: cookie } });

test('관리자 로그아웃은 그 토큰의 발급 시각 뒤로 token_min_iat 를 올린다', async () => {
  const token = await createToken(SECRET, { uid: 3, username: 'a', role: 'owner' });
  const { iat } = await readToken(token, SECRET);
  const calls = [];
  await revokeSession(req('admin_token=' + encodeURIComponent(token)), envWith(calls), 'admin');
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /UPDATE admin_users SET token_min_iat = MAX/);
  assert.deepEqual(calls[0].args, [iat + 1, 3]);
});

test('회원 로그아웃은 members 표를 고친다', async () => {
  const token = await createMemberToken(SECRET, { mid: 9, username: 'm' });
  const calls = [];
  await revokeSession(req('member_token=' + encodeURIComponent(token)), envWith(calls), 'member');
  assert.match(calls[0].sql, /UPDATE members/);
  assert.equal(calls[0].args[1], 9);
});

test('토큰이 없거나 위조면 아무것도 고치지 않는다', async () => {
  const calls = [];
  await revokeSession(req(''), envWith(calls), 'admin');
  await revokeSession(req('admin_token=a.b.c'), envWith(calls), 'admin');
  // 회원 토큰을 관리자 자리에 넣어도 관리자 계정을 건드리지 않는다
  const m = await createMemberToken(SECRET, { mid: 3, username: 'm' });
  await revokeSession(req('admin_token=' + encodeURIComponent(m)), envWith(calls), 'admin');
  assert.equal(calls.length, 0);
});
