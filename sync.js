// Синхронізація через Firebase: вхід Google + один документ users/{uid} у Firestore.
// Без налаштувань у firebase-config.js застосунок просто працює локально.
//
// Як не губляться зміни з двох пристроїв: кожен пристрій пам'ятає «базу» — останній стан,
// узгоджений з хмарою. Перед записом він у транзакції читає хмару і, якщо там щось змінилось,
// зливає три версії (база, своє, хмара) по кожному списку й квесту окремо.
import cfg from './firebase-config.js';

const SDK = 'https://www.gstatic.com/firebasejs/10.12.2/';
const App = window.QuestApp;
const info = { enabled: false, user: null, st: 'local' };
// кілька вікон апки на одному пристрої: у хмару пише лише «ведучий» (Web Locks), решта бере його зміни зі сховища
let leader = !(navigator.locks && navigator.locks.request);
const bc = 'BroadcastChannel' in window ? new BroadcastChannel('quests-sync') : null;
const set = o => { Object.assign(info, o); App.status({ ...info }); if (leader && bc) bc.postMessage({ st: info.st, at: info.at }); };
if (bc) bc.onmessage = e => { if (!leader && info.user && e.data && e.data.st) { info.st = e.data.st; info.at = e.data.at; App.status({ ...info }); } };

/* ---------- злиття трьох версій ---------- */
const J = JSON.stringify;
const canon = x => J(x, (k, v) => (k === 'mod' || k === 'uid') ? undefined : v);
const EMPTY = { xp: 0, days: [], log: [], lists: [] };
function mObj(b, l, r) {                       // поле за полем; якщо змінили обидва — перемагає цей пристрій
  if (!l) return r; if (!r) return l;
  const o = {};
  for (const k of new Set([...Object.keys(l), ...Object.keys(r)])) {
    const v = b ? (J(l[k]) === J(b[k]) ? r[k] : l[k]) : (l[k] !== undefined ? l[k] : r[k]);
    if (v !== undefined) o[k] = v;
  }
  return o;
}
function mArr(b = [], l = [], r = [], key, mEl) {
  const B = new Map(b.map(x => [key(x), x])), R = new Map(r.map(x => [key(x), x])), L = new Map(l.map(x => [key(x), x]));
  // порядок: якщо його змінили лише на цьому пристрої (перетягування) — беремо свій, інакше — з хмари
  const rel = (arr, ref) => { const S = new Set(ref.map(key)); return J(arr.map(key).filter(k => S.has(k))); }; // порядок лише спільних пунктів
  const lOrderChanged = rel(l, b) !== rel(b, l), rOrderSame = rel(r, b) === rel(b, r);
  const [pri, sec, PRI] = lOrderChanged && rOrderSame ? [l, r, L] : [r, l, R];
  const ids = pri.map(key);
  sec.forEach((x, i) => {                        // те, чого немає в основному порядку, — після свого сусіда
    const id = key(x); if (PRI.has(id)) return;
    let at = 0; for (let j = i - 1; j >= 0; j--) { const p = ids.indexOf(key(sec[j])); if (p >= 0) { at = p + 1; break; } }
    ids.splice(at, 0, id);
  });
  const out = [];
  for (const id of ids) {
    const bx = B.get(id), lx = L.get(id), rx = R.get(id); let v = null;
    if (lx && rx) v = mEl ? mEl(bx, lx, rx) : (bx && J(lx) === J(bx) ? rx : lx);
    else if (lx) v = bx && J(lx) === J(bx) ? null : lx;   // видалено в хмарі, а тут не чіпали — видаляємо
    else if (rx) v = bx && J(rx) === J(bx) ? null : rx;   // видалено тут, у хмарі не чіпали — видаляємо
    if (v) out.push(v);
  }
  return out;
}
const strip = x => ({ ...x, lists: 0, log: 0, days: 0, xp: 0, items: 0 });
const mList = (b, l, r) => { const o = mObj(b && { ...b, items: 0 }, { ...l, items: 0 }, { ...r, items: 0 }); o.items = mArr(b && b.items, l.items, r.items, x => x.id, mObj); return o; };
export function merge3(b, l, r) {
  b = b || EMPTY;
  const o = mObj(strip(b), strip(l), strip(r)); delete o.items;
  o.lists = mArr(b.lists, l.lists, r.lists, x => x.id, mList);
  o.log = mArr(b.log, l.log || [], r.log || [], x => x.id + '|' + x.d, null);
  o.days = [...new Set([...(l.days || []), ...(r.days || [])])];
  o.xp = Math.max(0, (l.xp || 0) + (r.xp || 0) - (b.xp || 0));
  o.mod = Math.max(l.mod || 0, r.mod || 0);
  return o;
}
window.__merge3 = merge3; // для тестів

/* ---------- запуск ---------- */
if (cfg && cfg.apiKey) start().catch(e => set({ enabled: false, st: 'local', err: String(e && e.code || e) }));
else App.status({ ...info });

async function start() {
  const [{ initializeApp }, A, F] = await Promise.all([
    import(SDK + 'firebase-app.js'), import(SDK + 'firebase-auth.js'), import(SDK + 'firebase-firestore.js')]);
  const app = initializeApp(cfg);
  const auth = A.getAuth(app);
  const db = F.getFirestore(app);
  let dev = localStorage.getItem('quests-dev');
  if (!dev) { dev = Math.random().toString(36).slice(2) + Date.now().toString(36); localStorage.setItem('quests-dev', dev); }

  let uid = null, ref = null, unsub = null, ready = false, timer = null, busySync = false, again = false, pending = null;
  let attUnsub = null, synced1 = false;
  const baseKey = () => 'quests-base:' + uid;
  const getBase = () => { try { return localStorage.getItem(baseKey()); } catch (e) { return null; } };
  const setBase = s => { try { localStorage.setItem(baseKey(), s); } catch (e) {} };
  const dirty = () => canon(App.get()) !== getBase();
  set({ enabled: true });
  A.getRedirectResult(auth).catch(e => set({ st: 'error', err: e.code }));

  // застосувати стан локально; якщо людина саме друкує — дочекатися й злити з її свіжими змінами
  function applyLocal(from, target) {
    if (App.busy()) { pending = { from, target }; return; }
    const cur = App.get();
    const x = canon(cur) === canon(from) ? target : merge3(from, cur, target);
    x.uid = uid; App.apply(x);
    // база рухається лише разом із локальним станом: якщо апку закриють, поки зміни з хмари чекали,
    // стара база + старий стан не сприймуть нові квести з хмари як «видалені тут»
    setBase(canon(target));
    if (canon(x) !== canon(target)) schedule(300);
  }
  setInterval(() => { if (pending && !App.busy()) { const p = pending; pending = null; applyLocal(p.from, p.target); } }, 700);

  async function sync() {
    if (!ready || !ref) return;
    if (pending) { schedule(800); return; }             // спершу застосувати отримане, потім писати
    if (busySync) { again = true; return; }
    if (!navigator.onLine) { set({ st: dirty() ? 'offline' : 'synced' }); return; }
    if (!dirty() && !again) { set({ st: 'synced', at: Date.now() }); }
    busySync = true; again = false;
    if (App.fresh) App.fresh();                         // раптом сусіднє вікно вже записало новіше
    const L = JSON.parse(J(App.get()));
    try {
      const M = await F.runTransaction(db, async tx => {
        const snap = await tx.get(ref);
        const rs = snap.exists() ? snap.data().state : null;
        let m = L;
        if (rs && canon(JSON.parse(rs)) !== getBase()) { const base = getBase(); m = merge3(base ? JSON.parse(base) : null, L, JSON.parse(rs)); }
        if (!rs || canon(JSON.parse(rs)) !== canon(m)) tx.set(ref, { state: J({ ...m, uid }), mod: Date.now(), dev, at: F.serverTimestamp() });
        return m;
      });
      if (canon(M) !== canon(L)) applyLocal(L, M);   // базу виставить applyLocal, коли стан справді застосовано
      else setBase(canon(M));
      if (!synced1) { synced1 = true; attFlush(); }
      set({ st: dirty() ? 'saving' : 'synced', at: Date.now() });
    } catch (e) {
      set({ st: navigator.onLine ? 'error' : 'offline', err: e.code || String(e) });
    }
    busySync = false;
    if (again || dirty()) schedule(again ? 50 : 3000);
  }
  function schedule(ms) { clearTimeout(timer); timer = setTimeout(sync, ms); }

  /* ---------- картинки до квестів ----------
     users/{uid}/attm/{id} — короткий опис (квест, QR, час), його слухаємо наживо;
     users/{uid}/attd/{id} — сама картинка (до ~850 КБ), її качаємо лише коли треба відкрити */
  const AT = () => App.att;
  const md = id => F.doc(db, 'users', uid, 'attm', id), dd = id => F.doc(db, 'users', uid, 'attd', id);
  async function attFlush() {
    if (!uid || !navigator.onLine || !AT()) return;
    const p = await AT().pending();
    for (const id of p.del) await AT().remoteDel(id);
    for (const r of p.put) await AT().upload(r);
  }
  function attListen() {
    if (attUnsub) attUnsub();
    let first = true;
    attUnsub = F.onSnapshot(F.collection(db, 'users', uid, 'attm'), snap => {
      if (!AT()) return;
      if (first) { first = false; AT().remote(snap.docs.map(d => ({ id: d.id, ...d.data() })), true); return; }
      const ch = snap.docChanges().filter(c => !(c.doc.metadata && c.doc.metadata.hasPendingWrites));
      if (ch.length) AT().remote(ch.map(c => ({ id: c.doc.id, ...c.doc.data(), gone: c.type === 'removed' })), false);
    }, () => {});
  }

  window.QuestSync = {
    v: 'v57',
    async login() {
      const p = new A.GoogleAuthProvider(); p.setCustomParameters({ prompt: 'select_account' });
      try { await A.signInWithPopup(auth, p); }
      catch (e) {
        if (['auth/popup-blocked', 'auth/operation-not-supported-in-this-environment', 'auth/cancelled-popup-request'].includes(e.code)) await A.signInWithRedirect(auth, p);
        else if (e.code !== 'auth/popup-closed-by-user') set({ st: 'error', err: e.code });
      }
    },
    logout() { A.signOut(auth); },
    push() { if (!ready) return; set({ st: navigator.onLine ? 'saving' : 'offline' }); schedule(700); },
    attReady: () => !uid || synced1,
    async attPut(r) {
      if (!uid || !navigator.onLine) return false;
      const b = F.Bytes.fromUint8Array(new Uint8Array(await r.blob.arrayBuffer()));
      await F.setDoc(dd(r.id), { b, mime: r.blob.type || 'image/jpeg' });                         // спершу саму картинку,
      await F.setDoc(md(r.id), { item: String(r.item), qr: !!r.qr, at: r.at, size: r.blob.size }); // потім опис — інші пристрої побачать уже готову
      return true;
    },
    async attDel(id) {
      if (!uid || !navigator.onLine) return false;
      await F.deleteDoc(md(id)); await F.deleteDoc(dd(id)); return true;
    },
    async attGet(id) {
      if (!uid) return null;
      const [d, m] = await Promise.all([F.getDoc(dd(id)), F.getDoc(md(id))]);
      if (!d.exists()) return null;
      const x = d.data(), y = m.exists() ? m.data() : {};
      return { blob: new Blob([x.b.toUint8Array()], { type: x.mime || 'image/jpeg' }), item: y.item, qr: y.qr, at: y.at };
    }
  };

  const fresh = S => !S.log.length && !S.xp && S.lists.every(l => l.sample);

  function beginState() {
    if (!leader || !uid || unsub) return;
    set({ st: 'saving' });
    ref = F.doc(db, 'users', uid);
    let first = true;
    unsub = F.onSnapshot(ref, async snap => {
      if (!first) {                                           // зміни з іншого пристрою
        if (snap.metadata && snap.metadata.hasPendingWrites) return;
        const rs = snap.exists() ? snap.data().state : null;
        if (rs && canon(JSON.parse(rs)) !== getBase()) schedule(0);
        return;
      }
      first = false;
      const S = App.get();
      const rs = snap.exists() ? snap.data().state : null;
      if (rs && !getBase()) {                                 // перший вхід цим акаунтом на цьому пристрої
        const R = JSON.parse(rs);
        const pick = fresh(S) ? 'cloud' : await App.choose(S, R);
        if (pick === 'cloud') { R.uid = uid; App.apply(R); setBase(canon(R)); }
        else if (pick === 'local') setBase(canon(R));          // база = хмара, тож злиття залишить версію пристрою
        // 'merge': бази немає — об'єднуємо все
      }
      ready = true; sync();
    }, e => set({ st: 'error', err: e.code }));
  }
  if (!leader) navigator.locks.request('quests-sync-leader', () => new Promise(() => { leader = true; beginState(); }));

  A.onAuthStateChanged(auth, u => {
    if (unsub) unsub(); unsub = null; if (attUnsub) attUnsub(); attUnsub = null; ready = false; synced1 = false; ref = null; uid = u ? u.uid : null;
    if (!u) { set({ user: null, st: 'local' }); return; }
    set({ user: { name: u.displayName || '', email: u.email || '' }, st: leader ? 'saving' : 'synced' });
    beginState(); attListen(); if (!leader) attFlush();
  });

  addEventListener('online', () => { if (ready) { schedule(0); attFlush(); } });
  addEventListener('offline', () => { if (info.user) set({ st: 'offline' }); });
  setInterval(() => { if (ready && navigator.onLine && dirty()) sync(); }, 20000);
}
