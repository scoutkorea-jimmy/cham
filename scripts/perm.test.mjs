/** 권한 그룹 부여 규칙(functions/_shared/perm.js grantError) — node --test scripts/perm.test.mjs */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { grantError } from '../functions/_shared/perm.js';

const staff = { role: 'staff', roleId: 7, perms: ['accounts.manage', 'content.manage'] };
const owner = { role: 'owner', roleId: 1, perms: null };

test('owner 는 무엇이든 담는다', () => {
  assert.equal(grantError(owner, ['system.manage', 'members.view'], 1), null);
});

test('owner 가 아니면 자기 그룹의 권한을 바꾸지 못한다', () => {
  assert.match(grantError(staff, ['content.manage'], 7), /owner/);
});

test('갖지 않은 권한은 다른 그룹에도 주지 못한다', () => {
  assert.match(grantError(staff, ['members.view'], 9), /갖고 있지 않은/);
  assert.equal(grantError(staff, ['content.manage'], 9), null);
  assert.equal(grantError(staff, ['content.manage'], null), null);
});
