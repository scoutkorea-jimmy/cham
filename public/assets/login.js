/* 관리자 로그인 화면 로직. login.html 안에 있던 인라인 스크립트를 옮겼다 —
   사이트 CSP 가 인라인 스크립트를 막기 때문이다(_headers). 동작은 그대로다. */
(function () {
  'use strict';

  /* 돌아갈 곳 — ?next 는 사용자가 고칠 수 있으니 같은 사이트 안의 경로만 허용한다.
     '//evil.com' 같은 값을 그대로 쓰면 로그인 직후 남의 사이트로 보내는 통로가 된다. */
  function safeNext() {
    var raw = '';
    try { raw = new URLSearchParams(location.search).get('next') || ''; } catch (e) {}
    if (!raw || raw.charAt(0) !== '/' || raw.charAt(1) === '/') return '/admin.html';
    return raw;
  }

  var idEl = document.getElementById('lgId');
  var pwEl = document.getElementById('lgPw');
  var msg = document.getElementById('lgMsg');
  var btn = document.getElementById('lgBtn');
  var lockTimer = null;
  var pendingPw = '';   // 비밀번호 변경 단계에서 '현재 비밀번호'로 쓴다

  function setMsg(el, text, kind) {
    el.textContent = text || '';
    el.className = 'lg-msg' + (kind ? ' ' + kind : '');
  }
  function icons(){ if (window.lucide) window.lucide.createIcons(); }

  function post(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'same-origin',
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) { return { status: r.status, data: d }; });
    });
  }

  /* 제한(429) 안내 — 남은 시간을 1초마다 줄여 보여준다 */
  function startLock(seconds) {
    var left = Math.max(1, Number(seconds) || 60);
    btn.disabled = true;
    (function tick() {
      if (left <= 0) { btn.disabled = false; setMsg(msg, ''); lockTimer = null; return; }
      setMsg(msg, '로그인을 여러 번 실패해 잠시 제한되었습니다. ' + left + '초 후 다시 시도해 주세요.', 'err');
      left -= 1;
      lockTimer = setTimeout(tick, 1000);
    })();
  }

  function toChangeStep(user) {
    document.getElementById('stepLogin').classList.remove('on');
    document.getElementById('stepChange').classList.add('on');
    var who = document.getElementById('cgWho');
    who.textContent = (user && user.displayName ? user.displayName + '님, ' : '') + '처음 로그인하셨습니다.';
    icons();
    setTimeout(function () { document.getElementById('cgNew').focus(); }, 60);
  }

  document.getElementById('loginForm').addEventListener('submit', function (e) {
    e.preventDefault();
    if (lockTimer) return;
    btn.disabled = true;
    setMsg(msg, '확인 중…');
    var pw = pwEl.value;
    post('/api/admin/login', { username: idEl.value, password: pw }).then(function (res) {
      if (res.status === 200 && res.data.user) {
        pendingPw = pw;
        if (res.data.user.mustChangePassword) { toChangeStep(res.data.user); return; }
        location.replace(safeNext());
        return;
      }
      btn.disabled = false;
      pwEl.value = '';
      if (res.status === 429) { startLock(res.data.retryAfter); return; }
      setMsg(msg, res.data.error || '로그인할 수 없습니다.', 'err');
      pwEl.focus();
    }).catch(function () {
      btn.disabled = false;
      setMsg(msg, '서버에 연결할 수 없습니다. 인터넷 연결을 확인해 주세요.', 'err');
    });
  });

  var cgBtn = document.getElementById('cgBtn');
  var cgMsg = document.getElementById('cgMsg');
  document.getElementById('changeForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var a = document.getElementById('cgNew').value;
    var b = document.getElementById('cgNew2').value;
    if (a !== b) { setMsg(cgMsg, '두 번 입력한 비밀번호가 서로 다릅니다.', 'err'); return; }
    cgBtn.disabled = true;
    setMsg(cgMsg, '바꾸는 중…');
    post('/api/admin/password', { currentPassword: pendingPw, newPassword: a }).then(function (res) {
      if (res.status === 200 && res.data.ok) {
        setMsg(cgMsg, '비밀번호를 바꿨습니다. 이동합니다…', 'ok');
        location.replace(safeNext());
        return;
      }
      cgBtn.disabled = false;
      setMsg(cgMsg, res.data.error || '비밀번호를 바꾸지 못했습니다.', 'err');
    }).catch(function () {
      cgBtn.disabled = false;
      setMsg(cgMsg, '서버에 연결할 수 없습니다.', 'err');
    });
  });

  // 이미 로그인돼 있으면 로그인 화면을 보여줄 이유가 없다
  fetch('/api/admin/session', { credentials: 'same-origin' })
    .then(function (r) { return r.json(); })
    .then(function (d) { if (d && d.authenticated && !(d.user && d.user.mustChangePassword)) location.replace(safeNext()); })
    .catch(function () {});

  // 2단계(비밀번호 변경)의 아이콘은 감춰져 있어도 미리 그려 둔다 —
  // 그리지 않으면 단계가 바뀌는 순간 빈 자리가 잠깐 보인다.
  function drawIcons(){ if (window.lucide) window.lucide.createIcons(); }
  if (document.readyState === 'complete') drawIcons();
  else window.addEventListener('load', drawIcons);

  setTimeout(function () { idEl.focus(); }, 80);
})();
