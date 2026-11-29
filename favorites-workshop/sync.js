/* Тестовый бэк прототипа: Supabase (Katya, 29.11).
   Вход — просто номер телефона без кода (на проде будут коды). Каждое устройство входит в Supabase
   анонимно, номер связывает устройства: тот же номер на другом телефоне открывает те же подборки.
   Сердце по-прежнему сохраняет за 1 тап без входа (принцип 1). Номер спрашиваем, когда зовём в
   подборку («Позвать») или в «Кабинете». Приглашённый по ссылке ?invite=<id> сразу видит подборку,
   а имя и номер — при первом действии (принцип 3).
   Синхронизация: раз в секунду локальные подборки сравниваются со снимком того, что уже в базе,
   и в базу уходят только отличия. Изменения других — через Realtime, подборка перечитывается целиком.
   Нет связи с базой — прототип работает как раньше, в памяти («Без синхронизации» в панели). */
(function () {
  const FW = window.FW;
  const T = window.FWT;
  if (!FW || !T) return;
  const { store, stack, $, esc } = FW;

  const SB_URL = "https://jpglxmblikhwncvchddh.supabase.co";
  const SB_KEY = "sb_publishable_jKqcQAQZTZ25YDCxxTW23w_FBcfjGbv"; // публичный ключ, его можно держать в коде

  const LS = {
    get: (k) => {
      try {
        return localStorage.getItem(k);
      } catch (e) {
        return null;
      }
    },
    set: (k, v) => {
      try {
        if (v == null) localStorage.removeItem(k);
        else localStorage.setItem(k, v);
      } catch (e) {}
    },
  };
  const isUuid = (s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s || "");
  const isPhone = (s) => /^\+\d{11,15}$/.test(s || "");
  function normPhone(v) {
    let d = String(v || "").replace(/\D/g, "");
    if (d.length === 10) d = "7" + d;
    if (d.length === 11 && d[0] === "8") d = "7" + d.slice(1);
    return d.length >= 11 && d.length <= 15 ? "+" + d : null;
  }
  const fmtPhone = (ph) => (ph || "").replace(/^\+7(\d{3})(\d{3})(\d{2})(\d{2})$/, "+7 $1 $2-$3-$4");
  const cap = (n) => (n ? n[0].toUpperCase() + n.slice(1) : n);
  const withTimeout = (pr, ms) => Promise.race([pr, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);

  let sb = null;
  let uid = null;
  let status = "connecting"; // connecting | online | offline
  const S = (window.FWS = {
    online: false,
    phone: null,
    name: null,
    normPhone,
    account: () => (S.phone ? { phone: S.phone, name: S.name } : null),
    publish,
    join,
  });

  // ---------- Снимок подборки в строках таблиц ----------
  const TABLES = ["podborki", "members", "items", "reactions", "notes", "places"];
  const KEYS = {
    podborki: ["id"],
    members: ["podborka_id", "phone"],
    items: ["podborka_id", "listing_id"],
    reactions: ["podborka_id", "listing_id", "phone"],
    notes: ["id"],
    places: ["id"],
  };
  const emptyRows = () => Object.fromEntries(TABLES.map((t) => [t, new Map()]));
  const snap = new Map(); // id подборки → { rows, creator } — то, что сейчас лежит в базе

  // Поля подборки, для которых нет колонок, — в колонке bg одной JSON-строкой
  function metaOf(p) {
    return JSON.stringify({
      bg: p.bg && !/^data:/.test(p.bg) ? p.bg : null, // своё фото с телефона в базу не кладём
      cover: p.cover || null,
      sort: p.sort || "added",
      auto: p.auto || null,
      dates: p.dates || 0,
    });
  }
  function parseMeta(s) {
    try {
      const m = JSON.parse(s || "{}");
      return m && typeof m === "object" ? m : {};
    } catch (e) {
      return { bg: s };
    }
  }
  // Места и заметки к ним: id мест — uuid (у мест из сценария были «pl-…»)
  function fixIds(p) {
    (p.places || []).forEach((pl) => {
      if (isUuid(pl.id)) return;
      const id = T.newId();
      if (p.notes[pl.id]) {
        p.notes[id] = p.notes[pl.id];
        delete p.notes[pl.id];
      }
      pl.id = id;
    });
    p._at = p._at || {};
    const now = Date.now();
    p.items.forEach((id, i) => p._at[id] || (p._at[id] = now - i)); // порядок: новые первыми
  }
  function rowsOf(p) {
    fixIds(p);
    const R = emptyRows();
    const put = (t, k, row) => R[t].set(k, JSON.stringify(row));
    put("podborki", p.id, { id: p.id, name: p.name, deal: p.type === "daily" ? "daily" : "rent", guests: p.guests || 2, bg: metaOf(p), creator_phone: isPhone(p.creator) ? p.creator : null });
    p.members.forEach((m) => isPhone(m) && put("members", m, { podborka_id: p.id, phone: m }));
    p.items.forEach((id) => put("items", id, { podborka_id: p.id, listing_id: id, added_at: new Date(p._at[id]).toISOString() }));
    Object.entries(p.reactions || {}).forEach(([lid, r]) =>
      Object.entries(r).forEach(([emoji, list]) => list.forEach((ph) => isPhone(ph) && put("reactions", lid + "|" + ph, { podborka_id: p.id, listing_id: lid, phone: ph, emoji })))
    );
    Object.entries(p.notes || {}).forEach(([lid, list]) =>
      list.forEach((n) => {
        if (!n.id) n.id = T.newId();
        n.ts = n.ts || Date.now();
        put("notes", n.id, { id: n.id, podborka_id: p.id, listing_id: lid, phone: isPhone(n.who) ? n.who : null, body: n.sticker || n.text || "", kind: n.sticker ? "sticker" : "text", created_at: new Date(n.ts).toISOString() });
      })
    );
    (p.places || []).forEach((pl) =>
      put("places", pl.id, { id: pl.id, podborka_id: p.id, kind: JSON.stringify({ k: pl.kind, lat: pl.lat || null, lon: pl.lon || null }), x: pl.x || 0, y: pl.y || 0, created_by: isPhone(pl.who) ? pl.who : null })
    );
    return R;
  }
  const sameRows = (a, b) => TABLES.every((t) => a[t].size === b[t].size && [...a[t]].every(([k, v]) => b[t].get(k) === v));

  // ---------- Люди ----------
  function setPerson(phone, name) {
    const n = cap(name) || "Участник";
    T.PEOPLE[phone] = { name: n, img: T.avatarFor(n, phone) };
  }
  async function loadProfiles(phones) {
    const need = [...new Set(phones)].filter((ph) => isPhone(ph) && !T.PEOPLE[ph]);
    if (!need.length) return;
    const { data, error } = await sb.from("profiles").select("phone,name").in("phone", need);
    if (error) throw error;
    data.forEach((r) => setPerson(r.phone, r.name));
  }

  // ---------- Чтение подборки из базы ----------
  // Подборка целиком — одним запросом (вложенные таблицы), а не шестью: из России каждый запрос во Франкфурт ~0,5 с и дольше
  const FULL = "*,members(*,profiles(name)),items(*),reactions(*),notes(*),places(*)";
  async function fetchPodborka(id, opts = {}) {
    const { data, error } = await sb.from("podborki").select(FULL).eq("id", id);
    if (error) throw error;
    const p = store.podborki.find((x) => x.id === id);
    if (!data[0]) {
      if (p && p.remote) removeLocal(p, true);
      return null;
    }
    return applyRow(data[0], opts);
  }
  async function applyRow(row, opts = {}) {
    const id = row.id;
    const mem = row.members || [], it = row.items || [], re = row.reactions || [], no = row.notes || [], pl = row.places || [];
    let p = store.podborki.find((x) => x.id === id);
    mem.forEach((m) => m.profiles && setPerson(m.phone, m.profiles.name));
    const members = mem.sort((a, b) => (a.joined_at < b.joined_at ? -1 : 1)).map((m) => m.phone);
    await loadProfiles(members.concat(row.creator_phone || [], no.map((n) => n.phone), re.map((r) => r.phone)));
    const meta = parseMeta(row.bg);
    const np = {
      id,
      name: row.name,
      type: row.deal === "daily" ? "daily" : "long",
      guests: row.guests,
      members,
      creator: row.creator_phone || members[0],
      items: it.sort((a, b) => (a.added_at < b.added_at ? 1 : -1)).map((r) => r.listing_id),
      _at: Object.fromEntries(it.map((r) => [r.listing_id, Date.parse(r.added_at)])),
      cover: meta.cover || undefined,
      sort: meta.sort || "added",
      auto: meta.auto || undefined,
      dates: meta.dates || 0,
      bg: meta.bg || (p && p.bg && /^data:/.test(p.bg) ? p.bg : undefined),
      reactions: {},
      notes: {},
      places: [],
      remote: true,
    };
    re.forEach((r) => {
      const m = (np.reactions[r.listing_id] = np.reactions[r.listing_id] || {});
      (m[r.emoji] = m[r.emoji] || []).push(r.phone);
    });
    no.sort((a, b) => (a.created_at < b.created_at ? -1 : 1)).forEach((n) => {
      const o = { id: n.id, who: n.phone, ts: Date.parse(n.created_at) };
      if (n.kind === "sticker") o.sticker = n.body;
      else o.text = n.body;
      (np.notes[n.listing_id] = np.notes[n.listing_id] || []).push(o);
    });
    pl.forEach((x) => {
      const k = parseMeta(x.kind);
      const o = { id: x.id, kind: k.k || x.kind, who: x.created_by, x: x.x, y: x.y };
      if (k.lat) Object.assign(o, { lat: k.lat, lon: k.lon });
      np.places.push(o);
    });
    const mine = S.phone && members.includes(S.phone);
    if (!mine && !opts.viewing && !(p && p.viewing)) {
      // меня удалили или я вышел с другого устройства
      if (p) removeLocal(p, false);
      return null;
    }
    const rows = rowsOf(np);
    const prev = snap.get(id);
    if (p && prev && sameRows(prev.rows, rows) && sameRows(rowsOf(p), rows)) return p; // ничего нового
    const before = p ? p.items.slice() : [];
    if (p) {
      Object.keys(np).forEach((k) => (p[k] = np[k]));
      ["cover", "auto", "bg"].forEach((k) => np[k] === undefined && delete p[k]);
    } else {
      p = np;
      store.podborki.unshift(p);
    }
    if (opts.viewing) p.viewing = true;
    if (mine) p.viewing = false;
    T.ensure(p);
    p.updated = Math.max(p.updated || 0, Date.parse(row.updated_at) || 0);
    if (mine) snap.set(id, { rows, creator: p.creator });
    saveCache();
    // сердца внутри подборки горят у всех участников
    p.items.forEach((lid) => store.saved.includes(lid) || store.saved.unshift(lid));
    const gone = before.filter((lid) => !p.items.includes(lid) && !store.podborki.some((x) => x.items.includes(lid)));
    if (gone.length) store.saved = store.saved.filter((x) => !gone.includes(x));
    refresh();
    return p;
  }
  function removeLocal(p, notify) {
    store.podborki = store.podborki.filter((x) => x !== p);
    snap.delete(p.id);
    const orphan = p.items.filter((lid) => !store.podborki.some((x) => x.items.includes(lid)));
    store.saved = store.saved.filter((x) => !orphan.includes(x));
    const i = stack.findIndex((t) => t.type === "podborka" && t.id === p.id);
    if (i > -1) stack.length = i;
    if (store.lastPick && store.lastPick.pid === p.id) store.lastPick = null;
    if (notify) FW.toast(`Подборку «${p.name}» удалили`);
    refresh(true);
  }

  // ---------- Запись в базу ----------
  let pushing = null;
  async function pushNow() {
    while (pushing) await pushing;
    pushing = pushAll().finally(() => (pushing = null));
    return pushing;
  }
  async function pushAll() {
    if (!S.online || !S.phone || store.me !== S.phone) return;
    const cur = new Map();
    store.podborki.forEach((p) => {
      if (isUuid(p.id) && p.members && p.members.includes(S.phone)) {
        T.ensure(p);
        fixIds(p);
        cur.set(p.id, p);
      }
    });
    for (const [id, old] of [...snap]) {
      if (cur.has(id)) continue;
      // подборку удалили (создатель) или из неё вышли
      const r = old.creator === S.phone ? await sb.from("podborki").delete().eq("id", id) : await sb.from("members").delete().eq("podborka_id", id).eq("phone", S.phone);
      if (r.error) throw r.error;
      snap.delete(id);
    }
    for (const p of cur.values()) await pushOne(p);
  }
  async function pushOne(p) {
    const now = rowsOf(p);
    const old = (snap.get(p.id) || {}).rows || emptyRows();
    const ups = (t) => [...now[t]].filter(([k, v]) => old[t].get(k) !== v).map(([, v]) => JSON.parse(v));
    const ok = (r) => {
      if (r.error) throw r.error;
    };
    // строка подборки нужна раньше остальных (внешние ключи), дальше всё — одновременно
    const head = ups("podborki");
    if (head.length) ok(await sb.from("podborki").upsert(head, { onConflict: "id" }));
    const jobs = [];
    TABLES.slice(1).forEach((t) => {
      const up = ups(t);
      if (up.length) jobs.push(sb.from(t).upsert(up, { onConflict: KEYS[t].join(",") }));
      for (const [k, v] of old[t]) {
        if (now[t].has(k)) continue;
        const row = JSON.parse(v);
        let q = sb.from(t).delete();
        KEYS[t].forEach((c) => (q = q.eq(c, row[c])));
        jobs.push(q);
      }
    });
    (await Promise.all(jobs)).forEach(ok);
    if (head.length || jobs.length) saveCache();
    snap.set(p.id, { rows: now, creator: p.creator });
    p.remote = true;
  }
  function tick() {
    if (!pushing) pushNow().catch((e) => console.warn("[sync] push", e));
  }

  // ---------- Вход по номеру ----------
  function migrate(from, to) {
    if (!from || from === to) return;
    const sw = (m) => (m === from ? to : m);
    store.podborki.forEach((p) => {
      if (p.viewing) return;
      p.members = [...new Set((p.members || []).map(sw))];
      p.creator = sw(p.creator);
      Object.values(p.reactions || {}).forEach((r) => Object.keys(r).forEach((e) => (r[e] = r[e].map(sw))));
      Object.values(p.notes || {}).forEach((list) => list.forEach((n) => (n.who = sw(n.who))));
      (p.places || []).forEach((pl) => (pl.who = sw(pl.who)));
    });
  }
  // Локальная часть входа — мгновенно: интерфейс не ждёт сервер (оптимистично)
  function signInLocal(rawPhone, rawName) {
    const phone = normPhone(rawPhone);
    if (!phone) throw new Error("phone");
    const name = cap((rawName || "").trim()) || LS.get("fwName") || "Я";
    const from = store.me;
    S.phone = phone;
    S.name = name;
    LS.set("fwPhone", phone);
    LS.set("fwName", name);
    setPerson(phone, name);
    migrate(from, phone);
    store.me = phone;
    renderPanel();
    refresh(true);
    return phone;
  }
  // Сетевая часть: профиль, устройство, подборки с других телефонов, отправка своих
  let ready = Promise.resolve();
  function signInRemote() {
    const phone = S.phone;
    ready = (async () => {
      await sbReady;
      if (!S.online) return;
      const [a] = await Promise.all([sb.from("profiles").upsert({ phone, name: S.name }), sb.from("devices").upsert({ uid, phone })]);
      if (a.error) throw a.error;
      await loadMine();
      await pushNow();
      renderPanel();
      refresh(true);
    })();
    ready.catch((e) => {
      console.warn("[sync] sign in", e);
      FW.toast("Нет связи с базой — изменения сохранятся, когда она появится");
    });
    return ready;
  }
  function signInPhone(rawPhone, rawName) {
    signInLocal(rawPhone, rawName);
    return signInRemote();
  }
  // Подборки, где я участник, — с любого устройства с этим номером. Один запрос на все
  async function loadMine() {
    const { data, error } = await sb.from("members").select(`podborka_id,podborki(${FULL})`).eq("phone", S.phone);
    if (error) throw error;
    for (const r of data) if (r.podborki) await applyRow(r.podborki);
  }

  // Шторка «Войти по номеру»
  function askAccount(title, sub) {
    return new Promise((resolve) => {
      let done = false;
      const { wrap, close } = T.sheet(`
        <div class="fw-sheet__title">${esc(title)}</div>
        <div class="fw-acc__sub">${esc(sub)}</div>
        <label class="fw-field fw-acc__f"><span>Как вас зовут?</span><input type="text" data-f="name" placeholder="Имя" autocomplete="given-name" maxlength="24" value="${esc(S.name || "")}" /></label>
        <label class="fw-field fw-acc__f"><span>Номер телефона</span><input type="tel" data-f="phone" placeholder="+7 900 000-00-00" autocomplete="tel" inputmode="tel" maxlength="20" /></label>
        <div class="fw-acc__note">Это тестовый прототип: код из СМС не приходит, достаточно номера</div>
        <button class="fw-btn fw-btn--primary fw-acc__go" type="button" disabled>Продолжить</button>`, "fw-acc");
      const nameIn = $('[data-f="name"]', wrap);
      const phoneIn = $('[data-f="phone"]', wrap);
      const go = $(".fw-acc__go", wrap);
      const check = () => (go.disabled = !nameIn.value.trim() || !normPhone(phoneIn.value));
      wrap.addEventListener("input", check);
      const finish = (v) => {
        if (done) return;
        done = true;
        resolve(v);
      };
      $(".fw-sheet-backdrop", wrap).addEventListener("click", () => finish(false));
      go.addEventListener("click", () => {
        signInPhone(phoneIn.value, nameIn.value);
        close();
        FW.toast(`Вы вошли как ${S.name}`);
        finish(true);
      });
      setTimeout(() => nameIn.value ? phoneIn.focus() : nameIn.focus(), 300);
    });
  }
  function openAccount() {
    if (!S.online) {
      FW.toast("Нет связи с базой — прототип работает без синхронизации");
      return;
    }
    if (!S.phone) {
      askAccount("Вход по номеру", "Подборки откроются на любом телефоне с этим номером");
      return;
    }
    const me = T.PEOPLE[S.phone];
    const { wrap, close } = T.sheet(`
      <div class="fw-acc__me"><img class="fw-av" src="${me.img}" alt="" /><span><b>${esc(me.name)}</b><span>${fmtPhone(S.phone)}</span></span></div>
      <div class="fw-acc__note">Подборки сохраняются и открываются на любом телефоне с этим номером</div>
      <button class="fw-btn fw-btn--secondary" type="button" data-acc="out">Выйти</button>`, "fw-acc");
    $('[data-acc="out"]', wrap).addEventListener("click", () => {
      close();
      LS.set("fwPhone", null);
      LS.set("fwName", null);
      const u = new URL(location.href);
      u.searchParams.delete("invite");
      location.href = u.toString();
    });
  }

  // ---------- Позвать: подборка в базе + ссылка ----------
  function promote(p) {
    const old = p.id;
    p.id = T.newId();
    stack.forEach((t) => t.type === "podborka" && t.id === old && (t.id = p.id));
    if (store.lastPick && store.lastPick.pid === old) store.lastPick.pid = p.id;
    if (store.pendingInvite === old) store.pendingInvite = p.id;
  }
  function inviteUrl(id) {
    const u = new URL(location.href);
    u.search = "";
    u.hash = "";
    u.searchParams.set("invite", id);
    if (new URLSearchParams(location.search).get("pb") === "list") u.searchParams.set("pb", "list");
    return u.toString();
  }
  async function publish(p) {
    if (!S.phone) {
      const ok = await askAccount("Войдите, чтобы позвать", "По ссылке подборку увидят и смогут оценить, а вы откроете её на любом телефоне с этим номером");
      if (!ok) return null;
    }
    if (!isUuid(p.id)) promote(p);
    if (!p.members.includes(S.phone)) p.members.unshift(S.phone);
    // ссылку показываем сразу (id уже известен), подборка уходит в базу в фоне
    ready
      .then(() => pushNow())
      .catch((e) => {
        console.warn("[sync] publish", e);
        FW.toast("Подборка пока не сохранилась — повторим, когда будет связь");
      });
    return inviteUrl(p.id);
  }

  // ---------- Приглашённый ----------
  async function join(p, name, phone) {
    let net;
    if (!S.phone) {
      signInLocal(phone, name);
      net = signInRemote();
    } else {
      if (name && cap(name.trim()) !== S.name) {
        S.name = cap(name.trim());
        LS.set("fwName", S.name);
        setPerson(S.phone, S.name);
      }
      net = sb.from("profiles").upsert({ phone: S.phone, name: S.name });
    }
    if (!p.members.includes(S.phone)) p.members.push(S.phone);
    p.viewing = false;
    p.updated = Date.now();
    refresh(true);
    await net;
    await pushNow();
  }
  async function openInviteLink(id) {
    const p = await fetchPodborka(id, { viewing: true });
    if (!p) {
      FW.toast("Подборка не найдена — возможно, её удалили");
      return;
    }
    stack.length = 0;
    stack.push({ type: "section", key: "podborki" }, { type: "podborka", id: p.id });
    FW.setTab("fav");
    if (p.viewing) T.openInvite(p.id);
  }
  // Пока не присоединился — смотрит; первое действие открывает приглашение (согласие при первом действии)
  const GATED = ["fav", "react", "react-add", "notes", "more", "share", "settings", "dates", "sort"];
  document.addEventListener(
    "click",
    (e) => {
      if (FW.tab !== "fav") return;
      const top = stack[stack.length - 1];
      if (!top || top.type !== "podborka") return;
      const p = store.podborki.find((x) => x.id === top.id);
      if (!p || !p.viewing) return;
      const t = e.target.closest("[data-tg]");
      const act = (t && GATED.includes(t.dataset.tg)) || e.target.closest(".fw-root .card__gallery-btn, .fw-root .fw-gc__fav");
      if (!act) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      T.openInvite(p.id);
    },
    true
  );
  // «Кабинет» — вход по номеру и выход
  document.addEventListener(
    "click",
    (e) => {
      if (!e.target.closest('.fw-tab[data-tab="profile"]')) return;
      e.stopImmediatePropagation();
      openAccount();
    },
    true
  );

  // ---------- Живые обновления ----------
  const timers = {};
  function schedule(id) {
    clearTimeout(timers[id]);
    timers[id] = setTimeout(async () => {
      try {
        await pushNow();
        await fetchPodborka(id);
      } catch (e) {
        console.warn("[sync] fetch", e);
      }
    }, 150);
  }
  function onChange(t, pl) {
    const rec = pl.new && Object.keys(pl.new).length ? pl.new : pl.old || {};
    const id = t === "podborki" ? rec.id : rec.podborka_id;
    if (!id) return;
    const known = store.podborki.some((x) => x.id === id);
    const mineNew = t === "members" && S.phone && rec.phone === S.phone && pl.eventType === "INSERT";
    if (!known && !mineNew) return;
    if (t === "podborki" && pl.eventType === "DELETE") {
      const p = store.podborki.find((x) => x.id === id);
      if (p && snap.has(id)) removeLocal(p, p.creator !== S.phone);
      return;
    }
    schedule(id);
  }
  function subscribe() {
    const ch = sb.channel("fw-sync");
    TABLES.forEach((t) => ch.on("postgres_changes", { event: "*", schema: "public", table: t }, (pl) => onChange(t, pl)));
    ch.subscribe((st) => {
      S.realtime = st;
      renderPanel();
    });
  }

  // Перерисовка, когда пользователь ничего не вводит и шторки закрыты
  let dirty = false;
  function refresh(force) {
    dirty = true;
    if (force) tryRender();
  }
  function tryRender() {
    if (!dirty) return;
    const a = document.activeElement;
    if (document.querySelector(".fw-sheet-wrap, .is-placing") || document.body.classList.contains("fw-inv-open") || (a && /^(INPUT|TEXTAREA)$/.test(a.tagName))) return;
    dirty = false;
    if (FW.tab === "fav" || FW.tab === "home") FW.rerender();
  }
  setInterval(tryRender, 700);

  // ---------- Панель прототипа ----------
  let panelSec = null;
  function renderPanel() {
    if (!panelSec) return;
    const st = status === "offline" ? "Без синхронизации: нет связи с базой, всё хранится только в этой вкладке" : status === "connecting" ? "Подключаемся к базе…" : S.phone ? `База подключена. Вы — ${esc(S.name)}, ${fmtPhone(S.phone)}` : "База подключена. Номер спросим, когда позовёте в подборку";
    panelSec.innerHTML = `<div class="prototype-panel__section-title">Синхронизация</div>
      <div class="fw-pp-desc"><span class="fw-sync-dot fw-sync-dot--${status}"></span>${st}</div>
      ${status === "online" ? `<div class="prototype-panel__chips"><button class="proto-chip" type="button" data-sync="acc">${S.phone ? "Аккаунт" : "Войти по номеру"}</button></div>` : ""}`;
  }
  function buildPanel() {
    const panel = document.getElementById("prototype-panel");
    if (!panel) return;
    panelSec = document.createElement("div");
    panelSec.className = "prototype-panel__section";
    panelSec.addEventListener("click", (e) => {
      if (!e.target.closest("[data-sync]")) return;
      e.stopPropagation();
      openAccount();
      const close = document.getElementById("prototype-panel-close");
      if (close && window.matchMedia("(max-width: 480px)").matches) close.click();
    });
    const head = panel.querySelector(".prototype-panel__header");
    if (head) head.after(panelSec);
    else panel.appendChild(panelSec);
    renderPanel();
  }

  // ---------- Кэш: подборки видны сразу после перезагрузки, сервер догоняет ----------
  const CACHE = "fwSyncCache";
  let cacheT = null;
  function saveCache() {
    clearTimeout(cacheT);
    cacheT = setTimeout(() => {
      if (!S.phone) return;
      const pods = store.podborki.filter((p) => isUuid(p.id) && p.members.includes(S.phone));
      const people = {};
      pods.forEach((p) => p.members.forEach((m) => T.PEOPLE[m] && (people[m] = T.PEOPLE[m].name)));
      LS.set(CACHE, JSON.stringify({ phone: S.phone, pods: pods.map((p) => Object.assign({}, p, { bgOwn: undefined })), people }));
    }, 400);
  }
  function loadCache() {
    try {
      const c = JSON.parse(LS.get(CACHE) || "null");
      if (!c || c.phone !== S.phone) return;
      Object.entries(c.people || {}).forEach(([ph, n]) => setPerson(ph, n));
      c.pods.forEach((p) => {
        if (store.podborki.some((x) => x.id === p.id)) return;
        store.podborki.push(T.ensure(p));
        p.items.forEach((lid) => store.saved.includes(lid) || store.saved.push(lid));
      });
    } catch (e) {}
  }

  // ---------- Старт ----------
  let sbReadyResolve;
  const sbReady = new Promise((r) => (sbReadyResolve = r));
  async function start() {
    // номер с прошлого раза — сразу, вместе с подборками из кэша
    const ph0 = LS.get("fwPhone");
    if (ph0) {
      signInLocal(ph0, LS.get("fwName"));
      loadCache();
      refresh(true);
    }
    try {
      if (!window.supabase || !window.supabase.createClient) throw new Error("no supabase-js");
      sb = window.supabase.createClient(SB_URL, SB_KEY, { auth: { persistSession: true, autoRefreshToken: true, storageKey: "fw-sb-auth" } });
      let {
        data: { session },
      } = await withTimeout(sb.auth.getSession(), 8000);
      if (!session) {
        const r = await withTimeout(sb.auth.signInAnonymously(), 10000);
        if (r.error) throw r.error;
        session = r.data.session;
      }
      uid = session.user.id;
      S.online = true;
    } catch (e) {
      console.warn("[sync] без синхронизации:", e && e.message);
      status = "offline";
      sbReadyResolve();
      renderPanel();
      return;
    }
    status = "online";
    sbReadyResolve();
    renderPanel();
    subscribe();
    const inv = new URLSearchParams(location.search).get("invite");
    // приглашение и свои подборки — параллельно
    await Promise.all([
      isUuid(inv) ? openInviteLink(inv).catch((e) => console.warn("[sync] invite", e)) : null,
      S.phone ? signInRemote().catch(() => {}) : null,
    ]);
    setInterval(tick, 1000);
  }

  document.addEventListener("DOMContentLoaded", () =>
    setTimeout(() => {
      buildPanel();
      start();
    }, 20)
  );
})();
