/* WHY – why.js (önálló; a page.js-től és a seq-engine.js-től nem függ, azokhoz nem nyúl)
   A „Miért” jelenetek (#miert, #rejtett, #labor) saját animációi. Csak a [data-why] szakaszokon belül dolgozik.
   A szöveg ki-be úsztatása a page.js data-a / data-fill attribútumaival megy (azt itt nem ismételjük); ez a fájl csak:
     data-why-o="a b [c d]"  átlátszóság 0→1 a..b, 1→0 c..d (csak opacity – a nagy rétegeken nincs blur)
     data-why-wipe="a b"     „előhívás” balról jobbra: a külső elem balra, a belső (.why-wipe-in) ugyanannyit jobbra csúszik,
                             a külső overflow: hidden – így a kivágás tiszta transform, újrafestés nélkül (kompozitor)
     data-why-line="a b"     az ibolya előhívó vonal: a kivágás szélén halad (translateX), csak mozgás közben látszik
   Költség: ha egyik jelenet sincs a nézet közelében (IntersectionObserver), a görgetés semmit nem indít; a rAF-hurok
   csak addig fut, amíg valami mozog. Képkockánként egyetlen olvasás (scrollY), írás csak transform / opacity.
   Progressz: mint a page.js-ben (a jelenet görgetett része, ugyanazzal a simítással), így a szöveggel szinkronban van.
   Csökkentett mozgásnál és JS nélkül nem fut: a CSS a kész állapotot mutatja. */
(function () {
  'use strict';
  var doc = document.documentElement;
  if (doc.classList.contains('rm') || doc.classList.contains('nojs')) return;
  var secs = document.querySelectorAll('[data-why]');
  if (!secs.length || !('requestAnimationFrame' in window)) return;
  doc.classList.add('why-js');

  var COARSE = !!(window.matchMedia && matchMedia('(pointer: coarse)').matches);
  var TAU = COARSE ? 0.035 : 0.11;   // ugyanaz, mint a page.js-ben
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function smooth(t) { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); }
  function easeOut(t) { t = clamp(t, 0, 1); return t >= 1 ? 1 : (1 - Math.pow(2, -10 * t)) / (1 - Math.pow(2, -10)); }
  function nums(s) { return (s || '').trim().split(/\s+/).map(parseFloat); }

  var scenes = Array.prototype.map.call(secs, function (el) {
    function list(attr, kind) {
      return Array.prototype.map.call(el.querySelectorAll('[' + attr + ']'), function (e) {
        var v = nums(e.getAttribute(attr));
        return { el: e, inner: kind === 'w' ? e.querySelector('.why-wipe-in') : null, kind: kind,
                 a: v[0], b: v[1], c: v.length > 2 ? v[2] : 9, d: v.length > 3 ? v[3] : 10, last: -1 };
      });
    }
    return {
      el: el, stage: el.querySelector('.stage') || el,
      items: list('data-why-o', 'o').concat(list('data-why-wipe', 'w'), list('data-why-line', 'l')),
      top: 0, len: 1, height: 0, cur: 0, was: false, near: false
    };
  });

  function apply(s, p, force) {
    for (var i = 0; i < s.items.length; i++) {
      var o = s.items[i], v;
      if (o.kind === 'o') {
        var up = o.b <= o.a ? (p >= o.a ? 1 : 0) : easeOut((p - o.a) / (o.b - o.a));
        var dn = o.d <= o.c ? (p < o.c ? 1 : 0) : 1 - smooth((p - o.c) / (o.d - o.c));
        v = Math.min(up, dn);
      } else v = smooth((p - o.a) / (o.b - o.a));
      if (!force && Math.abs(v - o.last) < .002) continue;
      o.last = v;
      var st = o.el.style;
      if (o.kind === 'o') {
        st.opacity = v.toFixed(3);
        st.visibility = v <= .001 ? 'hidden' : '';
      } else if (o.kind === 'w') {
        var r = ((1 - v) * 100).toFixed(2);
        st.transform = v >= .999 ? 'none' : 'translate3d(-' + r + '%,0,0)';
        if (o.inner) o.inner.style.transform = v >= .999 ? 'none' : 'translate3d(' + r + '%,0,0)';
      } else {
        // a vonal csak „esemény”: amíg halad, látszik; előtte és utána nincs
        st.transform = 'translate3d(' + (v * 100).toFixed(2) + '%,0,0)';
        st.opacity = clamp(v * (1 - v) * 4.4, 0, 1).toFixed(3);
      }
    }
  }

  var vh = window.innerHeight, nearCount = 0;
  var running = false, lastT = 0, forceNext = false;
  function kick(force) {
    if (force) forceNext = true;
    if (!running) { running = true; lastT = 0; requestAnimationFrame(loop); }
  }
  function loop(t) {
    var dt = lastT ? Math.min(.1, (t - lastT) / 1000) : 1 / 60;
    lastT = t;
    var k = 1 - Math.exp(-dt / TAU), y = window.scrollY, moving = false, force = forceNext;
    forceNext = false;
    for (var i = 0; i < scenes.length; i++) {
      var s = scenes[i];
      if (!s.near && !force) { s.was = false; continue; }
      var visible = y + vh > s.top - 2 && y < s.top + s.height + 2;
      var raw = clamp((y - s.top) / s.len, 0, 1);
      // nézeten kívül nincs simítás: odaérve (vagy horgonyra ugrás után) a jelenet azonnal a helyes állapotban van
      if (!visible || !s.was) s.cur = raw;
      else { var d = raw - s.cur; if (Math.abs(d) < 1e-4) s.cur = raw; else { s.cur += d * k; moving = true; } }
      if (visible || force) apply(s, s.cur, force || (visible && !s.was));
      s.was = visible;
    }
    if (!moving) { running = false; return; }   // nincs mozgás: a hurok leáll, a következő görgetés indítja újra
    requestAnimationFrame(loop);
  }

  function measure() {
    vh = window.innerHeight;
    var y = window.scrollY;
    scenes.forEach(function (s) {
      s.top = s.el.getBoundingClientRect().top + y;
      s.height = s.el.offsetHeight;
      s.len = Math.max(1, s.height - (s.stage.offsetHeight || vh));
    });
    kick(true);
  }

  window.addEventListener('scroll', function () { if (nearCount) kick(); }, { passive: true });
  if ('IntersectionObserver' in window) {
    var io = new IntersectionObserver(function (es) {
      es.forEach(function (e) {
        var s = scenes.filter(function (x) { return x.el === e.target; })[0];
        if (!s || s.near === e.isIntersecting) return;
        s.near = e.isIntersecting; nearCount += s.near ? 1 : -1;
        if (s.near) kick();
      });
    }, { rootMargin: '50% 0px 50% 0px' });
    scenes.forEach(function (s) { io.observe(s.el); });
  } else { scenes.forEach(function (s) { s.near = true; }); nearCount = scenes.length; }

  var rT, lastW = window.innerWidth;
  function later() { clearTimeout(rT); rT = setTimeout(measure, 90); }
  window.addEventListener('resize', function () {
    // mobilon a címsor ki-be csúszása csak a magasságot változtatja: nem mérünk újra (mint a page.js)
    var w = window.innerWidth;
    if (COARSE && w === lastW && Math.abs(window.innerHeight - vh) < 160) { vh = window.innerHeight; return; }
    lastW = w; later();
  });
  // nyelvváltás, betűk, lusta tartalom: a body magassága változik → újramérés (debounce)
  if ('ResizeObserver' in window) new ResizeObserver(later).observe(document.body);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(measure);
  window.addEventListener('load', measure);
  measure();
})();
