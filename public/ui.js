// Власні вікна підтвердження й повідомлень замість стандартних вікон браузера.
// UI.confirm(text, { ok, cancel, danger, title }) -> Promise<boolean>
// UI.alert(text, { title }) -> Promise<void>
// UI.toast(text) — коротке повідомлення внизу екрана
(() => {
  const css = `
  .ui-back { position:fixed; inset:0; z-index:1000; background:rgba(10,4,30,.62); display:flex; align-items:center; justify-content:center; padding:16px; animation:uiFade .15s ease; }
  .ui-box { width:min(440px,100%); background:#fff; color:#2d1b69; border-radius:18px; padding:22px 22px 18px; box-shadow:0 20px 60px rgba(0,0,0,.45);
    font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; animation:uiPop .2s cubic-bezier(.2,.9,.3,1.2); }
  .ui-box h3 { margin:0 0 8px; font-size:20px; }
  .ui-box p { margin:0; font-size:17px; line-height:1.4; white-space:pre-line; color:#3d2a7a; max-height:50vh; overflow:auto; }
  .ui-row { display:flex; gap:10px; justify-content:flex-end; margin-top:20px; flex-wrap:wrap; }
  .ui-row button { font:inherit; font-size:16px; font-weight:700; border:0; border-radius:10px; padding:11px 18px; cursor:pointer; flex:1 1 auto; min-width:120px; }
  .ui-cancel { background:#ece8f7; color:#2d1b69; }
  .ui-ok { background:#2d1b69; color:#fff; }
  .ui-ok.danger { background:#c62828; }
  .ui-toast { position:fixed; left:50%; bottom:24px; transform:translateX(-50%); z-index:1001; background:#fff; color:#2d1b69; font:700 16px system-ui,sans-serif;
    padding:12px 20px; border-radius:99px; box-shadow:0 8px 30px rgba(0,0,0,.35); animation:uiPop .2s; max-width:calc(100vw - 32px); text-align:center; }
  @keyframes uiFade { from { opacity:0; } }
  @keyframes uiPop { from { opacity:0; transform:scale(.92); } }
  .ui-toast { animation:uiFade .2s; }`;
  const st = document.createElement('style'); st.textContent = css; document.head.append(st);

  function open(text, o, withCancel) {
    return new Promise((resolve) => {
      const back = document.createElement('div');
      back.className = 'ui-back';
      back.innerHTML = `<div class="ui-box" role="dialog" aria-modal="true">${o.title ? '<h3></h3>' : ''}<p></p>
        <div class="ui-row">${withCancel ? '<button class="ui-cancel"></button>' : ''}<button class="ui-ok${o.danger ? ' danger' : ''}"></button></div></div>`;
      if (o.title) back.querySelector('h3').textContent = o.title;
      back.querySelector('p').textContent = text;
      const ok = back.querySelector('.ui-ok'), cancel = back.querySelector('.ui-cancel');
      ok.textContent = o.ok || 'OK';
      if (cancel) cancel.textContent = o.cancel || 'Скасувати';
      const done = (v) => { removeEventListener('keydown', key, true); back.remove(); resolve(v); };
      const key = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); }
        else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); done(true); }
        else e.stopPropagation();
      };
      ok.onclick = () => done(true);
      if (cancel) cancel.onclick = () => done(false);
      back.onclick = (e) => { if (e.target === back) done(false); };
      back.addEventListener('click', (e) => e.stopPropagation());
      addEventListener('keydown', key, true);
      document.body.append(back);
      ok.focus();
    });
  }
  let toastEl = null, toastT = 0;
  window.UI = {
    confirm: (text, o = {}) => open(text, o, true),
    alert: (text, o = {}) => open(text, o, false).then(() => {}),
    toast(text) {
      if (toastEl) toastEl.remove();
      toastEl = document.createElement('div'); toastEl.className = 'ui-toast'; toastEl.textContent = text;
      document.body.append(toastEl); clearTimeout(toastT);
      toastT = setTimeout(() => { if (toastEl) { toastEl.remove(); toastEl = null; } }, 2600);
    },
  };
})();
