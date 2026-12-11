const f = document.getElementById('f');
const t = document.getElementById('t');
f.addEventListener('submit', (e) => {
  e.preventDefault();
  if (e.isComposing) return;
  window.chat.submit(t.value);
  t.value = '';
});
t.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.chat.cancel();
});
window.chat.onMode((mode, city) => {
  t.value = '';
  t.placeholder = mode === 'city' ? `天気の場所（いま: ${city}）例: 大阪` : '話しかける（Enter で送る / esc でやめる）';
  t.focus();
});
t.focus();
