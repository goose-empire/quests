// Синхронізація через Firebase: вхід Google + один документ users/{uid} у Firestore.
// Без налаштувань у firebase-config.js застосунок просто працює локально.
//
// Як не губляться зміни з двох пристроїв: кожен пристрій пам'ятає «базу» — останній стан,
// узгоджений з хмарою. Перед записом він у транзакції читає хмару і, якщо там щось змінилось,
// зливає три версії (база, своє, хмара) по кожному списку й квесту окремо.
import cfg from './firebase-config.js';

const SDK = 'https://www.gstatic.com/firebasejs/10.12.2/';
const App = window.QuestApp;
const info = { enabled: false, user: null, st: 'local', pending: true }; // pending: ще не знаємо, хто увійшов
// кілька вікон апки на одному пристрої: у хмару пише лише «ведучий» (Web Locks), решта бере його зміни зі сховища.
// Ведучим стає вікно, яким користуються: фонове може спати або чекати на лендінгу й нічого не відправляти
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
export const mergeList = mList;
export function merge3(b, l, r) {
  b = b || EMPTY;
  const o = mObj(strip(b), strip(l), strip(r)); delete o.items;
  o.lists = mArr(b.lists, l.lists, r.lists, x => x.id, mList);
  o.log = mArr(b.log, l.log || [], r.log || [], x => x.id + '|' + x.d, null);
  // дні серії: тристороннє злиття, щоб день, знятий разом з останньою галочкою, не повертався з хмари
  { const bd = new Set(b.days || []), ld = new Set(l.days || []), rd = new Set(r.days || []);
    o.days = [...new Set([...ld, ...rd])].filter(d => !bd.has(d) || (ld.has(d) && rd.has(d))); }
  o.xp = Math.max(0, (l.xp || 0) + (r.xp || 0) - (b.xp || 0));
  o.mod = Math.max(l.mod || 0, r.mod || 0);
  return o;
}
window.__merge3 = merge3; window.__mergeList = mList; // для тестів

/* ---------- запуск ---------- */
if (cfg && cfg.apiKey) start().catch(e => set({ enabled: false, pending: false, st: 'local', err: String(e && e.code || e) }));
else { info.pending = false; App.status({ ...info }); }

async function start() {
  const [{ initializeApp }, A, F] = await Promise.all([
    import(SDK + 'firebase-app.js'), import(SDK + 'firebase-auth.js'), import(SDK + 'firebase-firestore.js')]);
  const app = initializeApp(cfg);
  const auth = A.getAuth(app);
  const db = F.getFirestore(app);
  let dev = localStorage.getItem('quests-dev');
  if (!dev) { dev = Math.random().toString(36).slice(2) + Date.now().toString(36); localStorage.setItem('quests-dev', dev); }

  let leadTurn = 0;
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
    if (App.fresh) App.fresh();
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
    if (App.stale && App.stale()) { busySync = false; schedule(800); return; } // новіше є, але тут саме друкують — застаріле не пишемо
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

  /* ---------- co-op списки ----------
     coop/{lid}: owner, members {uid:{n,c,at,via}}, mids [uid], blocked {uid:{n,at}}, code, list (JSON), mod, by
     inv/{code}: {lid, owner, on, t, cat, n, open, pv} — те, що бачить запрошений до вступу
     coop/{lid}/pres/{uid}: {at, here} — хто зараз у списку
     Кожен список зливається так само, як особистий стан: база (останнє узгоджене) + своє + хмара. */
  const SH = ['id', 'title', 'cat', 'inf', 'clr', 'items'];          // спільне; решта (закріплення, архів…) — особисте
  const pick = l => { const o = {}; SH.forEach(k => { if (l[k] !== undefined) o[k] = l[k]; }); return JSON.parse(J(o)); };
  const CB = lid => 'quests-cb:' + uid + ':' + lid;
  const cbGet = lid => { try { return localStorage.getItem(CB(lid)); } catch (e) { return null; } };
  const cbSet = (lid, v) => { try { v == null ? localStorage.removeItem(CB(lid)) : localStorage.setItem(CB(lid), v); } catch (e) {} };
  const cRef = lid => F.doc(db, 'coop', lid), iRef = c => F.doc(db, 'inv', c);
  const rid = n => { const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', u = new Uint8Array(n); crypto.getRandomValues(u); return Array.from(u, x => a[x % 32]).join(''); };
  let hereLid = null, hereT = null;
  let coopUnsub = null, coopTimer = null, coopBusy = false, coopAgain = false, coop1 = false, coopIds = null;
  const coopStat = {}, coopWait = {}, presUnsub = {}, leaving = new Set(), metaCache = {};
  function coopStop() {
    if (coopUnsub) coopUnsub(); coopUnsub = null; coop1 = false; coopIds = null;
    for (const k in presUnsub) { presUnsub[k](); delete presUnsub[k]; }
  }
  function coopStart() {
    if (!uid || coopUnsub || !App.coop) return;          // co-op слухають усі вкладки: вступ і живі зміни працюють у будь-якій; відправляє лише головна
    const q = F.query(F.collection(db, 'coop'), F.where('mids', 'array-contains', uid));
    // з метаданими: так дізнаємось, коли перший знімок прийшов уже з сервера, а не з кешу
    coopUnsub = F.onSnapshot(q, { includeMetadataChanges: true }, snap => {
      // разом зі змінами метаданих: якщо чуже прийшло, поки наш запис ще летів (так буває при вступі), воно позначене «моїм»,
      // а друга подія, вже підтверджена сервером, відрізняється лише метаданими — без неї список не з'являвся
      for (const c of snap.docChanges({ includeMetadataChanges: true })) {
        const lid = c.doc.id;
        if (c.type === 'removed') { delete coopWait[lid]; if (leader) coopGone(lid); continue; }
        coopRemote(lid, c.doc.data(), c.doc.metadata && c.doc.metadata.hasPendingWrites);
      }
      if (!(snap.metadata && snap.metadata.fromCache)) { coopIds = new Set(snap.docs.map(d => d.id)); coopCheck(); }
    }, e => { console.warn('co-op listen', e); set({ st: 'error', err: e.code }); });
  }
  // co-op списки, яких у хмарі вже немає (завершили, прибрали, поки апка була закрита чи це вікно не було ведучим).
  // Звіряємо щоразу, а не лише на старті: інше вікно могло повернути завершений список зі свого старого стану
  function coopCheck() {
    if (!leader || !coopIds) return;
    App.coop.ids().forEach(lid => { if (!coopIds.has(lid) && !App.coop.fresh(lid)) coopGone(lid); });
    if (!coop1) { coop1 = true; coopSchedule(0); }
  }
  function coopRemote(lid, d, mine) {
    const meta = { owner: d.owner, members: d.members || {}, blocked: d.blocked || {}, code: d.code || '', me: uid };
    metaCache[lid] = meta; App.coop.meta(lid, meta);
    presListen(lid);
    if (d.owner === uid && leader) invSync(lid, d);
    if (mine || !d.list) return;
    if (App.fresh) App.fresh();
    if (App.stale && App.stale()) { coopWait[lid] = d; return; }       // сусіднє вікно записало новіше, а тут саме друкують — після цього
    const R = JSON.parse(d.list), B = cbGet(lid);
    if (B && canon(R) === B) return;                                   // нічого нового (це наш же запис)
    delete coopWait[lid];
    const L = App.coop.get(lid);
    const x = !L ? R : B ? (canon(L) === B ? R : mList(JSON.parse(B), L, R)) : mList(null, L, R);
    App.coop.apply(lid, x, { by: d.by, prev: L });
    cbSet(lid, canon(R));
    if (canon(x) !== canon(R)) coopSchedule(300);
  }
  setInterval(() => { if (App.busy && !App.busy()) for (const lid in coopWait) { const d = coopWait[lid]; delete coopWait[lid]; coopRemote(lid, d, false); } }, 700);
  function unhere(lid) { if (hereLid === lid) { hereLid = null; clearInterval(hereT); } }
  const goneNow = new Set();
  function coopGone(lid) {
    unhere(lid); delete coopWait[lid];
    if (leaving.has(lid)) { leaving.delete(lid); return; }
    if (goneNow.has(lid)) return; goneNow.add(lid);
    if (presUnsub[lid]) { presUnsub[lid](); delete presUnsub[lid]; }
    const me = uid, bye = kind => {
      if (App.fresh) App.fresh();
      if (App.stale && App.stale()) return;              // це вікно має застарілий стан і зараз зайняте: записало б його поверх свіжого. coopCheck повторить
      App.coop.gone(lid, kind); cbSet(lid, null);
    };
    // документа немає — co-op завершили; є, але читати не можна — тебе прибрали
    F.getDoc(cRef(lid)).then(s => {
      if (uid !== me) return;
      if (!s.exists()) bye('end');
      else if ((s.data().mids || []).includes(uid)) coopRemote(lid, s.data(), false);   // насправді ти ще в грі
      else bye('rm');
    }).catch(e => { if (uid === me && e && e.code === 'permission-denied') bye('rm'); })  // без мережі — перевіримо наступного разу
      .finally(() => setTimeout(() => goneNow.delete(lid), 8000));
  }
  function coopSchedule(ms) { clearTimeout(coopTimer); coopTimer = setTimeout(coopPush, ms); }
  async function coopPush() {
    if (!uid || !leader || !App.coop) return;            // не чекаємо першого знімка з сервера — транзакція й так читає з сервера
    if (coopBusy) { coopAgain = true; return; }
    if (!navigator.onLine) return;
    if (App.fresh) App.fresh();
    if (App.stale && App.stale()) { coopSchedule(800); return; }
    coopBusy = true; coopAgain = false;
    for (const lid of App.coop.ids()) {
      const L = App.coop.get(lid), B = cbGet(lid);
      if (!L || canon(L) === B || coopWait[lid]) continue;
      try {
        const M = await F.runTransaction(db, async tx => {
          const s = await tx.get(cRef(lid));
          if (!s.exists()) return null;
          const R = JSON.parse(s.data().list || 'null');
          const m = !R ? L : B && canon(R) === B ? L : mList(B ? JSON.parse(B) : null, L, R);
          if (!R || canon(R) !== canon(m)) tx.update(cRef(lid), { list: J(m), mod: Date.now(), by: uid });
          return m;
        });
        if (M) { if (canon(M) !== canon(L)) App.coop.apply(lid, M, { by: null, prev: L }); cbSet(lid, canon(M)); }
        coopStat[lid] = { at: Date.now() };
      } catch (e) { coopStat[lid] = { at: Date.now(), err: (e && (e.code || e.message)) || 'error' }; console.warn('co-op push', lid, e); if (e && e.code !== 'permission-denied') coopAgain = true; }
    }
    coopBusy = false;
    if (coopAgain) coopSchedule(2000);
  }
  setInterval(() => { if (uid && navigator.onLine) { coopCheck(); coopPush(); } }, 20000);
  /* запрошення: власник тримає inv/{code} свіжим, щоб запрошений бачив назву й перші квести */
  const invLast = {};
  function invSync(lid, d) {
    if (!d.code || !d.list) return;
    let L; try { L = JSON.parse(d.list); } catch (e) { return; }
    const open = L.items.filter(i => !i.done);
    const v = { lid, owner: uid, on: (d.members[uid] || {}).n || '', t: L.title || '', cat: L.cat || '', n: (d.mids || []).length, open: open.length, pv: open.slice(0, 3).map(i => String(i.t || '').slice(0, 60)) };
    const k = d.code + J(v); if (invLast[lid] === k) return; invLast[lid] = k;
    F.setDoc(iRef(d.code), v).catch(() => {});
  }
  /* присутність */
  function presListen(lid) {
    if (presUnsub[lid]) return;
    presUnsub[lid] = F.onSnapshot(F.collection(db, 'coop', lid, 'pres'), s => {
      const m = {}; s.docs.forEach(x => { const v = x.data(); if (v && v.here) m[x.id] = v.at || 0; });
      App.coop.pres(lid, m);
    }, () => {});
  }
  function here(lid) {
    if (!uid) return;
    const was = hereLid; hereLid = lid || null; clearInterval(hereT);
    if (was && was !== hereLid) F.setDoc(F.doc(db, 'coop', was, 'pres', uid), { at: Date.now(), here: false }).catch(() => {});
    if (!hereLid) return;
    const beat = () => { if (hereLid && !document.hidden && navigator.onLine) F.setDoc(F.doc(db, 'coop', hereLid, 'pres', uid), { at: Date.now(), here: true }).catch(() => {}); };
    beat(); hereT = setInterval(beat, 45000);
  }
  document.addEventListener('visibilitychange', () => { if (!uid || !hereLid) return; const l = hereLid;
    if (document.hidden) F.setDoc(F.doc(db, 'coop', l, 'pres', uid), { at: Date.now(), here: false }).catch(() => {}); else here(l); });
  const myName = () => App.coop.name() || ((auth.currentUser && auth.currentUser.displayName) || '').trim().split(/\s+/)[0] || 'Player';
  const freeColor = m => { const used = new Set(Object.values(m).map(x => x.c)); for (let i = 0; i < 10; i++) if (!used.has(i)) return i; return 0; };
  const coopApi = {
    uid: () => uid,
    stat: lid => coopStat[lid] || null,
    // перетворити особистий список на co-op (коли власник уперше ділиться)
    async create(list, code) {
      if (!uid) throw { code: 'auth' };
      const lid = rid(20), L = pick(list), at = Date.now();
      const d = { owner: uid, members: { [uid]: { n: myName(), c: 0, at } }, mids: [uid], blocked: {}, code, list: J(L), mod: at, by: uid };
      await F.setDoc(cRef(lid), d);
      cbSet(lid, canon(L));
      await F.setDoc(iRef(code), { lid, owner: uid, on: d.members[uid].n, t: L.title || '', cat: L.cat || '', n: 1, open: L.items.filter(i => !i.done).length, pv: L.items.filter(i => !i.done).slice(0, 3).map(i => String(i.t || '').slice(0, 60)) });
      return lid;
    },
    async preview(code) {
      const s = await F.getDoc(iRef(code));
      return s.exists() ? s.data() : null;
    },
    async join(code) {
      const v = await coopApi.preview(code);
      if (!v) throw { code: 'old' };
      if (v.n >= 10) throw { code: 'full' };
      const at = Date.now();
      try {
        await F.updateDoc(cRef(v.lid), { ['members.' + uid]: { n: myName(), c: -1, at, via: code }, mids: F.arrayUnion(uid) });
      } catch (e) { throw { code: e && e.code === 'permission-denied' ? 'denied' : (e && e.code) || 'err' }; }
      // тепер документ видно — беремо вільний колір
      try { const s = await F.getDoc(cRef(v.lid)); const m = { ...s.data().members }; delete m[uid]; await F.updateDoc(cRef(v.lid), { ['members.' + uid + '.c']: freeColor(m) }); } catch (e) {}
      return v.lid;
    },
    async leave(lid) {
      leaving.add(lid); unhere(lid);
      await F.setDoc(F.doc(db, 'coop', lid, 'pres', uid), { at: Date.now(), here: false }).catch(() => {});
      await F.updateDoc(cRef(lid), { ['members.' + uid]: F.deleteField(), mids: F.arrayRemove(uid) });
      cbSet(lid, null); if (presUnsub[lid]) { presUnsub[lid](); delete presUnsub[lid]; }
    },
    async remove(lid, who) {
      const m = (metaCache[lid] || {}).members || {};
      await F.updateDoc(cRef(lid), { ['members.' + who]: F.deleteField(), mids: F.arrayRemove(who), ['blocked.' + who]: { n: (m[who] || {}).n || '', at: Date.now() } });
    },
    async allow(lid, who) { await F.updateDoc(cRef(lid), { ['blocked.' + who]: F.deleteField() }); },
    async relink(lid) {
      const old = (metaCache[lid] || {}).code, code = rid(6);
      await F.updateDoc(cRef(lid), { code });
      const s = await F.getDoc(cRef(lid)); invLast[lid] = ''; invSync(lid, s.data());
      if (old) await F.deleteDoc(iRef(old)).catch(() => {});
      return code;
    },
    // завершити co-op: список лишається у власника як особистий
    async end(lid) {
      leaving.add(lid); unhere(lid);
      const code = (metaCache[lid] || {}).code;
      if (code) await F.deleteDoc(iRef(code)).catch(() => {});
      await F.deleteDoc(F.doc(db, 'coop', lid, 'pres', uid)).catch(() => {});
      await F.deleteDoc(cRef(lid));
      cbSet(lid, null); if (presUnsub[lid]) { presUnsub[lid](); delete presUnsub[lid]; }
    },
    async rename(n) {
      for (const lid of App.coop.ids()) {
        const m = metaCache[lid]; if (!m || !m.members[uid] || m.members[uid].n === n) continue;
        await F.updateDoc(cRef(lid), { ['members.' + uid + '.n']: n }).catch(() => {});
      }
    },
    here,
    push: () => coopSchedule(300)
  };

  window.QuestSync = {
    v: 'v84',
    coop: coopApi,
    async login() {
      const p = new A.GoogleAuthProvider(); p.setCustomParameters({ prompt: 'select_account' });
      try { await A.signInWithPopup(auth, p); }
      catch (e) {
        if (['auth/popup-blocked', 'auth/operation-not-supported-in-this-environment', 'auth/cancelled-popup-request'].includes(e.code)) await A.signInWithRedirect(auth, p);
        else if (e.code !== 'auth/popup-closed-by-user') set({ st: 'error', err: e.code });
      }
    },
    logout() { A.signOut(auth); },
    push() { coopSchedule(600); if (!ready) return; set({ st: navigator.onLine ? 'saving' : 'offline' }); schedule(700); },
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
    const turn = leadTurn;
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
        if (turn !== leadTurn) return;                        // поки вибирали, ведучим стало інше вікно
        if (pick === 'cloud') { R.uid = uid; App.apply(R); setBase(canon(R)); }
        else if (pick === 'local') setBase(canon(R));          // база = хмара, тож злиття залишить версію пристрою
        // 'merge': бази немає — об'єднуємо все
      }
      ready = true; sync();
    }, e => set({ st: 'error', err: e.code }));
  }
  /* ведуче вікно. Кожне стоїть у черзі (коли ведуче закриють — естафету бере наступне),
     а вікно, яке відкрили чи торкнулись, забирає роль одразу (steal) */
  let queued = false, stealing = false;
  function lead() { leader = true; leadTurn++; beginState(); coopStart(); coopCheck(); coopSchedule(0); }
  function unlead() {
    leader = false; leadTurn++;
    if (unsub) unsub(); unsub = null; ready = false; pending = null; coop1 = false;
    clearTimeout(timer); clearTimeout(coopTimer);
  }
  function takeLead(steal) {
    if (steal ? stealing : queued) return;
    if (steal) stealing = true; else queued = true;
    let had = false;
    navigator.locks.request('quests-sync-leader', steal ? { steal: true } : {}, () => { had = true; if (steal) stealing = false; if (!leader) lead(); return new Promise(() => {}); })
      .catch(() => { if (steal) stealing = false; else queued = false; if (had) unlead(); if (had || steal) takeLead(false); });
  }
  if (!leader) {
    const mine = () => { if (!leader && !document.hidden) takeLead(true); };
    takeLead(document.hidden === false);
    takeLead(false);
    document.addEventListener('visibilitychange', mine);
    for (const e of ['focus', 'pointerdown', 'keydown']) addEventListener(e, mine, true);
  }

  A.onAuthStateChanged(auth, u => {
    if (unsub) unsub(); unsub = null; if (attUnsub) attUnsub(); attUnsub = null; coopStop(); ready = false; synced1 = false; ref = null; uid = u ? u.uid : null;
    if (!u) { set({ user: null, st: 'local', pending: false }); return; }
    set({ user: { name: u.displayName || '', email: u.email || '', id: u.uid }, st: leader ? 'saving' : 'synced', pending: false });
    beginState(); attListen(); if (!leader) attFlush();
    coopStart();
  });

  addEventListener('online', () => { if (ready) { schedule(0); attFlush(); } coopSchedule(0); });
  addEventListener('offline', () => { if (info.user) set({ st: 'offline' }); });
  setInterval(() => { if (ready && navigator.onLine && dirty()) sync(); }, 20000);
}
