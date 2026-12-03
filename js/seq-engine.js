/* Phanera – görgetésre lejátszott képsor-motor (image sequence scrubbing)

   Szerződés (ne változtasd – más agentek ebbe renderelnek):
     seq/<név>/f_0001.webp …            4 jegyű, 1-től számozott képkockák
     seq/<név>@m/f_0001.webp …          opcionális fél felbontású mobil készlet
     seq/manifest.json                  { "<név>": { "count": N, "w": W, "h": H, "ext": "webp",
                                                     "placeholder": true|false, "mobile": true? } }
   Ha egy névnek nincs bejegyzése, a vászonra rajzolt helykitöltő fut (placeholder.js).

   Memória (v4, 2026-10-29 – iPhone Safari / Messenger / LinkedIn webview tab-kill javítás):
   - SZIGORÚ dekódolt-kocka keret (bájtban): asztal 900 MB, mobil 170 MB, in-app webview 80 MB,
     nagyon kevés memória (deviceMemory ≤ 1 vagy ismételt összeomlás) → „still” mód: jelenetenként 1 kocka.
     A keret sosem lépi túl (a folyamatban lévő dekódolásokat is beszámítjuk).
   - csak a közeli képsor dekódol: látható = „forró” (ablak + ritka kulcskockák), a következő 1,5–3 képernyőn
     belül = „langyos” (belépő kocka + néhány + kulcskockák), a többi = „hideg”: minden kockája felszabadul
     (ImageBitmap.close(), referencia el), és a vászon háttértára 1×1-re zsugorodik.
   - a forró képsoron csúszó ablak az aktuális kocka körül (a görgetés irányába hosszabb) + minden K-adik kocka;
     ha nincs hely, a legkevésbé fontos kockát dobjuk el.
   - dekódolás a vászon tényleges pixelméretére (createImageBitmap resizeWidth/Height), DPR-plafon 2 (webview 1,5),
     a vászon háttértára pixelszámra is korlátos.
   - webview: minden 2. kocka (indexleképezéssel – a kockaszám és az időzítés változatlan).
   - a tömörített webp-ket (kockánként ~5–10 kB) memóriában tartjuk (plafonnal), így az újradekódolás nem megy a hálóra;
     tétlen időben a közeli képsorok tömörített kockái előre letöltődnek.
   - tartalék: createImageBitmap / fetch hibája esetén <img>.decode(); minden API try/catch mögött.
   - ismételt összeomlás-észlelés (sessionStorage): ha az előző betöltés nem jutott el a pagehide-ig, egy szinttel lejjebb lépünk.
   - teszteléshez: ?mem=desktop|mobile|webview|still  · statisztika: PhaneraSeq.stats()

   Gördülékenység (v5, 2026-11-06 – iOS / gyenge eszközök, „lite” mód: <html class="lite">, a fejléc állítja be):
   - a „@” a címben %40-ként megy: különben az éles szerver minden @m-kockát 307-tel irányít át (+1 körút kockánként);
   - dekódolás háttérszálon (Worker), ha lehet: a főszál nem akad meg; hiba esetén a régi főszálas út fut;
   - a vászon felbontása és a rajzolás minősége nem függ a lite módtól.

   v6 (2026-12-03 – lag minőségvesztés nélkül): két dekódoló Worker; a letöltés (P.net párhuzamos kérés, fontossági
   sorrendben) elválik a dekódolástól – dekódoló szálat csak a már letöltött kocka kap. A kirajzolt kép változatlan.

   v7 (2026-12-03 – hero-nyitány): opts.introFrames = N → az első N kocka sorban, minden más előtt töltődik
   (seq.introOn / seq.introPos, a page.js Intro állítja); a lejátszott és a kimaradt nyitány kockái felszabadulnak.
   Player.strict: a kért kocka helyett soha nem rajzol szomszédot (a nyitány alatt). */
(function () {
  'use strict';

  var ROOT = '/seq/';
  // Képkocka-verzió: újrarenderelés után emeld meg, különben a böngésző a régi kockákat adja a gyorsítótárból.
  var FRAME_REV = '202612032111';
  var MB = 1048576;
  var DEFAULT_COUNT = 120;

  function pad4(n) { return String(n).padStart(4, '0'); }
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function mq(q) { try { return !!(window.matchMedia && window.matchMedia(q).matches); } catch (e) { return false; } }

  /* ------------------------------------------------- eszköz-osztály és keret */
  var UA = (navigator && navigator.userAgent) || '';
  var MOBILE = mq('(max-width: 820px), (pointer: coarse) and (max-width: 1100px)');
  var IOS = /iPhone|iPad|iPod/.test(UA) || (/Macintosh/.test(UA) && (navigator.maxTouchPoints || 0) > 1);
  var INAPP = /FBAN|FBAV|FB_IAB|FBIOS|FB4A|Messenger|LinkedInApp|Instagram|Line\/|MicroMessenger|Snapchat|musical_ly|BytedanceWebview|TikTok/i.test(UA) ||
              /Android.*; wv\)/.test(UA);
  var DM = 0; try { DM = +navigator.deviceMemory || 0; } catch (e) {}

  /* összeomlás-hurok észlelése: ha az előző betöltés nem ért el a pagehide-ig, a tab meghalt (iOS jetsam) */
  var CRASHES = 0;
  (function () {
    var ss = null, K = 'phanera-run';
    try { ss = window.sessionStorage; } catch (e) { return; }
    if (!ss) return;
    try {
      var v = JSON.parse(ss.getItem(K) || 'null');
      CRASHES = v && v.open ? (v.n || 0) + 1 : 0;
      var put = function (open) { try { ss.setItem(K, JSON.stringify({ open: open, n: CRASHES, t: Date.now() })); } catch (e) {} };
      put(true);
      window.addEventListener('pagehide', function () { put(false); });
      window.addEventListener('pageshow', function (e) { if (e && e.persisted) put(true); });
    } catch (e) {}
  })();

  var TIERS = ['desktop', 'mobile', 'webview', 'still'];
  var TIER = (function () {
    var m = /[?&]mem=(desktop|mobile|webview|still|static)\b/.exec(location.search);
    if (m) return m[1] === 'static' ? 'still' : m[1];
    var t;
    if (DM && DM <= 1) t = 'still';
    else if (INAPP || (DM && DM <= 2)) t = 'webview';
    else if (MOBILE || IOS) t = 'mobile';
    else t = 'desktop';
    var k = Math.min(TIERS.length - 1, TIERS.indexOf(t) + Math.min(CRASHES, 2));
    return TIERS[k];
  })();
  var P = {
    //        keret (dekódolt bájt)                           DPR   vászon max px  párh.  ritkítás  langyos (vh)  tömörített gyorsítótár        dekódoló szálak, párhuzamos letöltés
    desktop: { budget: (DM && DM <= 4 ? 480 : 900) * MB,       dpr: 2,   maxPx: 4.2e6, par: 6, sub: 1, warm: 3,   blobCap: 40 * MB, rq: 'high',   workers: 2, net: 12 },
    mobile:  { budget: (DM && DM <= 3 ? 120 : 170) * MB,       dpr: 2,   maxPx: 2.4e6, par: 6, sub: 1, warm: 2.5, blobCap: 24 * MB, rq: 'medium', workers: 2, net: 12 },
    webview: { budget: 80 * MB,                                dpr: 1.5, maxPx: 1.2e6, par: 2, sub: 2, warm: 1.5, blobCap: 12 * MB, rq: 'medium', workers: 1, net: 3 },
    still:   { budget: 40 * MB,                                dpr: 1.5, maxPx: 1.2e6, par: 2, sub: 1, warm: 1.5, blobCap: 2 * MB,  rq: 'medium', workers: 1, net: 2, still: true }
  }[TIER];

  var HAS_CIB = typeof window.createImageBitmap === 'function';
  var FETCH_OK = typeof window.fetch === 'function' && typeof window.Blob === 'function';
  var cibFails = 0, fetchFails = 0;
  var GIF1 = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';

  /* első kocka, utolsó, aztán felező lépésközök: 64, 32, 16, 8, 4, 2, 1 */
  function keyOrder(count, first) {
    var seen = new Uint8Array(count), out = [];
    function add(i) { if (i >= 0 && i < count && !seen[i]) { seen[i] = 1; out.push(i); } }
    add(first || 0); add(0); add(count - 1);
    var s = 1; while (s * 2 < count) s *= 2;
    for (; s >= 1; s = s >> 1) for (var i = 0; i < count; i += s) add(i);
    return out;
  }

  function dispose(img) {
    if (!img) return;
    try {
      if (img.close) img.close();
      else { img.onload = img.onerror = null; img.src = GIF1; }
    } catch (e) {}
  }
  function imgBytes(img) {
    var w = img.naturalWidth || img.width || 0, h = img.naturalHeight || img.height || 0;
    return Math.max(1, w * h * 4);
  }

  /* A mobil készlet kétféleképpen adható meg (mindkettőt elfogadjuk):
       a) "<név>": { …, "mobile": true }  → seq/<név>@m/, ugyanaz a képarány, fél felbontás
       b) külön "<név>@m": { count, w, h, … } bejegyzés → saját méret/képarány (pl. álló 720×1000) */
  function Sequence(name, entry, opts) {
    this.name = name;
    var mEntry = opts.mobileEntry;
    this.separateMobile = false;
    if (MOBILE && entry && entry.count > 0 && mEntry && mEntry.count > 0) {
      entry = mEntry; this.separateMobile = true;
    }
    this.entry = entry || null;
    this.procedural = !entry || !(entry.count > 0);
    this.placeholder = this.procedural || entry.placeholder !== false;
    this.count = this.procedural ? (opts.fallbackCount || DEFAULT_COUNT) : entry.count;
    this.fw = this.procedural ? 1920 : (entry.w || 1920);
    this.fh = this.procedural ? 1080 : (entry.h || 1080);
    this.ext = (entry && entry.ext) || 'webp';
    this.useMobileSet = this.separateMobile || (!this.procedural && MOBILE && entry.mobile === true);
    this.dir = name + (this.useMobileSet ? '@m' : '');
    this.base = ROOT + encodeURIComponent(this.dir) + '/f_';   // a nyers „@” az élesben 307-es átirányítás lenne kockánként
    var n = this.count;
    this.frames = new Array(n);
    this.state = new Uint8Array(n);        // 0 nincs · 1 tölt · 2 kész · 3 hiba
    this.bytes = new Float64Array(n);      // a dekódolt kocka tényleges mérete
    this.blobs = new Array(n);             // tömörített webp (kicsi)
    this.pending = new Array(n);           // folyamatban lévő letöltés (Promise)
    this.loaded = 0;
    this.onload = null;
    this.onmode = null;
    this.staticIdx = Math.round(clamp(opts.staticP == null ? 1 : opts.staticP, 0, 1) * (n - 1));
    this.still = !!(P.still || opts.staticOnly);
    this.sub = this.still ? 1 : P.sub;
    this.order = this.procedural ? [] : keyOrder(n, opts.firstIndex || 0);
    // v7: időzített nyitány (page.js Intro, data-intro="N mp"): az első N kocka sorban, mindennél előbb jön;
    // lejátszás közben a lejátszófej (introPos) előtti kockák kellenek, utána (vagy ha kimarad) egyik sem.
    this.introN = this.procedural || this.still ? 0 : Math.min(n, opts.introFrames | 0);
    this.introOn = this.introN > 0; this.introPos = 0;
    if (this.introN) {
      var io = [], seenI = {};
      for (var q = 0; q < this.introN; q++) { io.push(q); seenI[q] = 1; }
      this.order = io.concat(this.order.filter(function (x) { return !seenI[x]; }));
    }
    this.pf = 0;                           // tétlen előtöltés mutatója az order-ben
    // nézet-állapot (a page.js állítja): előjeles távolság képernyőben (+ lent, − fent), látható-e, görgetési irány
    this.dist = 1e9; this.visible = false; this.scrollDir = 1;
    this.mode = 0;                         // 0 hideg · 1 langyos · 2 forró
    this.cur = -1;                         // a legutóbb kért kocka (forró képsoron)
    this.K = 16;                           // kulcskocka-lépésköz
    this.resize = null;                    // createImageBitmap kicsinyítés a vászon méretére
    this.costSeen = 0;                     // az utolsó dekódolt kocka tényleges bájtmérete
    this.priority = 1e9;                   // (régi API, kompatibilitás)
  }
  Sequence.prototype.url = function (i) {
    return this.base + pad4(i + 1) + '.' + this.ext + '?v=' + FRAME_REV;
  };
  /* ritkított készlet: csak ezek a kockák töltődnek be (az utolsó mindig) */
  Sequence.prototype.allowed = function (i) {
    if (this.still) return i === this.staticIdx;
    return this.sub <= 1 || i % this.sub === 0 || i === this.count - 1;
  };
  /* indexleképezés: a kért kocka → a készlet legközelebbi tagja (az időzítés változatlan) */
  Sequence.prototype.canon = function (i) {
    if (this.still) return this.staticIdx;
    if (this.sub <= 1) return i;
    var last = this.count - 1, j = Math.round(i / this.sub) * this.sub;
    if (j > last || last - i < Math.abs(i - j)) j = last;
    return clamp(j, 0, last);
  };
  Sequence.prototype.estCost = function () {
    if (this.costSeen) return this.costSeen;               // a ténylegesen dekódolt méret (pl. ha a resize nem működött)
    var r = this.resize;
    return (r ? r.resizeWidth * r.resizeHeight : this.fw * this.fh) * 4;
  };
  Sequence.prototype.updateK = function () {
    var fb = P.budget / Math.max(1, this.estCost());          // ennyi kocka férne a keretbe
    var nk = clamp(Math.round(fb * .3), 4, 24);
    var k = Math.max(this.sub, Math.ceil(this.count / nk));
    if (this.sub > 1) k = Math.ceil(k / this.sub) * this.sub;
    this.K = k;
  };
  Sequence.prototype.setView = function (dist, visible, scrollDir) {
    this.dist = dist; this.visible = visible; this.scrollDir = scrollDir || 1;
    this.priority = Math.abs(dist);
    var m = this.procedural ? 0 : visible ? 2 : Math.abs(dist) <= P.warm ? 1 : 0;
    if (m !== this.mode) {
      var was = this.mode; this.mode = m;
      if (m > 0 && was === 0) { for (var i = 0; i < this.count; i++) if (this.state[i] === 3) this.state[i] = 0; }
      if (m === 0) this.cur = -1;
      if (this.onmode) { try { this.onmode(m, was); } catch (e) {} }
    }
  };
  /* régi API (page.js korábbi változata hívta) */
  Sequence.prototype.setFar = function () {};
  /* mennyire kell ez a kocka most (kisebb = fontosabb; Infinity = egyáltalán nem) */
  Sequence.prototype.score = function (i) {
    if (this.mode === 0 || !this.allowed(i)) return Infinity;
    if (this.still) return this.mode === 2 ? 0 : 1 + Math.abs(this.dist);
    // v7: a nyitány kockái (az utolsó, ahonnan a görgetés folytatja, rendes kocka): sorban, minden más előtt
    if (i < this.introN - 1) return this.introOn && i >= this.introPos ? (i - this.introPos) * .02 : Infinity;
    var n = this.count, c, base, dir, lim;
    if (this.mode === 2) {
      c = this.cur >= 0 ? this.cur : (this.dist < 0 ? n - 1 : 0);
      base = 0; dir = this.scrollDir; lim = n;
    } else {
      c = this.dist < 0 ? n - 1 : 0;              // ahol belépünk: fentről az elején, lentről a végén
      base = 10 + Math.abs(this.dist) * 6; dir = this.dist < 0 ? -1 : 1; lim = 8 * this.sub;
    }
    var d = i - c, ad = d < 0 ? -d : d;
    var lin = (d * dir >= 0 ? ad : ad * 1.6) / this.sub;
    if (ad > lim) lin = Infinity;
    if (i % this.K === 0 || i === n - 1) lin = Math.min(lin, 3 + 10 * ad / n);
    return base + lin;
  };
  Sequence.prototype.nearest = function (i) {
    if (this.state[i] === 2) return i;
    for (var d = 1; d < this.count; d++) {
      if (i - d >= 0 && this.state[i - d] === 2) return i - d;
      if (i + d < this.count && this.state[i + d] === 2) return i + d;
    }
    return -1;
  };
  /* minden dekódolt kocka elengedése (a tömörített webp marad) */
  Sequence.prototype.release = function () { for (var i = 0; i < this.count; i++) if (this.state[i] === 2) Loader.evict(this, i); };

  /* ------------------------------------------------ tömörített gyorsítótár */
  var Blobs = {
    bytes: 0,
    full: function () { return this.bytes > P.blobCap * .85; },
    put: function (s, i, b) {
      if (!b || s.blobs[i]) return;
      var size = b.size || 0;
      if (this.bytes + size > P.blobCap) this.trim(size);
      if (this.bytes + size > P.blobCap) return;            // nincs hely: nem tartjuk meg (a HTTP-gyorsítótár úgyis megvan)
      s.blobs[i] = b; this.bytes += size;
    },
    dropSeq: function (s) {
      for (var i = 0; i < s.count; i++) if (s.blobs[i]) { this.bytes -= s.blobs[i].size || 0; s.blobs[i] = null; }
      s.pf = 0;
    },
    trim: function (need) {
      var list = Loader.seqs.slice().sort(function (a, b) { return Math.abs(b.dist) - Math.abs(a.dist); });
      for (var k = 0; k < list.length && this.bytes + need > P.blobCap; k++) if (list[k].mode !== 2) this.dropSeq(list[k]);
    }
  };

  function fetchBlob(url) {
    if (!FETCH_OK) return Promise.resolve(null);
    var p;
    try { p = window.fetch(url, { cache: 'force-cache', credentials: 'same-origin' }); }
    catch (e) { try { p = window.fetch(url); } catch (e2) { FETCH_OK = false; return Promise.resolve(null); } }
    return p.then(function (r) {
      if (!r.ok) { var er = new Error('HTTP ' + r.status); er.http = true; throw er; }
      return r.blob();
    }).then(function (b) { fetchFails = 0; return b; }, function (e) {
      if (e && e.http) throw e;
      if (++fetchFails >= 3) FETCH_OK = false;               // pl. korlátozott webview → <img> URL-ről
      return null;
    });
  }
  function getBlob(s, i) {
    if (s.blobs[i]) return Promise.resolve(s.blobs[i]);
    if (s.pending[i]) return s.pending[i];
    var p = fetchBlob(s.url(i)).then(function (b) { s.pending[i] = null; Blobs.put(s, i, b); return b; },
                                     function (e) { s.pending[i] = null; throw e; });
    s.pending[i] = p;
    return p;
  }

  function decodeImg(blob, url) {
    return new Promise(function (res, rej) {
      var img = new Image(), obj = null;
      try { img.decoding = 'async'; } catch (e) {}
      function done() { if (obj) { try { URL.revokeObjectURL(obj); } catch (e) {} obj = null; } }
      img.onload = function () {
        var d; try { d = img.decode ? img.decode() : null; } catch (e) { d = null; }
        if (!d || !d.then) { done(); res(img); return; }
        d.then(function () { done(); res(img); }, function () { done(); res(img); });
      };
      img.onerror = function () { done(); rej(new Error('img')); };
      if (blob && window.URL && URL.createObjectURL) { try { obj = URL.createObjectURL(blob); } catch (e) { obj = null; } }
      img.src = obj || url;
    });
  }
  /* dekódolás háttérszálon: a Safari a createImageBitmap-et a főszálon futtatja, görgetés közben ez akadásként látszik.
     Bármilyen hiba (nincs Worker, nem válaszol, nem megy benne a dekódolás) esetén marad a főszálas út. */
  /* v6 (2026-12-03): több dekódoló szál (a Safari egy Workerben sorban dekódol, ~2,5× lassabban, mint a Chrome;
     két szállal kétszer annyi kocka készül el másodpercenként – a kép bájtra ugyanaz). A feladat a legkevésbé terhelt szálra megy. */
  var DW = {
    ws: [], seq: 0, wait: {}, off: false, fails: 0, url: null,
    start: function () {
      if (this.off) return false;
      if (this.ws.length) return true;
      try {
        var src = 'onmessage=function(e){var d=e.data;(d.r?createImageBitmap(d.b,d.r):createImageBitmap(d.b)).then(function(m){postMessage({i:d.i,m:m},[m])},function(){postMessage({i:d.i})})}';
        this.url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
        for (var k = 0; k < Math.max(1, P.workers || 1); k++) this.spawn();
      } catch (e) { this.kill(); }
      return this.ws.length > 0;
    },
    spawn: function () {
      var self = this, w = new Worker(this.url);
      w.busy = 0;
      w.onmessage = function (e) { w.busy = Math.max(0, w.busy - 1); self.reply(e.data.i, e.data.m); };
      w.onerror = function () { self.kill(); };
      this.ws.push(w);
    },
    reply: function (i, m) {
      var o = this.wait[i]; if (!o) { dispose(m); return; }
      delete this.wait[i]; clearTimeout(o.t);
      if (m) this.fails = 0; else if (++this.fails >= 3) this.kill();
      o.res(m || null);
    },
    kill: function () {
      this.off = true;
      for (var k = 0; k < this.ws.length; k++) { try { this.ws[k].terminate(); } catch (e) {} }
      this.ws = [];
      var w = this.wait; this.wait = {};
      for (var j in w) { clearTimeout(w[j].t); w[j].res(null); }
    },
    decode: function (blob, r) {
      var self = this;
      return new Promise(function (res) {
        var i = ++self.seq, w = self.ws[0];
        for (var k = 1; k < self.ws.length; k++) if (self.ws[k].busy < w.busy) w = self.ws[k];
        self.wait[i] = { res: res, t: setTimeout(function () { self.kill(); }, 5000) };
        try { w.busy++; w.postMessage(r ? { i: i, b: blob, r: r } : { i: i, b: blob }); } catch (e) { self.kill(); }
      });
    }
  };
  function decodeMain(blob, s, i) {
    var r = s.resize, p;
    try { p = r ? window.createImageBitmap(blob, r) : window.createImageBitmap(blob); } catch (e) { p = Promise.reject(e); }
    if (r) p = p.then(null, function () { return window.createImageBitmap(blob); });  // a resize-opciók nem mindenhol mennek
    return p.then(function (bm) { cibFails = 0; return bm; }, function () {
      if (++cibFails >= 3) HAS_CIB = false;                     // korlátozott webview: innentől <img>
      return decodeImg(blob, s.url(i));
    });
  }
  function decode(blob, s, i) {
    if (!HAS_CIB) return decodeImg(blob, s.url(i));
    if (!blob) {   // nincs fetch: <img> URL-ről, majd (ha kell) kicsinyítés bitmapre, hogy a keret ne teljen meg nagy kockákkal
      return decodeImg(null, s.url(i)).then(function (img) {
        if (!s.resize) return img;
        var q; try { q = window.createImageBitmap(img, s.resize); } catch (e) { return img; }
        return q.then(function (bm) { dispose(img); return bm; }, function () { return img; });
      });
    }
    if (DW.start()) return DW.decode(blob, s.resize).then(function (m) { return m || decodeMain(blob, s, i); });
    return decodeMain(blob, s, i);
  }

  /* --------------------------------------------------------------- betöltő */
  var Loader = {
    seqs: [],
    active: 0, net: 0,
    used: 0, reserved: 0,
    started: 0, evicted: 0, peak: 0,
    suspended: false,
    budget: P.budget,
    add: function (s) { this.seqs.push(s); },
    evict: function (s, i) {
      if (s.state[i] !== 2) return;
      dispose(s.frames[i]);
      s.frames[i] = null; s.state[i] = 0; s.loaded--;
      this.used -= s.bytes[i]; s.bytes[i] = 0; this.evicted++;
    },
    dropAll: function () { for (var k = 0; k < this.seqs.length; k++) this.seqs[k].release(); },
    /* a keret fölé sosem megyünk: a legkevésbé fontos kockát dobjuk el */
    enforce: function () {
      if (this.used + this.reserved <= this.budget) return;
      var list = this.loadedList();
      for (var v = 0; v < list.length && this.used + this.reserved > this.budget; v++) this.evict(this.seqs[list[v][1]], list[v][2]);
    },
    loadedList: function () {
      var out = [];
      for (var k = 0; k < this.seqs.length; k++) {
        var s = this.seqs[k]; if (!s.loaded) continue;
        for (var i = 0; i < s.count; i++) if (s.state[i] === 2) out.push([s.score(i), k, i]);
      }
      return out.sort(function (a, b) { return b[0] - a[0]; });   // a legrosszabb elöl
    },
    pump: function () { try { this._pump(); } catch (e) { /* a motor hibája sosem állíthatja meg az oldalt */ } },
    _pump: function () {
      if (this.suspended) return;
      var seqs = this.seqs, k, s, i;
      // 1) ami már egyáltalán nem kell (hideg képsor, ritkításon kívüli kocka), azonnal megy
      for (k = 0; k < seqs.length; k++) {
        s = seqs[k]; s.updateK();
        if (s.loaded) for (i = 0; i < s.count; i++) if (s.state[i] === 2 && s.score(i) === Infinity) this.evict(s, i);
      }
      // 2) jelöltek fontossági sorrendben
      var cand = [];
      for (k = 0; k < seqs.length; k++) {
        s = seqs[k]; if (s.mode === 0 || s.procedural) continue;
        for (i = 0; i < s.count; i++) if (s.state[i] === 0) { var sc = s.score(i); if (sc < Infinity) cand.push([sc, k, i]); }
      }
      cand.sort(function (a, b) { return a[0] - b[0]; });
      // 3) v6: dekódoló szálat csak az a kocka kap, amelynek a tömörített bájtjai már itt vannak – a hálózatra várás
      //    nem foglal szálat. A többit (fontossági sorrendben) a letöltő hozza, párhuzamosan (P.net).
      var victims = null, vp = 0, full = false, fq = [], direct = !FETCH_OK || Blobs.full();
      for (var c = 0; c < cand.length; c++) {
        s = seqs[cand[c][1]]; i = cand[c][2];
        if (!direct && !s.blobs[i]) { if (!s.pending[i] && fq.length < 4 * P.net) fq.push([s, i]); continue; }
        if (full || this.active >= P.par) { if (fq.length >= 4 * P.net) break; continue; }
        var cost = s.estCost();
        while (this.used + this.reserved + cost > this.budget) {
          if (!victims) victims = this.loadedList();
          var v = victims[vp];
          if (!v || v[0] <= cand[c][0] + 1) { full = true; break; }   // a keret tele van fontosabb kockákkal
          vp++; this.evict(seqs[v[1]], v[2]);
        }
        if (!full) this.load(s, i, cost);
      }
      this.fq = fq;
      this.fill();
    },
    load: function (s, i, est) {
      var self = this, settled = false;
      s.state[i] = 1; this.active++; this.reserved += est; this.started++;
      function fin() { if (!settled) { settled = true; self.reserved -= est; self.active--; } }
      var p;
      try { p = getBlob(s, i).then(function (b) { return decode(b, s, i); }); } catch (e) { p = Promise.reject(e); }
      p.then(function (img) {
        fin();
        if (s.state[i] !== 1 || self.suspended || s.score(i) === Infinity) { dispose(img); if (s.state[i] === 1) s.state[i] = 0; return; }
        s.frames[i] = img; s.state[i] = 2; s.bytes[i] = imgBytes(img); s.loaded++; self.used += s.bytes[i];
        s.costSeen = s.bytes[i];
        self.enforce();
        if (self.used > self.peak) self.peak = self.used;
        if (s.state[i] === 2 && s.onload) { try { s.onload(i); } catch (e) {} }
      }, function () {
        fin();
        if (s.state[i] === 1) s.state[i] = 3;
      }).then(function () { self.pump(); }, function () { self.pump(); });
    },
    /* letöltő (v6): P.net párhuzamos kérés (HTTP/2-n egy kapcsolat). Előbb a dekódolásra váró fontos kockák (fq),
       aztán a közeli képsorok durva→finom sorrendben (első, utolsó, minden 64., 32., …), a görgetés irányában előbb. */
    fq: [], pq: 0,
    fill: function () {
      if (!FETCH_OK || this.suspended) return;
      while (this.net < P.net) {
        var t = this.nextFetch(); if (!t) return;
        this.fetch(t[0], t[1]);
      }
    },
    nextFetch: function () {
      while (this.fq.length) {
        var t = this.fq.shift(), s = t[0], i = t[1];
        if (!s.blobs[i] && !s.pending[i] && s.state[i] === 0) return t;
      }
      if (Blobs.full()) return null;
      var best = null, bi = -1, bd = Infinity;
      for (var k = 0; k < this.seqs.length; k++) {
        var s2 = this.seqs[k];
        if (s2.procedural) continue;
        var ad = Math.abs(s2.dist);
        if (ad > P.warm * 3) continue;
        if (s2.dist * s2.scrollDir < 0) ad *= 1.5;               // a görgetés irányával szemben lévő képsor később jön
        if (ad >= bd) continue;
        while (s2.pf < s2.order.length) {
          var j = s2.order[s2.pf];
          if (!s2.blobs[j] && !s2.pending[j] && s2.allowed(j) && (s2.introOn || j >= s2.introN - 1)) break;
          s2.pf++;
        }
        if (s2.pf < s2.order.length) { best = s2; bi = s2.order[s2.pf]; bd = ad; }
      }
      if (!best) return null;
      best.pf++;
      return [best, bi];
    },
    fetch: function (s, i) {
      var self = this; this.net++;
      getBlob(s, i).then(null, function (e) { if (e && e.http && s.state[i] === 0) s.state[i] = 3; }).then(function () {
        self.net--;
        // ha a most érkezett kocka dekódolásra vár és van szabad szál: rendezés (összevonva); különben jöhet a következő letöltés
        if (s.mode > 0 && s.state[i] === 0 && self.active < P.par) self.soon(); else self.fill();
      });
    },
    soon: function () {
      var self = this;
      if (this.pq) return;
      this.pq = setTimeout(function () { self.pq = 0; self.pump(); }, 0);
    }
  };

  /* háttérbe kerülve (appváltás, Messenger/LinkedIn) minden dekódolt kockát elengedünk;
     a page.js rAF-hurka (csak látható oldalon fut) újra feloldja, ha a visibilityState téves lenne */
  document.addEventListener('visibilitychange', function () {
    try {
      if (document.hidden) { Loader.suspended = true; Loader.dropAll(); }
      else { Loader.suspended = false; Loader.pump(); if (Loader.onresume) Loader.onresume(); }
    } catch (e) {}
  });

  /* ------------------------------------------------------------ manifest */
  function loadManifestXHR() {
    return new Promise(function (res) {
      try {
        var x = new XMLHttpRequest();
        x.open('GET', ROOT + 'manifest.json?v=' + FRAME_REV + '.' + Date.now(), true);
        x.onload = function () { try { res(x.status >= 200 && x.status < 300 ? JSON.parse(x.responseText) : {}); } catch (e) { res({}); } };
        x.onerror = x.ontimeout = function () { res({}); };
        x.timeout = 15000;
        x.send();
      } catch (e) { res({}); }
    });
  }
  function loadManifest() {
    if (!FETCH_OK) return loadManifestXHR();
    var p;
    try { p = window.fetch(ROOT + 'manifest.json', { cache: 'no-cache' }); } catch (e) { try { p = window.fetch(ROOT + 'manifest.json'); } catch (e2) { return loadManifestXHR(); } }
    return p.then(function (r) { if (!r.ok) throw 0; return r.json(); })
      .then(null, function () { return loadManifestXHR(); });   // pl. korlátozott webview: XHR-rel még egyszer
  }

  /* ---------------------------------------------- illesztés és rajzolás
     fitT: 0 = contain, 1 = cover; köztes érték = mértani átmenet (mobilon hasznos) */
  function fitRect(cw, ch, fw, fh, fitT, fx, fy, zoom, ay) {
    var contain = Math.min(cw / fw, ch / fh), cover = Math.max(cw / fw, ch / fh);
    var s = contain * Math.pow(cover / contain, fitT) * (zoom || 1);
    var dw = fw * s, dh = fh * s;
    var dx = dw > cw ? clamp(cw / 2 - fx * dw, cw - dw, 0) : (cw - dw) / 2;
    var dy = dh > ch ? clamp(ch / 2 - fy * dh, ch - dh, 0) : (ch - dh) * (ay == null ? .5 : ay);
    return { dx: dx, dy: dy, dw: dw, dh: dh };
  }

  /* ha a kocka nem tölti ki a vásznat, a széleit a jelenet háttérszínébe olvasztjuk */
  function featherEdges(ctx, r, cw, ch, bg, cache) {
    // a rajzlista kockánként ugyanaz: csak akkor építjük újra, ha változott a geometria vagy a háttérszín
    var key = r.dx + '|' + r.dy + '|' + r.dw + '|' + r.dh + '|' + cw + '|' + ch + '|' + bg.join();
    if (cache.key !== key) {
      var f = Math.min(r.dw, r.dh) * .12;
      var t = 'rgba(' + bg[0] + ',' + bg[1] + ',' + bg[2] + ',';
      var g, L = [], solid = t + '1)';
      if (r.dy > 0.5) {
        L.push([solid, 0, 0, cw, Math.ceil(r.dy)], [solid, 0, Math.floor(r.dy + r.dh), cw, ch]);
        g = ctx.createLinearGradient(0, r.dy, 0, r.dy + f); g.addColorStop(0, solid); g.addColorStop(1, t + '0)');
        L.push([g, 0, r.dy, cw, f]);
        g = ctx.createLinearGradient(0, r.dy + r.dh - f, 0, r.dy + r.dh); g.addColorStop(0, t + '0)'); g.addColorStop(1, solid);
        L.push([g, 0, r.dy + r.dh - f, cw, f]);
      }
      if (r.dx > 0.5) {
        L.push([solid, 0, 0, Math.ceil(r.dx), ch], [solid, Math.floor(r.dx + r.dw), 0, cw, ch]);
        g = ctx.createLinearGradient(r.dx, 0, r.dx + f, 0); g.addColorStop(0, solid); g.addColorStop(1, t + '0)');
        L.push([g, r.dx, 0, f, ch]);
        g = ctx.createLinearGradient(r.dx + r.dw - f, 0, r.dx + r.dw, 0); g.addColorStop(0, t + '0)'); g.addColorStop(1, solid);
        L.push([g, r.dx + r.dw - f, 0, f, ch]);
      }
      cache.key = key; cache.list = L;
    }
    for (var i = 0; i < cache.list.length; i++) {
      var o = cache.list[i];
      ctx.fillStyle = o[0]; ctx.fillRect(o[1], o[2], o[3], o[4]);
    }
  }

  function parseRGB(css) {
    var m = String(css || '').match(/\d+(\.\d+)?/g);
    return m && m.length >= 3 ? [Math.round(+m[0]), Math.round(+m[1]), Math.round(+m[2])] : [0, 0, 0];
  }

  /* --------------------------------------------------------------- Player */
  function Player(scene, canvas, seq) {
    this.scene = scene;
    this.canvas = canvas;
    this.ctx = null;
    try { this.ctx = canvas.getContext('2d', { alpha: false }); } catch (e) { this.ctx = null; }
    this.broken = !this.ctx;
    this.seq = seq;
    this.cw = 0; this.ch = 0; this.dpr = 1;
    this.tw = 0; this.th = 0;            // a kívánt háttértár-méret (parkolt vásznon is számoljuk)
    this.parked = true;                  // amíg a képsor hideg, nincs teljes méretű háttértár
    this.feather = {};
    try { canvas.width = 1; canvas.height = 1; } catch (e) {}
    this.lastDrawn = -2;
    this.dirty = true;
    this.bg = [0, 0, 0];
    var el = scene.el;
    this.fitMobile = parseFloat(el.dataset.fitMobile || '0.45');
    // álló képarányú (külön renderelt) mobil készletnél erősebb kitöltés
    if (seq.fh > seq.fw) this.fitMobile = parseFloat(el.dataset.fitMobilePortrait || '0.7');
    if (seq.entry && seq.entry.fit != null) this.fitMobile = seq.entry.fit;
    this.sampled = false;
    this.fitDesktop = parseFloat(el.dataset.fitDesktop || '1');
    // opcionális: kicsinyítés (data-zoom, data-zoom-mobile) és függőleges igazítás (data-align-y 0 fent … 1 lent)
    this.zoom = parseFloat(el.dataset.zoom || '1');
    this.zoomMobile = parseFloat(el.dataset.zoomMobile || '1');
    this.alignY = parseFloat(el.dataset.alignY || '0.5');
    this.onTone = null;
    var fo = (el.dataset.focus || '0.5 0.5').split(/\s+/).map(parseFloat);
    this.fx = fo[0]; this.fy = fo[1];
    if (seq.entry && seq.entry.fx != null) this.fx = seq.entry.fx;
    if (seq.entry && seq.entry.fy != null) this.fy = seq.entry.fy;
    var self = this;
    seq.onload = function (i) {
      // csak akkor rajzolunk újra, ha a most érkezett kocka közelebb van a kívántnál
      if (self.want != null && Math.abs(i - self.want) < Math.abs(self.shownIdx - self.want)) self.dirty = true;
      if (self.shownIdx < 0) self.dirty = true;
    };
    // hideg képsor: a vászon háttértára 1×1-re zsugorodik (egyszerre csak 1–2 teljes képernyős vászon él)
    seq.onmode = function (m) { self.setParked(m === 0); };
    this.shownIdx = -1;
    this.want = null;
    if (this.broken) canvas.style.visibility = 'hidden';
  }
  Player.prototype.fit = function (cw, ch) {
    var s = this.seq, portrait = cw < ch;
    return fitRect(cw, ch, s.fw, s.fh, portrait ? this.fitMobile : this.fitDesktop, this.fx, this.fy, portrait ? this.zoomMobile : this.zoom, this.alignY);
  };
  Player.prototype.setParked = function (p) {
    if (p === this.parked || this.broken) return;
    this.parked = p;
    try {
      if (p) { this.canvas.width = 1; this.canvas.height = 1; this.cw = this.ch = 0; this.shownIdx = -1; this.lastDrawn = -2; }
      else this.measure();
    } catch (e) {}
    this.dirty = true;
  };
  Player.prototype.measure = function () {
    if (this.broken) return;
    try {
      var r = this.canvas.getBoundingClientRect();
      var dpr = Math.min(window.devicePixelRatio || 1, P.dpr);
      var px = r.width * r.height * dpr * dpr;
      if (px > P.maxPx) dpr *= Math.sqrt(P.maxPx / px);   // a háttértár pixelszámra is korlátos
      this.dpr = dpr;
      this.tw = Math.max(1, Math.round(r.width * dpr)); this.th = Math.max(1, Math.round(r.height * dpr));
      if (!this.parked && (this.tw !== this.cw || this.th !== this.ch)) {
        this.cw = this.tw; this.ch = this.th;
        this.canvas.width = this.cw; this.canvas.height = this.ch;
        this.dirty = true;
      }
      if (!this.sampled) this.bg = parseRGB(getComputedStyle(this.canvas.parentNode).backgroundColor);
      // dekódolás a vászon tényleges pixelméretére (ha a kocka nagyobb a szükségesnél)
      var s = this.seq;
      if (!s.procedural) {
        var fr = this.fit(this.tw, this.th);
        var need = Math.ceil(fr.dw);
        if (HAS_CIB && need < s.fw * .92 && need > 16) {
          var rw = need, rh = Math.max(1, Math.round(need * s.fh / s.fw));
          if (!s.resize || s.resize.resizeWidth !== rw) { s.resize = { resizeWidth: rw, resizeHeight: rh, resizeQuality: P.rq }; s.costSeen = 0; }
        } else if (s.resize) { s.resize = null; s.costSeen = 0; }
      }
    } catch (e) {}
  };
  Player.prototype.render = function (t) {
    if (this.broken) return;
    try { this._render(t); } catch (e) { this.dirty = false; }
  };
  Player.prototype._render = function (t) {
    if (this.parked) this.setParked(false);
    var s = this.seq, n = s.count;
    var idx = Math.round(clamp(t, 0, 1) * (n - 1));
    if (s.procedural) {
      if (idx === this.lastDrawn && !this.dirty) return;
      var r = this.fit(this.cw, this.ch);
      window.PhaneraPlaceholder.draw(this.ctx, s.name, idx / (n - 1), idx, n, r, this.cw, this.ch, this.dpr);
      this.lastDrawn = idx; this.shownIdx = idx; this.dirty = false;
      return;
    }
    idx = s.canon(idx);
    if (idx !== s.cur) { var big = Math.abs(idx - s.cur) >= Math.max(2, s.sub * 2); s.cur = idx; if (big) Loader.pump(); }
    this.want = idx;
    // v7: szigorú mód (a nyitány alatt): csak a kért kocka rajzolható, „legközelebbi” helyettes soha – addig a régi marad
    if (this.strict && s.state[idx] !== 2) return;
    var j = s.nearest(idx);
    if (j < 0) { // még semmi nincs betöltve: üres háttér
      if (this.dirty) { this.ctx.fillStyle = 'rgb(' + this.bg.join(',') + ')'; this.ctx.fillRect(0, 0, this.cw, this.ch); this.dirty = false; }
      return;
    }
    if (j === this.shownIdx && !this.dirty) return;
    var img = s.frames[j];
    if (!img || !(img.width || img.naturalWidth)) { Loader.evict(s, j); this.dirty = true; return; }   // lezárt / üres kocka
    var rr = this.fit(this.cw, this.ch);
    var ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (rr.dx > 0 || rr.dy > 0) { ctx.fillStyle = 'rgb(' + this.bg.join(',') + ')'; ctx.fillRect(0, 0, this.cw, this.ch); }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    try { ctx.drawImage(img, rr.dx, rr.dy, rr.dw, rr.dh); }
    catch (e) { Loader.evict(s, j); this.dirty = true; return; }   // pl. közben lezárt bitmap: a következő képkockán újra
    featherEdges(ctx, rr, this.cw, this.ch, this.bg, this.feather);
    this.shownIdx = j; this.lastDrawn = idx; this.dirty = false;
    if (!this.sampled) this.sampleEdge(img);
  };
  /* a kocka szélének átlagszíne → a jelenet háttere és a szöveg-fátylak színe;
     így a renderek hátteréhez simul a vászon széle, bármilyen színű is */
  Player.prototype.sampleEdge = function (img) {
    this.sampled = true;
    try {
      var c = document.createElement('canvas'); c.width = 16; c.height = 16;
      var x = c.getContext('2d', { willReadFrequently: true });
      x.drawImage(img, 0, 0, 16, 16);
      var d = x.getImageData(0, 0, 16, 16).data, r = 0, g = 0, b = 0, a = 0, n = 0;
      for (var yy = 0; yy < 16; yy++) for (var xx = 0; xx < 16; xx++) {
        if (yy !== 0 && yy !== 15 && xx !== 0 && xx !== 15) continue;
        var o = (yy * 16 + xx) * 4; r += d[o]; g += d[o + 1]; b += d[o + 2]; a += d[o + 3]; n++;
      }
      c.width = c.height = 0;
      if (a / n < 250) { this.sampled = false; return; }   // üres/lezárt kocka: nem mintázunk belőle (különben hamis sötét tónus)
      this.bg = [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
      this.canvas.parentNode.style.setProperty('--bg', 'rgb(' + this.bg.join(',') + ')');
      this.dirty = true;
      // a jelenet tónusa a render hátteréből: sötét vagy világos (a szöveg és a nav ehhez igazodik)
      var lum = (0.2126 * this.bg[0] + 0.7152 * this.bg[1] + 0.0722 * this.bg[2]) / 255;
      if (this.onTone) this.onTone(lum < 0.5 ? 'dark' : 'light', this.bg);
    } catch (e) { /* pl. file:// – marad a CSS-háttér */ }
  };

  /* hibakereséshez / tesztekhez */
  function stats() {
    var frames = 0, perSeq = {};
    Loader.seqs.forEach(function (s) { frames += s.loaded; perSeq[s.dir] = s.loaded; });
    return { tier: TIER, budgetMB: Math.round(P.budget / MB), frames: frames, bytes: Loader.used, peakMB: Math.round(Loader.peak / MB),
             reservedMB: Math.round(Loader.reserved / MB), blobMB: +(Blobs.bytes / MB).toFixed(1), started: Loader.started,
             evicted: Loader.evicted, perSeq: perSeq, cib: HAS_CIB, fetch: FETCH_OK, crashes: CRASHES, inapp: INAPP, dm: DM,
             lite: document.documentElement.classList.contains('lite'), worker: DW.ws.length, sub: Loader.seqs.length ? Loader.seqs[0].sub : 1 };
  }

  window.PhaneraSeq = {
    MOBILE: MOBILE,
    TIER: TIER,
    MODE: TIER,
    INAPP: INAPP,
    loadManifest: loadManifest,
    Sequence: Sequence,
    Player: Player,
    Loader: Loader,
    keyOrder: keyOrder,
    stats: stats
  };
})();
