'use strict';
document.getElementById('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = document.getElementById('error');
  err.textContent = '';
  const res = await fetch('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: e.target.username.value, password: e.target.password.value }),
  });
  if (res.ok) { window.location.href = '/'; return; }
  const body = await res.json().catch(() => ({}));
  err.textContent = body.error || 'Sign-in failed';
});

fetch('/api/public').then((r) => r.json()).then(({ demo }) => {
  if (!demo) return;
  const hint = document.getElementById('demo-hint');
  hint.hidden = false;
  hint.innerHTML = 'Demo mode: sign in as <b>sales / demo</b> (whole business) or <b>dom / demo</b> (Dom only).';
}).catch(() => {});
