// ごはんすけ（Issue #129）の画面。決まりは core.js（window.CL_GOH）。
// 設定（API キーを含む）・食材・記録・前に考えてもらったレシピは、この端末のブラウザの IndexedDB（crypto_lab_gohan）にだけ置く。
// AI へはこのブラウザから Anthropic の API へ直接送る。送るのは「🍳 レシピを考えてもらう」を押したときと、📷 で写真を選んで確かめたときと、
// 食材の欄に書いた文を足すとき（キーがあるときだけ。Issue #135 の返事）だけ。
// 写真は送る前に小さくし、この端末には残さない。開いたとき・開いていない間は何も送らない。
// IndexedDB・最新か確かめる・iPhone のアイコン・ファイルにする は、しらせ番を元にした。写真を小さくする は、モジカメを元にした（2026-12-08）。
"use strict";
(function () {
  const C = window.CL_GOH;
  const $ = (id) => document.getElementById(id);
  const esc = C.esc;

  // ---- IndexedDB（kv・items・records）。開けないときは開いている間だけ覚える ----
  const DB_NAME = "crypto_lab_gohan";
  const STORES = ["kv", "items", "records"];
  const mem = Object.fromEntries(STORES.map((s) => [s, new Map()]));
  let dbp = null, memOnly = false;
  function db() {
    if (!dbp) {
      dbp = new Promise((resolve, reject) => {
        if (!window.indexedDB) { reject(new Error("IndexedDB がありません")); return; }
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const d = req.result;
          if (!d.objectStoreNames.contains("kv")) d.createObjectStore("kv");
          for (const s of STORES.slice(1)) if (!d.objectStoreNames.contains(s)) d.createObjectStore(s, { keyPath: "id" });
        };
        req.onsuccess = () => { req.result.onversionchange = () => req.result.close(); resolve(req.result); };
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error("IndexedDB が開けません（ほかのタブが使っています）"));
        // iPhone の Safari で open の返事が来ないことがある。4 秒で見切る
        setTimeout(() => reject(new Error("IndexedDB の返事がありません")), 4000);
      }).catch((e) => { memOnly = true; throw e; });
    }
    return dbp;
  }
  async function tx(store, mode, fn) {
    let d;
    try { d = await db(); } catch (e) { return undefined; }
    return new Promise((resolve, reject) => {
      const t = d.transaction(store, mode);
      const r = fn(t.objectStore(store));
      t.oncomplete = () => resolve(r && "result" in r ? r.result : undefined);
      // 1 つの書き込みが失敗したときは t.error がまだ null のことがある。null で断ると、知らせが「null」になる
      t.onerror = (ev) => reject(t.error || (ev && ev.target && ev.target.error) || new Error("この端末に書き込めませんでした（IndexedDB）"));
      t.onabort = () => reject(t.error || new Error("この端末への書き込みが取り消されました（IndexedDB）"));
    });
  }
  const keyOf = (store, v, k) => (store === "kv" ? k : v.id);
  async function put(store, v, k) {
    mem[store].set(keyOf(store, v, k), v);
    await tx(store, "readwrite", (s) => (store === "kv" ? s.put(v, k) : s.put(v)));
  }
  async function get(store, k) {
    const v = await tx(store, "readonly", (s) => s.get(k));
    return memOnly ? mem[store].get(k) : v;
  }
  async function del(store, k) {
    mem[store].delete(k);
    await tx(store, "readwrite", (s) => s.delete(k));
  }
  async function all(store) {
    const v = await tx(store, "readonly", (s) => s.getAll());
    return memOnly ? [...mem[store].values()] : v || [];
  }
  async function clearStore(store) {
    mem[store].clear();
    await tx(store, "readwrite", (s) => s.clear());
  }

  // ---- 状態 ----
  // avoid: 食べられない物・苦手な物。basics: 基本の調味料はあるものとするか。servings・minutes・buy: レシピを頼むときの選び
  let settings = { apiKey: "", model: C.DEFAULT_MODEL, avoid: "", basics: true, servings: C.DEFAULT_SERVINGS, minutes: 0, buy: "none" };
  let spend = { usd: 0, calls: 0 };
  let items = [];
  let records = [];
  let last = null;          // 前に考えてもらったレシピ { at, model, recipes, note, date, sig }
  let history = [];         // 過去のレシピ（Issue #135）[{ id, at, date, model, recipe }]。新しい順
  let busy = false;         // AI に送っている間
  const today = () => C.localDate(Date.now());
  // picked: 先に使いたい食材の id。undo: 写真で足した直後の、取り消すための前の食材 { where, after, ids, before }。
  // open: 詳しく開いているレシピ、cook: 記録の欄を開いているレシピ（どちらも鍵。レシピの一覧は "n" + 番号、過去のレシピは "h" + id）。
  // hq・hsort: 過去のレシピの探す語と並べ方
  const ui = { tab: "recipes", picked: new Set(), undo: null, editItem: null, open: null, cook: null, editRec: null, recForm: false, q: "", hq: "", hsort: "new" };

  // ---- 写真を小さくする（送る前に。EXIF の向きはブラウザが直して描き、位置などの EXIF は付かない）----
  async function loadBitmap(blob) {
    if (window.createImageBitmap) {
      try { return await createImageBitmap(blob, { imageOrientation: "from-image" }); } catch (e) { /* 下の形で */ }
    }
    return new Promise((resolve, reject) => {
      const u = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { resolve(img); setTimeout(() => URL.revokeObjectURL(u), 1000); };
      img.onerror = () => { URL.revokeObjectURL(u); reject(new Error("写真が読めませんでした（HEIC などはブラウザによって読めません）")); };
      img.src = u;
    });
  }
  async function resize(blob, max, quality) {
    const img = await loadBitmap(blob);
    const w0 = img.width, h0 = img.height;
    const k = Math.min(1, max / Math.max(w0, h0));
    const w = Math.max(1, Math.round(w0 * k)), h = Math.max(1, Math.round(h0 * k));
    const cv = document.createElement("canvas");
    cv.width = w; cv.height = h;
    const g = cv.getContext("2d");
    g.fillStyle = "#fff";
    g.fillRect(0, 0, w, h);
    g.drawImage(img, 0, 0, w, h);
    if (img.close) img.close();
    return new Promise((resolve, reject) => cv.toBlob((b) => (b ? resolve(b) : reject(new Error("写真を小さくできませんでした"))), "image/jpeg", quality));
  }
  function blobToBase64(b) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
      r.onerror = () => reject(r.error);
      r.readAsDataURL(b);
    });
  }

  // ---- AI に送る。返すのは返事の文 ----
  async function callAi(o) {
    const r = C.buildRequest(settings, o);
    let res;
    try {
      res = await fetch(r.url, { method: "POST", headers: r.headers, body: JSON.stringify(r.body), credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store" });
    } catch (e) {
      throw new Error("AI に届きませんでした。ネットにつながっていないか、このページを配ったサイトの決まり（CSP）が Anthropic への通信を許していません: " + e.message);
    }
    const v = await res.json().catch(() => ({}));
    if (res.ok && v.usage) {
      spend = { usd: spend.usd + C.costOf(r.body.model, v.usage), calls: spend.calls + 1 };
      await put("kv", spend, "spend").catch(() => {});   // 使った額を残せなくても、届いた返事は捨てない
    }
    if (!res.ok) throw new Error("AI の返事がエラーでした（" + res.status + "）: " + ((v.error && v.error.message) || "（説明なし）"));
    const rep = C.readReply(v);
    if (rep.cut) throw new Error("AI の返事が長すぎて途中で切れました。もう一度試してください");
    if (!rep.text.trim()) throw new Error("AI の返事に文がありませんでした");
    return rep.text;
  }
  /** 待っている間、秒を出す。返すのは止める関数。 */
  function waiting(el, label) {
    const t0 = Date.now();
    const show = () => { el.textContent = label + " " + Math.round((Date.now() - t0) / 1000) + " 秒"; };
    show();
    const tick = setInterval(show, 500);
    return () => clearInterval(tick);
  }

  // ---- タブ ----
  function show(tab) {
    ui.tab = tab;
    for (const b of document.querySelectorAll(".tabs button")) b.classList.toggle("on", b.dataset.tab === tab);
    $("itemsView").hidden = tab !== "items";
    $("recipeView").hidden = tab !== "recipes";
    $("historyView").hidden = tab !== "history";
    $("logView").hidden = tab !== "log";
    $("settingsView").hidden = tab !== "settings";
    render();
    $("main").scrollTop = 0;
  }
  function render() {
    if (ui.tab === "items") renderItems();
    if (ui.tab === "recipes") renderRecipes();
    if (ui.tab === "history") renderHistory();
    if (ui.tab === "log") renderLog();
    if (ui.tab === "settings") renderSettings();
  }
  for (const b of document.querySelectorAll(".tabs button")) b.addEventListener("click", () => show(b.dataset.tab));

  function expHtml(x) {
    if (!x.expires) return "";
    const left = C.daysLeft(x.expires, today());
    return '<span class="exp ' + C.expState(left) + '" title="期限 ' + esc(x.expires) + '">' + esc(C.expText(left)) + "</span>";
  }

  // ---- 食材 ----
  /** 足した・直した結果を、この端末に置く。 */
  async function keepItems(r) {
    items = r.items;
    for (const id of r.added.concat(r.updated)) { const x = items.find((i) => i.id === id); if (x) await put("items", x); }
  }
  function addedText(r) {
    return [r.added.length ? "足した " + r.added.length + " 個" : "", r.updated.length ? "同じ名前を直した " + r.updated.length + " 個" : "",
      r.skipped ? "上限（" + C.MAX_ITEMS + " 個）で足せなかった " + r.skipped + " 個" : ""].filter(Boolean).join("・") || "足すものがありませんでした";
  }
  function renderItems() {
    const near = C.nearCount(items, today());
    $("itemsSum").textContent = items.length
      ? "いまの食材 " + items.length + " 個" + (near ? "（期限が近い・過ぎた " + near + " 個）" : "") + "。使い切ったら 🗑️ で消してください。"
      : "まだ食材がありません。上の欄に書くか、📷 写真から読んで足してください。";
    const sorted = C.sortItems(items);
    $("itemList").innerHTML = C.CATS.map(([id, name, icon]) => {
      const rows = sorted.filter((x) => x.cat === id);
      if (!rows.length) return "";
      return "<h2>" + esc(icon + " " + name) + "（" + rows.length + '）</h2><ul class="itemList">' + rows.map((x) =>
        '<li class="item"><span class="iName">' + esc(x.name) + "</span>" + (x.amount ? '<span class="iAmt">' + esc(x.amount) + "</span>" : "") + expHtml(x) +
        '<span class="spacer"></span><button type="button" data-act="edit" data-item="' + esc(x.id) + '" aria-label="' + esc(x.name) + ' を直す">✏️</button>' +
        '<button type="button" class="danger" data-act="del" data-item="' + esc(x.id) + '" aria-label="' + esc(x.name) + ' を消す">🗑️</button></li>').join("") + "</ul>";
    }).join("");
    $("itemsClear").hidden = !items.length;
    $("photoBtn").classList.toggle("off", busy);
    $("photoIn").disabled = busy;
    $("itemAdd").disabled = busy;
    $("itemForm").hidden = !ui.editItem;
    renderUndo();
  }
  // 手で書いた食材（Issue #135 の返事）: キーがあれば AI が読み分けて、そのまま足す（readTyped・addRead）
  async function addFromLine() {
    if (busy) return;
    $("itemsErr").textContent = "";
    const text = $("itemIn").value;
    if (!text.trim()) { $("itemsErr").textContent = "食材の名前を書いてください（例: たまご 6 個、牛乳、にんじん 2 本）"; return; }
    try {
      const got = await readTyped(text, $("itemsMsg"));
      if (!got.list.length) { $("itemsMsg").textContent = ""; $("itemsErr").textContent = (got.warn || "書いた文から食材を読み取れませんでした") + "。食材の名前を書いてください"; return; }
      const a = await addRead(got.list, "items", false);
      $("itemIn").value = "";
      $("itemsMsg").textContent = (got.how === "ai" ? "🤖 " : "🥕 ") + addedText(a.r) + a.names + (got.note ? "　🤖 " + got.note : "") + (got.warn ? "　⚠️ " + got.warn : "");
    } catch (e) {
      $("itemsErr").textContent = "食材を残せませんでした: " + ((e && e.message) || e);
    } finally {
      afterItems();
    }
  }
  $("itemAdd").addEventListener("click", addFromLine);
  $("itemIn").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); addFromLine(); } });
  $("itemList").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-item]");
    if (!b) return;
    const x = items.find((i) => i.id === b.dataset.item);
    if (!x) return;
    if (b.dataset.act === "del") {
      items = items.filter((i) => i.id !== x.id);
      ui.picked.delete(x.id);
      if (ui.editItem === x.id) ui.editItem = null;
      await del("items", x.id);
      $("itemsMsg").textContent = "🗑️ 「" + x.name + "」を消しました";
      renderItems();
    } else {
      ui.editItem = x.id;
      $("fCat").innerHTML = C.CATS.map((c) => '<option value="' + c[0] + '">' + esc(c[2] + " " + c[1]) + "</option>").join("");
      $("fName").value = x.name;
      $("fAmount").value = x.amount;
      $("fCat").value = x.cat;
      $("fExp").value = x.expires;
      $("formErr").textContent = "";
      $("itemForm").hidden = false;
      $("itemForm").scrollIntoView({ block: "start" });
      $("fName").focus();
    }
  });
  $("fCancel").addEventListener("click", () => { ui.editItem = null; $("itemForm").hidden = true; });
  $("fSave").addEventListener("click", async () => {
    const old = items.find((i) => i.id === ui.editItem);
    if (!old) { ui.editItem = null; renderItems(); return; }
    const n = C.normItem({ name: $("fName").value, amount: $("fAmount").value, cat: $("fCat").value, expires: $("fExp").value });
    if (!n) { $("formErr").textContent = "名前を書いてください"; return; }
    const one = Object.assign({}, old, n, { updatedAt: Date.now() });
    items = items.map((i) => (i.id === old.id ? one : i));
    await put("items", one);
    ui.editItem = null;
    $("itemsMsg").textContent = "✏️ 直しました";
    renderItems();
  });
  $("itemsClear").addEventListener("click", async () => {
    if (!confirm("食材（" + items.length + " 個）を、この端末から全部消します。記録は残ります。よいですか？")) return;
    items = [];
    ui.picked.clear();
    ui.editItem = null;
    await clearStore("items");
    $("itemsMsg").textContent = "🗑️ 食材を全部消しました";
    renderItems();
  });

  // 写真から読む（🥕 食材の「📷 写真から読む」と、🍳 レシピの欄の横の 📷。Issue #135 の返事）:
  // 選ぶ → 送ってよいか確かめる → 小さくして送る → 読めた食材を、そのまま 🥕 食材に足す（確かめ待ちは無くした）。
  // まちがったときのために、足した直後だけ「↩️ 取り消す」を出す（足す前の食材に戻す）。
  function renderUndo() {
    // 取り消せるのは、写真で足したあと食材が変わっていない間だけ（items は変わるたびに新しい並びになる）
    const u = ui.undo && ui.undo.after === items ? ui.undo : null;
    $("itemsUndo").hidden = !(u && u.where === "items");
    $("qUndo").hidden = !(u && u.where === "recipes");
  }
  /** 食材が変わったあとに、いまのタブを描き直す。レシピでは、記録の欄に書きかけの字を消さないよう一覧は描き直さない。 */
  function afterItems() {
    if (ui.tab !== "recipes") { render(); return; }
    renderRecipeHead();
    if (!ui.cook || ui.cook[0] !== "n") renderRecipeList();
  }
  /** 読んだ食材を足して、この端末に置く。star なら ★ を付ける。直後だけ取り消せるよう、前の食材を覚える。
   *  返すのは { r: addItems の結果, names: 「: にんじん、牛乳」の形（無ければ ""） }。 */
  async function addRead(list, where, star) {
    const before = items;
    const r = C.addItems(items, list, Date.now());
    await keepItems(r);
    const ids = r.added.concat(r.updated);
    if (star) for (const id of ids) ui.picked.add(id);
    ui.undo = ids.length ? { where, after: items, ids, before: before.filter((x) => ids.includes(x.id)) } : null;
    const names = ids.map((id) => (items.find((x) => x.id === id) || {}).name).filter(Boolean);
    return { r, names: names.length ? ": " + names.join("、") : "" };
  }
  /** 手で書いた文から食材を読む（Issue #135 の返事）。API キーがあれば AI に読み分けてもらう（名前・量・分類・期限）。
   *  キーが無いとき・AI に届かなかったときは、この端末の決まり（parseItemLine）で読む。
   *  返すのは { list, how: "ai" か "local", note, warn }。AI が「食材が無い」と返したら list は空。 */
  async function readTyped(text, msg) {
    const local = C.parseItemLine(text);
    if (!settings.apiKey) return { list: local, how: "local" };
    busy = true;
    afterItems();
    const stop = waiting(msg, "🤖 書いた食材を読み分けています…");
    try {
      let reply;
      try {
        reply = await callAi({ system: C.ITEMS_TEXT_SYSTEM, maxTokens: C.MAX_TOKENS_ITEMS, messages: [{ role: "user", content: C.itemsTextContent(text, today()) }] });
      } catch (e) {
        return { list: local, how: "local", warn: "AI に読んでもらえなかったので、この端末で読みました: " + ((e && e.message) || e) };
      }
      try { const got = C.parseItems(reply, "書いた文"); return { list: got.items, how: "ai", note: got.note }; }
      catch (e) { return { list: [], how: "ai", warn: (e && e.message) || String(e) }; }
    } finally {
      stop();
      busy = false;
    }
  }
  async function photoToItems(f, where) {
    const msg = where === "recipes" ? $("quickMsg") : $("itemsMsg"), err = where === "recipes" ? $("recipeErr") : $("itemsErr");
    if (!f || busy) return;
    err.textContent = "";
    if (!settings.apiKey) { err.textContent = "🔑 先に ⚙️ 設定で API キーを入れてください（キーが無くても、欄に書いて足せます）"; return; }
    if (f.size > C.IMAGE_MAX) { err.textContent = "写真が大きすぎます（20 MB まで）"; return; }
    if (!confirm("この写真を小さくして Anthropic の API へ送り、写っている食材を読み取って 🥕 食材に足します（費用がかかります）。よいですか？")) return;
    busy = true;
    afterItems();
    const stop = waiting(msg, "📷 写真を読んでいます…");
    try {
      const b64 = await blobToBase64(await resize(f, C.IMAGE_SIDE, 0.85));
      const text = await callAi({ system: C.ITEMS_SYSTEM, maxTokens: C.MAX_TOKENS_ITEMS, messages: [{ role: "user", content: C.itemsContent(b64, today()) }] });
      const got = C.parseItems(text);
      // レシピの画面で読んだ食材には、食材を書く欄と同じく ★（先に使いたい）を付ける
      const a = await addRead(got.items, where, where === "recipes");
      stop();
      msg.textContent = "📷 写真から読んで足しました（" + addedText(a.r) + "）" + a.names + (got.note ? "　🤖 " + got.note : "");
    } catch (e) {
      stop();
      msg.textContent = "";
      err.textContent = "読み取れませんでした: " + ((e && e.message) || e);
    } finally {
      busy = false;
      afterItems();
    }
  }
  async function undoPhoto(where) {
    const u = ui.undo;
    ui.undo = null;
    const msg = where === "recipes" ? $("quickMsg") : $("itemsMsg");
    if (!u || u.after !== items) { msg.textContent = "食材が変わったので、取り消せませんでした"; afterItems(); return; }
    for (const id of u.ids) {
      const old = u.before.find((x) => x.id === id);
      if (old) await put("items", old); else { ui.picked.delete(id); await del("items", id); }
    }
    items = items.filter((x) => !u.ids.includes(x.id)).concat(u.before);
    msg.textContent = "↩️ いま足した食材を取り消しました";
    afterItems();
  }
  $("photoIn").addEventListener("change", () => { const f = $("photoIn").files && $("photoIn").files[0]; $("photoIn").value = ""; photoToItems(f, "items"); });
  $("qPhotoIn").addEventListener("change", () => { const f = $("qPhotoIn").files && $("qPhotoIn").files[0]; $("qPhotoIn").value = ""; photoToItems(f, "recipes"); });
  $("itemsUndo").addEventListener("click", () => undoPhoto("items"));
  $("qUndo").addEventListener("click", () => undoPhoto("recipes"));

  // ---- レシピ ----
  function listHtml(rows, mark) {
    return '<ul class="uses">' + rows.map((u) => "<li>" + esc(u.name) + (u.amount ? ' <span class="iAmt">' + esc(u.amount) + "</span>" : "") +
      (mark && !C.matchItem(items, u.name) ? ' <span class="warn">⚠️ 食材に無い</span>' : "") + "</li>").join("") + "</ul>";
  }
  /** レシピの中身（題の下）。mark は、いまの食材に無い物に印を付けるか。head が false なら、時間・人数・ひとことは出さない（一覧の札に出ているので）。 */
  function recipeBody(r, mark, head) {
    const meta = [r.minutes ? "⏱ 約 " + r.minutes + " 分" : "", r.servings ? "🍽 " + r.servings + " 人分" : ""].filter(Boolean).join("　");
    return (head === false ? "" : (meta ? '<p class="meta">' + esc(meta) + "</p>" : "") + (r.summary ? '<p class="sum">' + esc(r.summary) + "</p>" : "")) +
      (r.uses.length ? "<h4>使う食材</h4>" + listHtml(r.uses, mark) : "") +
      (r.extra.length ? "<h4>買い足す物・調味料</h4>" + listHtml(r.extra, false) : "") +
      '<h4>作り方</h4><ol class="steps">' + r.steps.map((s) => "<li>" + esc(s) + "</li>").join("") + "</ol>" +
      (r.tips ? '<p class="tips">💡 ' + esc(r.tips) + "</p>" : "");
  }
  const ratingOptions = (on) => [[0, "付けない"], [5, "★★★★★ とてもよい"], [4, "★★★★☆ よい"], [3, "★★★☆☆ ふつう"], [2, "★★☆☆☆ いまひとつ"], [1, "★☆☆☆☆ もう作らない"]]
    .map(([v, t]) => '<option value="' + v + '"' + (v === on ? " selected" : "") + ">" + esc(t) + "</option>").join("");
  /** 記録の欄（レシピのカードの中）。使い切った食材にチェックを付けると、食材から消す（調味料ははじめは外しておく）。 */
  function cookFormHtml(r, key) {
    const used = C.matchUses(items, r);
    return '<div class="cookForm"><h4>🍽️ 作った記録</h4>' +
      '<label>作った日 <input type="date" data-f="date" value="' + esc(today()) + '" aria-label="作った日"></label>' +
      '<label>評価 <select data-f="rating" aria-label="評価">' + ratingOptions(0) + "</select></label>" +
      '<label>メモ（味・変えた所・次はこうする） <textarea data-f="memo" rows="3" maxlength="1000" aria-label="メモ"></textarea></label>' +
      (used.length ? "<p class=\"note\">使い切った食材にチェックを付けると、🥕 食材から消します。</p><ul class=\"pendList\">" + used.map((x) =>
        '<li><label class="check"><input type="checkbox" data-use="' + esc(x.id) + '"' + (x.cat === "season" ? "" : " checked") + "> <span>" + esc(C.catIcon(x.cat) + " " + x.name) +
        (x.amount ? "（" + esc(x.amount) + "）" : "") + "</span></label></li>").join("") + "</ul>" : "") +
      '<p class="error" data-f="err" role="alert"></p>' +
      '<div class="row"><button type="button" class="primary" data-save="' + esc(key) + '">記録する</button><button type="button" data-cancel="' + esc(key) + '">やめる</button></div></div>';
  }
  /** 鍵からレシピを探す。"n" + 番号 = レシピの一覧（前に考えてもらった物）、"h" + id = 過去のレシピ。返すのは { key, recipe, model, date } か null。 */
  function entryOf(key) {
    key = String(key || "");
    if (key[0] === "n" && last) { const r = last.recipes[+key.slice(1)]; return r ? { key, recipe: r, model: last.model, date: last.date } : null; }
    if (key[0] === "h") { const h = history.find((x) => x.id === key.slice(1)); return h ? { key, recipe: h.recipe, model: h.model, date: h.date } : null; }
    return null;
  }
  /** レシピの一覧の札（Issue #135）。題・ひとこと・時間（過去のレシピは考えてもらった日も）だけを出し、押すと詳しい中身を開く。 */
  function entryHtml(e, withDate) {
    const r = e.recipe, open = ui.open === e.key, n = C.timesCooked(records, r.title);
    const meta = [withDate && e.date ? "🗓️ " + C.dateLabel(e.date) : "", r.minutes ? "⏱ 約 " + r.minutes + " 分" : "", n ? "📖 " + n + " 回 作った" : ""].filter(Boolean).join("　");
    const btns = '<div class="row cardBtns"><button type="button" class="primary" data-cook="' + esc(e.key) + '">🍽️ 作った（記録する）</button>' +
      '<button type="button" data-copy="' + esc(e.key) + '">📋 コピー</button>' +
      (e.key[0] === "h" ? '<button type="button" class="danger" data-hdel="' + esc(e.key) + '" aria-label="この過去のレシピを消す">🗑️</button>' : "") + "</div>";
    return '<li class="card rCard' + (open ? " open" : "") + '"><div class="rHead" role="button" tabindex="0" data-open="' + esc(e.key) + '" aria-expanded="' + open + '">' +
      "<h3>" + esc(r.title) + "</h3>" + (r.summary ? '<p class="sum">' + esc(r.summary) + "</p>" : "") + (meta ? '<p class="meta">' + esc(meta) + "</p>" : "") +
      '<span class="more" aria-hidden="true">' + (open ? "▲ とじる" : "▼ 詳しく見る") + "</span></div>" +
      (open ? '<div class="rBody">' + (r.servings ? '<p class="meta">🍽 ' + r.servings + " 人分</p>" : "") + recipeBody(r, true, false) + (ui.cook === e.key ? cookFormHtml(r, e.key) : btns) + "</div>" : "") + "</li>";
  }
  function renderPicks() {
    $("pickChips").innerHTML = C.sortItems(items).map((x) =>
      '<button type="button" class="chip' + (ui.picked.has(x.id) ? " on" : "") + '" data-pick="' + esc(x.id) + '" aria-pressed="' + ui.picked.has(x.id) + '">' +
      esc((ui.picked.has(x.id) ? "★ " : "") + x.name) + "</button>").join("");
  }
  /** レシピの一覧（Issue #135）。前に考えてもらったレシピを、題とひとことだけで並べる。
   *  日付が変わった・食材（の名前）が変わったら、一覧からしまう（🗂️ 過去のレシピには残る。勝手に考え直しはしない＝何も送らない）。 */
  function renderRecipeList() {
    const stale = C.lastStale(last, items, today());
    if (!last || stale) {
      $("recipeList").innerHTML = "";
      $("recipeNote").textContent = !last ? "" : (stale === "date" ? "🗓️ 日付が変わったので" : "🥕 食材が変わったので") +
        "、前に考えてもらったレシピは一覧からしまいました（🗂️ 過去のレシピ にあります）。「🍳 レシピを考えてもらう」で、いまの食材から考え直せます。";
      return;
    }
    $("recipeList").innerHTML = last.recipes.map((r, i) => entryHtml({ key: "n" + i, recipe: r, model: last.model, date: last.date }, false)).join("");
    $("recipeNote").textContent = (last.note ? "🤖 " + last.note + "　" : "") + C.localTime(last.at) + " に考えてもらいました" + (last.model ? "（🤖 " + last.model + "）" : "") +
      "。押すと作り方が出ます。AI のレシピは、量・火加減・時間がまちがっていることがあります。肉・魚・卵は中まで火を通し、アレルギーのある物は自分で確かめてください。";
  }
  /** 過去のレシピ（Issue #135）。探す・並べ替える。 */
  function renderHistory() {
    $("histSort").innerHTML = C.HIST_SORTS.map((s) => '<option value="' + s[0] + '">' + esc(s[1]) + "</option>").join("");
    $("histSort").value = ui.hsort;
    $("histSum").textContent = history.length
      ? "これまでに考えてもらったレシピ " + history.length + " 個（" + C.MAX_HISTORY + " 個まで。超えると古いものから落とします）。押すと作り方が出ます。"
      : "まだありません。🍳 レシピで「🍳 レシピを考えてもらう」を押すと、考えてもらったレシピがここに全部残ります。";
    const list = C.sortHistory(C.searchHistory(history, ui.hq), ui.hsort, records);
    $("histList").innerHTML = list.map((h) => entryHtml({ key: "h" + h.id, recipe: h.recipe, model: h.model, date: h.date }, true)).join("") ||
      (history.length ? '<li class="note">当てはまるレシピはありません</li>' : "");
  }
  $("histQ").addEventListener("input", () => { ui.hq = $("histQ").value; renderHistory(); });
  $("histSort").addEventListener("change", () => { ui.hsort = $("histSort").value; renderHistory(); });
  /** レシピの上の所（キーの知らせ・頼むボタン・食材の数・★ の札）だけを描く。記録の欄に書きかけの字を消さない。 */
  function renderRecipeHead() {
    $("keyHint").hidden = !!settings.apiKey;
    // 食材が無くても、食材を書く欄に何か書いてあれば押せる（押したときに食材に入れてから頼む）
    $("recipeGo").disabled = busy || (!items.length && !$("quickIn").value.trim());
    $("pickHint").textContent = items.length
      ? "いまの食材 " + items.length + " 個から考えます。先に使いたい食材があれば、押して ★ を付けてください。"
      : "食材がまだありません。上の欄に、いまある食材を書くか、📷 で写真から読んでください。";
    $("qPhotoBtn").classList.toggle("off", busy);
    $("qPhotoIn").disabled = busy;
    renderPicks();
    renderUndo();
  }
  /** 食材を書く欄（レシピ）に書いた食材を、🥕 食材に入れる（Issue #134）。入れた食材には ★（先に使いたい）を付ける。
   *  API キーがあれば AI が読み分ける（Issue #135 の返事。readTyped）。キーが無いときは、この端末で読む。
   *  返すのは addItems の結果。何も書いていなければ null、書いてあるのに食材を読み取れなければ false（欄の字は残す）。 */
  async function addQuick() {
    const text = $("quickIn").value;
    if (!text.trim()) return null;
    try {
      const got = await readTyped(text, $("quickMsg"));
      if (!got.list.length) {
        $("quickMsg").textContent = "";
        $("recipeErr").textContent = (got.warn || "書いた文から食材を読み取れませんでした") + "。食材の名前を書いてください";
        return false;
      }
      const a = await addRead(got.list, "recipes", true);
      $("quickIn").value = "";
      $("quickMsg").textContent = (got.how === "ai" ? "🤖 " : "🥕 ") + "食材に入れました（" + addedText(a.r) + "）" + a.names + (got.note ? "　🤖 " + got.note : "") + (got.warn ? "　⚠️ " + got.warn : "");
      return a.r;
    } finally {
      // 「⚠️ 食材に無い」の印と、食材が変わったら一覧をしまうのを、今の食材に合わせる（記録の欄に書きかけなら描き直さない）
      afterItems();
    }
  }
  async function quickAddClick() {
    if (busy) return;
    $("recipeErr").textContent = "";
    try {
      if ((await addQuick()) === null) $("recipeErr").textContent = "食材の名前を書いてください（例: たまご 6 個、牛乳、にんじん 2 本）";
    } catch (e) { $("recipeErr").textContent = "食材を残せませんでした: " + ((e && e.message) || e); }
  }
  // 「＋ 足す」のボタンは 📷 に替えた（Issue #135 の返事）。書いた食材は Enter と「🍳 レシピを考えてもらう」で入る
  $("quickIn").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); quickAddClick(); } });
  $("quickIn").addEventListener("input", () => { $("recipeGo").disabled = busy || (!items.length && !$("quickIn").value.trim()); });
  function renderRecipes() {
    renderRecipeHead();
    $("servPick").innerHTML = C.SERVINGS.map((n) => '<option value="' + n + '">' + n + " 人分</option>").join("");
    $("servPick").value = String(C.validServings(settings.servings));
    $("timePick").innerHTML = C.TIMES.map((t) => '<option value="' + t[0] + '">' + esc(t[1]) + "</option>").join("");
    $("timePick").value = String(C.validMinutes(settings.minutes));
    $("buyPick").innerHTML = C.BUYS.map((b) => '<option value="' + b[0] + '">' + esc(b[1]) + "</option>").join("");
    $("buyPick").value = C.validBuy(settings.buy);
    renderRecipeList();
  }
  $("pickChips").addEventListener("click", (e) => {
    const b = e.target.closest("[data-pick]");
    if (!b) return;
    if (ui.picked.has(b.dataset.pick)) ui.picked.delete(b.dataset.pick); else ui.picked.add(b.dataset.pick);
    renderPicks();   // 記録の欄に書きかけの字を消さないよう、札だけを描き直す
  });
  $("servPick").addEventListener("change", async () => { settings.servings = C.validServings($("servPick").value); await saveSettings().catch(() => {}); });
  $("timePick").addEventListener("change", async () => { settings.minutes = C.validMinutes($("timePick").value); await saveSettings().catch(() => {}); });
  $("buyPick").addEventListener("change", async () => { settings.buy = C.validBuy($("buyPick").value); await saveSettings().catch(() => {}); });
  $("recipeGo").addEventListener("click", async () => {
    if (busy) return;
    $("recipeErr").textContent = "";
    // 食材を書く欄に書いてあれば、先に 🥕 食材に入れる（キーが無くても入れる。Issue #134）
    // キーがあれば AI が読み分けてから（Issue #135 の返事）。読み取れなかったら、レシピは頼まずに止める
    try { if ((await addQuick()) === false) return; } catch (e) { $("recipeErr").textContent = "食材を残せませんでした: " + ((e && e.message) || e); return; }
    if (!items.length) { $("recipeErr").textContent = "食材がまだありません。上の欄に、いまある食材を書いてください"; return; }
    if (!settings.apiKey) { $("recipeErr").textContent = "🔑 先に ⚙️ 設定で API キーを入れてください（書いた食材は 🥕 食材に入っています）"; return; }
    let text;
    try {
      text = C.recipeText({ items, today: today(), servings: settings.servings, minutes: settings.minutes, buy: settings.buy, basics: settings.basics,
        wish: $("wish").value, avoid: settings.avoid, picked: [...ui.picked], recent: C.recentTitles(records), liked: C.likedTitles(records) });
    } catch (e) { $("recipeErr").textContent = (e && e.message) || String(e); return; }
    busy = true;
    $("recipeGo").disabled = true;
    const stop = waiting($("recipeMsg"), "🍳 レシピを考えています…（30 秒ほどかかることがあります）");
    try {
      const got = C.parseRecipes(await callAi({ system: C.RECIPE_SYSTEM, maxTokens: C.MAX_TOKENS_RECIPES, messages: [{ role: "user", content: text }] }));
      const at = Date.now();
      // 考えた日と、そのときの食材の名前を持たせる（どちらかが変わったら一覧からしまう。Issue #135）
      last = { at, model: settings.model, recipes: got.recipes, note: got.note, date: C.localDate(at), sig: C.itemsSig(items) };
      history = C.addHistory(history, C.makeHistory(got.recipes, at, settings.model));
      ui.cook = null;
      ui.open = null;
      await put("kv", last, "last").catch(() => {});
      await put("kv", history, "history").catch(() => {});
      stop();
      $("recipeMsg").textContent = "✅ レシピを " + got.recipes.length + " つ 考えました";
    } catch (e) {
      stop();
      $("recipeMsg").textContent = "";
      $("recipeErr").textContent = "考えてもらえませんでした: " + ((e && e.message) || e);
    } finally {
      busy = false;
      if (ui.tab === "recipes") renderRecipes(); else render();
    }
  });
  async function copyText(text, msg) {
    try { await navigator.clipboard.writeText(text); msg.textContent = "📋 コピーしました"; }
    catch (e) { msg.textContent = "コピーできませんでした（ブラウザが許していません）"; }
  }
  // レシピの一覧と過去のレシピの札: 押すと開く・とじる。開いた中で 作った・コピー・（過去のレシピは）消す
  function renderCards() { if (ui.tab === "history") renderHistory(); else renderRecipeList(); }
  async function onCards(e, msg) {
    const b = e.target.closest("button, [data-open]");
    if (!b) return;
    if (b.dataset.open !== undefined) {
      ui.open = ui.open === b.dataset.open ? null : b.dataset.open;
      if (ui.cook !== ui.open) ui.cook = null;
      renderCards();
      return;
    }
    const key = b.dataset.copy || b.dataset.cook || b.dataset.cancel || b.dataset.save || b.dataset.hdel;
    const en = entryOf(key);
    if (!en) return;
    if (b.dataset.copy !== undefined) { await copyText(C.recipePlain(en.recipe), msg); return; }
    if (b.dataset.cook !== undefined) { ui.cook = key; renderCards(); return; }
    if (b.dataset.cancel !== undefined) { ui.cook = null; renderCards(); return; }
    if (b.dataset.hdel !== undefined) {
      if (!confirm("「" + en.recipe.title + "」（" + en.date + "）を過去のレシピから消しますか？（作った記録は残ります）")) return;
      history = history.filter((h) => "h" + h.id !== key);
      if (ui.open === key) ui.open = null;
      await put("kv", history, "history").catch(() => {});
      msg.textContent = "🗑️ 消しました";
      renderCards();
      return;
    }
    if (b.dataset.save === undefined) return;
    const card = b.closest("li");
    if (!card) return;
    const f = (k) => card.querySelector('[data-f="' + k + '"]');
    const r = en.recipe;
    const rec = C.makeRecord({ date: f("date").value, title: r.title, rating: f("rating").value, memo: f("memo").value, recipe: r, at: Date.now(), model: en.model, from: "ai" });
    if (!rec) { f("err").textContent = "作った日を入れてください"; return; }
    const gone = [...card.querySelectorAll("[data-use]")].filter((c) => c.checked).map((c) => c.dataset.use);
    await keepRecord(rec);
    for (const id of gone) { ui.picked.delete(id); await del("items", id); }
    items = items.filter((x) => !gone.includes(x.id));
    ui.cook = null;
    msg.textContent = "📖 記録しました" + (gone.length ? "（使い切った食材 " + gone.length + " 個を消しました）" : "");
    if (ui.tab === "recipes") renderRecipes(); else renderCards();
  }
  // 札の頭は role="button"。Enter・空白でも開く
  function onCardKey(e) {
    const h = e.target.closest && e.target.closest("[data-open]");
    if (h && e.target === h && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); h.click(); }
  }
  $("recipeList").addEventListener("click", (e) => onCards(e, $("recipeMsg")));
  $("histList").addEventListener("click", (e) => onCards(e, $("histMsg")));
  $("recipeList").addEventListener("keydown", onCardKey);
  $("histList").addEventListener("keydown", onCardKey);

  // ---- 記録 ----
  /** 記録を足す・直して、この端末に置く（上限で落ちた古い記録は消す）。 */
  async function keepRecord(rec) {
    const before = records;
    const i = records.findIndex((r) => r.id === rec.id);
    records = C.trimRecords(i >= 0 ? records.map((r) => (r.id === rec.id ? rec : r)) : records.concat([rec]));
    await put("records", rec);
    for (const r of before) if (!records.some((x) => x.id === r.id)) await del("records", r.id);
  }
  function recordHtml(r) {
    const n = C.timesCooked(records, r.title);
    return '<li class="card"><p class="meta"><span class="when">' + esc(C.dateLabel(r.date)) + "</span>" + (r.rating ? ' <span class="stars" aria-label="評価 ' + r.rating + '">' + C.stars(r.rating) + "</span>" : "") +
      (n > 1 ? " <span>" + n + " 回 作った料理</span>" : "") + "</p><h3>" + esc(r.title) + "</h3>" +
      (r.memo ? '<p class="sum">' + esc(r.memo) + "</p>" : "") +
      (r.recipe ? '<details class="recipeMore"><summary>🍳 レシピを見る</summary>' + recipeBody(r.recipe, false) + "</details>" : "") +
      '<div class="row cardBtns"><button type="button" data-act="again" data-rec="' + esc(r.id) + '">🔁 また作った</button>' +
      (r.recipe ? '<button type="button" data-act="copy" data-rec="' + esc(r.id) + '">📋 コピー</button>' : "") +
      '<button type="button" data-act="edit" data-rec="' + esc(r.id) + '">✏️ 直す</button>' +
      '<button type="button" class="danger" data-act="del" data-rec="' + esc(r.id) + '" aria-label="この記録を消す">🗑️</button></div></li>';
  }
  function renderLog() {
    const st = C.recordStats(records, today());
    $("logSum").textContent = records.length ? "作った記録 " + st.total + " 個（今月 " + st.month + " 個）"
      : "まだ記録がありません。🍳 レシピで「🍽️ 作った」を押すか、「＋ 手で足す」で足すと、ここに並びます。";
    const list = C.sortRecords(C.searchRecords(records, ui.q));
    $("logList").innerHTML = list.map(recordHtml).join("") || (records.length ? '<li class="note">当てはまる記録はありません</li>' : "");
    $("logForm").hidden = !ui.recForm;
  }
  $("logQ").addEventListener("input", () => { ui.q = $("logQ").value; renderLog(); });
  function fillRecForm(r) {
    $("logFormHead").textContent = r ? "✏️ 記録を直す" : "＋ 記録を足す";
    $("lTitle").value = r ? r.title : "";
    $("lDate").value = r ? r.date : today();
    $("lRating").innerHTML = ratingOptions(r ? r.rating : 0);
    $("lMemo").value = r ? r.memo : "";
    $("logFormErr").textContent = "";
    $("logForm").hidden = false;
  }
  $("logAdd").addEventListener("click", () => { ui.editRec = null; ui.recForm = true; fillRecForm(null); $("lTitle").focus(); });
  $("lCancel").addEventListener("click", () => { ui.editRec = null; ui.recForm = false; $("logForm").hidden = true; });
  $("lSave").addEventListener("click", async () => {
    const old = ui.editRec ? records.find((r) => r.id === ui.editRec) : null;
    const v = { date: $("lDate").value, title: $("lTitle").value, rating: $("lRating").value, memo: $("lMemo").value, recipe: old ? old.recipe : null };
    if (!C.oneLine(v.title, 60)) { $("logFormErr").textContent = "料理の名前を書いてください"; return; }
    const n = C.normRecord(v);
    if (!n) { $("logFormErr").textContent = "作った日を入れてください"; return; }
    const now = Date.now();
    const rec = old ? Object.assign({}, old, n, { updatedAt: now }) : C.makeRecord(Object.assign(v, { at: now, from: "hand" }));
    await keepRecord(rec);
    ui.editRec = null;
    ui.recForm = false;
    $("logMsg").textContent = old ? "✏️ 直しました" : "📖 記録しました";
    renderLog();
  });
  $("logList").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-rec]");
    if (!b) return;
    const r = records.find((x) => x.id === b.dataset.rec);
    if (!r) return;
    if (b.dataset.act === "copy") { await copyText(C.recipePlain(r.recipe), $("logMsg")); return; }
    if (b.dataset.act === "edit") {
      ui.editRec = r.id;
      ui.recForm = true;
      fillRecForm(r);
      $("logForm").scrollIntoView({ block: "start" });
      $("lTitle").focus();
      return;
    }
    if (b.dataset.act === "del") {
      if (!confirm("「" + r.title + "」（" + r.date + "）の記録を消しますか？")) return;
      records = records.filter((x) => x.id !== r.id);
      await del("records", r.id);
      if (ui.editRec === r.id) { ui.editRec = null; ui.recForm = false; }
      $("logMsg").textContent = "🗑️ 消しました";
    } else if (b.dataset.act === "again") {
      const rec = C.makeRecord({ date: today(), title: r.title, recipe: r.recipe, at: Date.now(), model: r.model, from: r.from || "hand" });
      if (rec) { await keepRecord(rec); $("logMsg").textContent = "🔁 今日の記録を足しました（評価とメモは ✏️ 直す で入れられます）"; }
    }
    renderLog();
  });

  // ファイルにする。共有できる端末（iPhone など）は共有の画面を出し、できなければダウンロード
  async function saveFile(text, name, type, msg) {
    try {
      const file = new File([text], name, { type });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: name }); msg.textContent = "📤 共有の画面を出しました"; return; }
        catch (e) { if (e && e.name === "AbortError") { msg.textContent = "やめました"; return; } }
      }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(file);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
      msg.textContent = "📥 " + name + " を保存しました";
    } catch (e) {
      msg.textContent = "書き出せませんでした: " + ((e && e.message) || e);
    }
  }

  // ---- 設定 ----
  function renderSettings() {
    $("apiKey").value = settings.apiKey ? "••••••••" + settings.apiKey.slice(-4) : "";
    const known = C.MODELS.some((m) => m[0] === settings.model);
    $("model").innerHTML = C.MODELS.map((m) => '<option value="' + m[0] + '">' + esc(m[1]) + "</option>").join("") + '<option value="__other">その他（名前を書く）</option>';
    $("model").value = known ? settings.model : "__other";
    $("modelOther").hidden = known;
    if (!known) $("modelOther").value = settings.model;
    $("avoid").value = settings.avoid;
    $("basics").checked = settings.basics !== false;
    $("basicsNote").textContent = "外すと、🥕 食材に書いてある調味料だけを使うレシピを頼みます。基本の調味料: " + C.BASICS;
    $("spendNow").textContent = C.usd(spend.usd) + "（" + spend.calls + " 回。返事に付く使ったトークン数から、この端末で数えた概算。本当の請求は Anthropic の Console で）";
    $("dataNow").textContent = "食材 " + items.length + " 個（" + C.MAX_ITEMS + " 個まで）・記録 " + records.length + " 個（" + C.MAX_RECORDS + " 個まで。超えると、作った日の古いものから落とします）";
    $("outJson").disabled = !items.length && !records.length;
    $("verNow").textContent = C.shortVersion(C.APP_VERSION);
  }
  async function saveSettings() { await put("kv", settings, "settings"); }
  $("saveKey").addEventListener("click", async () => {
    const v = $("apiKey").value.trim();
    if (v.startsWith("••••")) return;
    if (!C.validKey(v)) { alert("API キーの形が違います"); return; }
    settings.apiKey = v;
    await saveSettings();
    renderSettings();
  });
  $("clearKey").addEventListener("click", async () => {
    if (!confirm("API キーをこの端末から消しますか？")) return;
    settings.apiKey = "";
    await saveSettings();
    renderSettings();
  });
  $("apiKey").addEventListener("focus", () => { if ($("apiKey").value.startsWith("••••")) $("apiKey").value = ""; });
  $("model").addEventListener("change", async () => {
    const v = $("model").value;
    $("modelOther").hidden = v !== "__other";
    if (v !== "__other") { settings.model = v; await saveSettings(); }
    else $("modelOther").focus();
  });
  $("modelOther").addEventListener("change", async () => {
    const v = $("modelOther").value.trim();
    if (!C.validModel(v)) { alert("モデルの名前は、英数字と - . _ だけです"); return; }
    settings.model = v;
    await saveSettings();
  });
  $("avoid").addEventListener("change", async () => { settings.avoid = C.oneLine($("avoid").value, C.MAX_WISH); $("avoid").value = settings.avoid; await saveSettings(); });
  $("basics").addEventListener("change", async () => { settings.basics = $("basics").checked; await saveSettings(); });
  $("outJson").addEventListener("click", () => saveFile(C.dataJson(items, records), C.fileName("gohan_" + today(), "json"), "application/json", $("dataMsg")));
  $("inFile").addEventListener("change", async () => {
    const f = $("inFile").files && $("inFile").files[0];
    $("inFile").value = "";
    if (!f) return;
    if (f.size > C.IMPORT_MAX) { $("dataMsg").textContent = "⚠️ ファイルが大きすぎます（5 MB まで）"; return; }
    try {
      const imp = C.parseImport(await f.text());
      const mi = C.mergeById(items, imp.items), mr = C.mergeById(records, imp.records);
      const beforeItems = items, beforeRecs = records;
      items = mi.list.slice(0, C.MAX_ITEMS);
      records = C.trimRecords(mr.list);
      for (const id of mi.changed) { const x = items.find((i) => i.id === id); if (x) await put("items", x); }
      for (const id of mr.changed) { const r = records.find((x) => x.id === id); if (r) await put("records", r); }
      for (const x of beforeItems) if (!items.some((i) => i.id === x.id)) await del("items", x.id);
      for (const r of beforeRecs) if (!records.some((x) => x.id === r.id)) await del("records", r.id);
      $("dataMsg").textContent = "📥 読み込みました（食材: 足した " + mi.added + "・置き換えた " + mi.updated + "／記録: 足した " + mr.added + "・置き換えた " + mr.updated + "）";
    } catch (e) {
      $("dataMsg").textContent = "⚠️ 読み込めませんでした: " + ((e && e.message) || e);
    }
    renderSettings();
  });
  $("resetAll").addEventListener("click", async () => {
    if (!confirm("API キー・食材・記録・過去のレシピを、この端末から全部消します。よいですか？")) return;
    for (const s of STORES) mem[s].clear();
    try { (await db()).close(); } catch (e) { /* 開けていなければそのまま */ }
    await new Promise((resolve) => { const r = indexedDB.deleteDatabase(DB_NAME); r.onsuccess = r.onerror = r.onblocked = () => resolve(); });
    location.reload();
  });

  // ---- 最新か確かめる（しらせ番と同じ形）----
  const PAGE_FILES = ["./", "index.html", "core.js", "app.js", "style.css", "manifest.webmanifest", "icon.svg", "icon-maskable.svg"];
  $("checkVer").addEventListener("click", async () => {
    const msg = $("verMsg");
    if (location.protocol === "file:") { msg.textContent = "📁 ファイルから開いているので確かめられません"; return; }
    $("checkVer").disabled = true;
    msg.textContent = "🔄 確かめています…";
    try {
      const res = await fetch("sw.js?fresh=" + Date.now(), { cache: "no-store", credentials: "omit" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const latest = C.parseSwVersion(await res.text());
      if (!latest) throw new Error("バージョンを読めませんでした");
      if (latest === C.APP_VERSION) { msg.textContent = "✅ 最新です（" + C.shortVersion(latest) + "）"; return; }
      msg.textContent = "🆕 " + C.shortVersion(latest) + " があります。更新しています…";
      await Promise.all(PAGE_FILES.map((u) => fetch(u, { cache: "reload", credentials: "omit" }).catch(() => null)));
      const reg = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration().catch(() => null) : null;
      if (reg) await new Promise((resolve) => { navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }); setTimeout(resolve, 5000); reg.update().catch(resolve); });
      location.reload();
    } catch (e) {
      msg.textContent = "⚠️ 確かめられませんでした（" + ((e && e.message) || e) + "）";
    } finally {
      $("checkVer").disabled = false;
    }
  });

  // ---- iPhone のホーム画面のアイコン（icon.svg を 180px の PNG に描いて差し替える） ----
  function touchIcon() {
    const img = new Image();
    img.onload = () => {
      try {
        const cv = document.createElement("canvas");
        cv.width = cv.height = 180;
        const g = cv.getContext("2d");
        g.fillStyle = "#c92a2a";
        g.fillRect(0, 0, 180, 180);
        g.drawImage(img, -12, -12, 204, 204);   // 角の丸い地の外の余白を切って、四角いっぱいにする（角は iPhone が丸める）
        $("touchIcon").href = cv.toDataURL("image/png");
      } catch (e) { /* 描けなければ SVG のまま */ }
    };
    img.src = "icon.svg";
  }

  // ---- 新しい版を自分で見つける（しらせ番と同じ形）----
  // 開いたとき・表に戻ったときに自分の sw.js を見に行き（同じ住所だけ）、新しい Service Worker に入れ替わったら「更新」のボタンを出す。
  function showUpdateBar() {
    if (document.getElementById("updateBar")) return;
    const b = document.createElement("button");
    b.type = "button";
    b.id = "updateBar";
    b.className = "updateBar";
    b.textContent = "🆕 新しい版があります。押すと更新します";
    b.addEventListener("click", () => location.reload());
    document.body.appendChild(b);
  }
  function watchUpdate() {
    if (!("serviceWorker" in navigator) || location.protocol === "file:") return;
    const sw = navigator.serviceWorker;
    let had = !!sw.controller;   // はじめて入れたときの入れ替わりでは知らせない
    sw.addEventListener("controllerchange", () => { if (had) showUpdateBar(); had = true; });
    sw.register("sw.js").then((reg) => {
      const look = () => { if (document.visibilityState === "visible") reg.update().catch(() => {}); };
      document.addEventListener("visibilitychange", look);
      window.addEventListener("pageshow", look);
    }).catch(() => {});
  }

  // ---- はじめ（何も送らない）----
  async function start() {
    watchUpdate();
    touchIcon();
    const s = await get("kv", "settings").catch(() => null);
    if (s && typeof s === "object") settings = { apiKey: typeof s.apiKey === "string" ? s.apiKey : "", model: C.validModel(s.model) ? s.model : C.DEFAULT_MODEL,
      avoid: C.oneLine(s.avoid, C.MAX_WISH), basics: s.basics !== false, servings: C.validServings(s.servings), minutes: C.validMinutes(s.minutes), buy: C.validBuy(s.buy) };
    const sp = await get("kv", "spend").catch(() => null);
    if (sp && typeof sp === "object") spend = { usd: +sp.usd || 0, calls: +sp.calls || 0 };
    items = ((await all("items").catch(() => [])) || []).map(C.loadItem).filter(Boolean);
    records = ((await all("records").catch(() => [])) || []).map(C.loadRecord).filter(Boolean);
    last = C.loadLast(await get("kv", "last").catch(() => null));
    // 過去のレシピ（Issue #135）。まだ一度も置いていなければ（前の版から上げたとき）、前に考えてもらったレシピを入れておく
    const hv = await get("kv", "history").catch(() => null);
    history = C.loadHistory(hv);
    if (hv == null && last) { history = C.addHistory([], C.makeHistory(last.recipes, last.at, last.model)); await put("kv", history, "history").catch(() => {}); }
    // 開いたときは、いつも レシピ（食材が無くても、レシピの「食材を書く欄」から足せる。Issue #134）
    show("recipes");
  }
  start().catch((err) => { document.body.textContent = "起動できませんでした: " + err; });
})();
