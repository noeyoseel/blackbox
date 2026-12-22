// Interest Map의 지도(A+ "Refined Constellation"). 서버가 미리 계산해 둔 좌표와 cluster를 읽어 그리기만 한다.
// - 두 축에 항상 같은 배율을 쓰고, 확대/이동도 같은 배율과 평행이동뿐이라 점 사이의 상대 거리는 바뀌지 않는다.
// - 점의 크기/밝기 차이는 tweetId 해시로만 정한 장식이다(데이터 의미 없음 — "지도 읽는 법"에 안내).
// - 아래 카드/전체 목록과는 interest-map:select, interest-map:rename 이벤트로만 연결한다(interest-map.js).
(() => {
  const root = document.querySelector(".interest-map");
  if (!root) return;

  const $ = (selector) => root.querySelector(selector);
  const stage = $(".interest-map-stage");
  const canvas = $(".interest-map-canvas");
  const ctx = canvas.getContext("2d");
  const labelsEl = $(".interest-map-labels");
  const headEl = $(".interest-map-head");
  const footEl = $(".interest-map-foot");
  const captionEl = $(".interest-map-caption");
  const cardEl = $(".interest-map-card");
  const toolsEl = $(".interest-map-tools");
  const legendEl = $(".interest-map-legend-body");

  const { topClusters, names, total, clusterCount, noiseCount } = window.INTEREST_MAP;
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const MAX_ZOOM = 9;
  const PICK_RADIUS = 9;       // 마우스로 점을 고르는 반경(px)
  const TAP_RADIUS = 22;       // 손가락으로 점을 고르는 반경(px)
  const CELL = 2;              // 밀도 계산 격자(px)

  const css = getComputedStyle(document.documentElement);
  const cssVar = (name) => css.getPropertyValue(name).trim();
  const INK = cssVar("--ink");
  const REST_COLOR = cssVar("--cluster-color-rest");
  const NOISE_COLOR = cssVar("--cluster-color-noise");
  const topColors = new Map(topClusters.map((c, i) => [c, cssVar(`--cluster-color-${i + 1}`)]));
  const colorOf = (c) => (c == null ? NOISE_COLOR : topColors.get(c) || REST_COLOR);

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const toRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  function escapeHtml(text) {
    const div = document.createElement("div");
    div.textContent = text || "";
    return div.innerHTML.replace(/"/g, "&quot;");
  }

  // ===== 관심사 이름/개수: 전체 목록에 이미 렌더된 값을 그대로 쓴다 =====
  const items = new Map(
    [...document.querySelectorAll(".interest-map-cluster-item")].map((el) => [Number(el.dataset.cluster), el]));
  const nameOf = (c) => (c == null ? "미분류" : names[c] || `Cluster #${c}`);
  const sizeOf = (c) => (c == null ? noiseCount : Number(items.get(c)?.dataset.clusterSize || 0));
  const representativeOf = (c) => items.get(c)?.querySelector(".interest-map-rep-preview")?.textContent || "";
  const keywordsOf = (c) => nameOf(c).split("/").map((word) => word.trim()).filter(Boolean);

  // 지도 라벨은 기존 이름의 키워드 하나만 쓴다: 다른 주요 관심사와 겹치지 않는 첫 키워드,
  // 그런 키워드가 없으면 첫 키워드. 이름 데이터 자체는 바꾸지 않는다.
  const shortNames = new Map();
  const ambiguous = new Set(); // 다른 관심사와 라벨이 같아져 구분이 안 되는 cluster
  function buildShortNames() {
    shortNames.clear();
    ambiguous.clear();
    const taken = new Set();
    const rest = [...items.keys()].filter((c) => !topClusters.includes(c));
    for (const c of [...topClusters, ...rest]) {
      const words = keywordsOf(c);
      const others = new Set(
        topClusters.includes(c) ? topClusters.filter((o) => o !== c).flatMap(keywordsOf) : []);
      const word = words.find((w) => !others.has(w) && !taken.has(w)) || words[0];
      if (taken.has(word)) ambiguous.add(c);
      shortNames.set(c, word);
      taken.add(word);
    }
  }

  function hash(text, seed) {
    let h = 2166136261 ^ seed;
    for (const ch of text) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    h ^= h >>> 15;
    h = Math.imul(h, 2246822519);
    return ((h ^ (h >>> 13)) >>> 0) / 4294967296;
  }

  // ===== 상태 =====
  let points = [];
  let geometry = new Map();      // cluster -> { cx, cy, r, n } (확대 전 좌표)
  let bounds = null;
  let width = 0, height = 0, scale = 1, dpr = 1;
  let mobile = false, zoomable = false;
  let view = { k: 1, x: 0, y: 0 };
  let tween = null;
  let pinned = null;             // 눌러서 고정한 cluster
  let hoverCluster;              // undefined = 없음, null = 미분류
  let hoverIndex = -1;           // 마우스/키보드가 가리키는 점
  let tapIndex = -1;             // 손가락으로 고른 점
  const focusedCluster = () => (pinned !== null ? pinned : hoverCluster);

  // ===== 좌표 =====
  function layout() {
    if (!points.length) return;
    mobile = innerWidth <= 720;
    zoomable = mobile || matchMedia("(pointer: coarse)").matches;
    root.classList.toggle("zoomable", zoomable);
    dpr = Math.min(2, devicePixelRatio || 1);
    width = stage.clientWidth;

    const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
    const minX = Math.min(...xs), minY = Math.min(...ys);
    const spanX = Math.max(...xs) - minX || 1, spanY = Math.max(...ys) - minY || 1;
    let padTop = 64, padBottom = 96;
    if (mobile) {
      padTop = 38; // 확대 버튼 자리만큼 살짝 내린다
      padBottom = 2;
      scale = (width - 28) / spanX;
      height = Math.round(clamp(innerHeight * 0.5, scale * spanY + 90, 460));
      canvas.style.height = height + "px";
    } else {
      canvas.style.height = "";
      height = stage.clientHeight;
      scale = Math.min((width - 112) / spanX, (height - padTop - padBottom) / spanY, 116);
    }
    const left = (width - scale * spanX) / 2;
    const top = padTop + (height - padTop - padBottom - scale * spanY) / 2;
    for (const p of points) {
      p.baseX = left + (p.x - minX) * scale;
      p.baseY = top + (p.y - minY) * scale;
      p.reveal = (p.baseX / width) * 0.7 + p.h1 * 0.3; // 왼쪽부터 빛이 드는 순서
    }
    bounds = { left, top, right: left + scale * spanX, bottom: top + scale * spanY };

    const members = new Map();
    for (const p of points) {
      if (p.cluster == null) continue;
      if (!members.has(p.cluster)) members.set(p.cluster, []);
      members.get(p.cluster).push(p);
    }
    const ascending = (a, b) => a - b;
    geometry = new Map([...members].map(([c, list]) => {
      const cx = list.map((p) => p.baseX).sort(ascending)[list.length >> 1];
      const cy = list.map((p) => p.baseY).sort(ascending)[list.length >> 1];
      const distances = list.map((p) => Math.hypot(p.baseX - cx, p.baseY - cy)).sort(ascending);
      return [c, { cx, cy, r: distances[Math.floor((list.length - 1) * 0.8)], n: list.length }];
    }));

    canvas.width = width * dpr;
    canvas.height = height * dpr;
    glows.clear();
    tween = null;
    setView({ k: 1, x: 0, y: 0 });
    placeLabels();
  }

  // 지도가 화면 밖으로 사라지지 않도록 이동 범위를 묶는다.
  function limitView(target) {
    const k = clamp(target.k, 1, MAX_ZOOM);
    if (k === 1) return { k, x: 0, y: 0 };
    const axis = (from, to, length, offset) => {
      const margin = length * 0.45;
      const low = length - margin - to * k, high = margin - from * k;
      return low > high ? (length - (from + to) * k) / 2 : clamp(offset, low, high);
    };
    return {
      k,
      x: axis(bounds.left, bounds.right, width, target.x),
      y: axis(bounds.top, bounds.bottom, height, target.y),
    };
  }

  function applyView(next) {
    view = next;
    for (const p of points) {
      p.px = p.baseX * view.k + view.x;
      p.py = p.baseY * view.k + view.y;
    }
    moveLabels();
  }

  function setView(target) {
    applyView(limitView(target));
    const zoomed = view.k > 1.01;
    // 전체 지도에서는 한 손가락으로 페이지를 넘기고, 확대한 뒤에는 지도를 움직인다.
    stage.style.setProperty("--map-touch-action", zoomed ? "none" : "pan-y");
    root.classList.toggle("zoomed", zoomed);
  }

  function animateTo(target) {
    const to = limitView(target);
    if (reducedMotion.matches) {
      setView(to);
      placeLabels();
    } else {
      tween = { from: { ...view }, to, start: performance.now() };
    }
    draw();
  }

  function zoomBy(factor) {
    const k = clamp(view.k * factor, 1, MAX_ZOOM), ratio = k / view.k;
    const cx = width / 2, cy = height / 2;
    animateTo({ k, x: cx - (cx - view.x) * ratio, y: cy - (cy - view.y) * ratio });
  }

  function zoomToCluster(c) {
    const g = geometry.get(c);
    if (!g) return;
    const k = clamp((Math.min(width, height) * 0.34) / Math.max(g.r, 5), 2.2, 4.2);
    animateTo({ k, x: width / 2 - g.cx * k, y: height * 0.52 - g.cy * k });
  }

  const showOverview = () => animateTo({ k: 1, x: 0, y: 0 });

  // ===== 빛: cluster의 실제 점 밀도로 만든 옅은 면. 경계선이 생기지 않게 연속으로 옅어진다 =====
  const glows = new Map();
  function glowOf(key) {
    if (glows.has(key)) return glows.get(key);
    const isRest = key === "rest";
    const gridW = Math.ceil(width / CELL), gridH = Math.ceil(height / CELL);
    const density = new Float32Array(gridW * gridH);
    const sigma = ((isRest ? 0.13 : 0.23) * scale) / CELL;
    const reach = Math.ceil(sigma * 3.4);
    const kernel = [];
    for (let y = -reach; y <= reach; y++) {
      for (let x = -reach; x <= reach; x++) kernel.push(Math.exp(-(x * x + y * y) / (2 * sigma * sigma)));
    }
    for (const p of points) {
      const included = isRest ? p.cluster != null && !topColors.has(p.cluster) : p.cluster === key;
      if (!included) continue;
      const cx = Math.round(p.baseX / CELL), cy = Math.round(p.baseY / CELL);
      let k = 0;
      for (let y = cy - reach; y <= cy + reach; y++) {
        for (let x = cx - reach; x <= cx + reach; x++, k++) {
          if (x >= 0 && y >= 0 && x < gridW && y < gridH) density[y * gridW + x] += kernel[k];
        }
      }
    }
    let max = 0;
    for (const d of density) if (d > max) max = d;

    const surface = document.createElement("canvas");
    surface.width = gridW;
    surface.height = gridH;
    const g = surface.getContext("2d");
    const image = g.createImageData(gridW, gridH);
    const [red, green, blue] = toRgb(isRest ? REST_COLOR : colorOf(key));
    const peak = isRest ? 24 : 44;
    let noise = 7;
    for (let i = 0; i < density.length; i++) {
      const d = density[i] / max;
      if (!(d >= 0.004)) continue;
      noise = (noise * 16807) % 2147483647; // 디더링: 어두운 배경에서 띠가 보이지 않게 한다
      image.data.set([red, green, blue, Math.floor(peak * Math.pow(d, 1.15) + noise / 2147483647)], i * 4);
    }
    g.putImageData(image, 0, 0);
    const glow = { surface, alpha: isRest || topColors.has(key) ? 1 : 0 };
    glows.set(key, glow);
    return glow;
  }

  const halos = new Map();
  function haloOf(color) {
    if (!halos.has(color)) {
      const surface = document.createElement("canvas");
      surface.width = surface.height = 48;
      const g = surface.getContext("2d");
      const [red, green, blue] = toRgb(color);
      const gradient = g.createRadialGradient(24, 24, 0, 24, 24, 24);
      [[0, 0.42], [0.3, 0.16], [1, 0]].forEach(([stop, alpha]) =>
        gradient.addColorStop(stop, `rgba(${red},${green},${blue},${alpha})`));
      g.fillStyle = gradient;
      g.fillRect(0, 0, 48, 48);
      halos.set(color, surface);
    }
    return halos.get(color);
  }

  // ===== 그리기: 바뀌는 동안에만 프레임을 돌리고, 끝나면 멈춘다 =====
  let frameId = 0, lastFrame = 0, revealStart = 0;
  function draw() {
    if (!frameId && points.length) frameId = requestAnimationFrame(renderFrame);
  }

  function baseAlpha(p) {
    if (p.cluster == null) return 0.62;
    return topColors.has(p.cluster) ? 0.72 + p.h2 * 0.26 : 0.6 + p.h2 * 0.24;
  }

  function renderFrame(now) {
    frameId = 0;
    const elapsed = Math.min(250, now - (lastFrame || now));
    lastFrame = now;
    const ease = reducedMotion.matches ? 1 : 1 - Math.exp(-elapsed / 100);
    const revealed = reducedMotion.matches ? 9 : (now - revealStart) / 1000;
    let busy = revealed < 2.3;

    // 목표값으로 부드럽게 다가간다. 아직 덜 갔으면 다음 프레임도 그린다.
    const approach = (current, goal) => {
      const next = current + (goal - current) * ease;
      if (Math.abs(goal - next) <= 0.01) return goal;
      busy = true;
      return next;
    };

    if (tween) {
      busy = true;
      const t = clamp((now - tween.start) / 460, 0, 1);
      if (t >= 1) {
        const end = tween.to;
        tween = null;
        setView(end);
        placeLabels();
      } else {
        const q = 1 - Math.pow(1 - t, 3);
        const mix = (key) => tween.from[key] + (tween.to[key] - tween.from[key]) * q;
        applyView({ k: mix("k"), x: mix("x"), y: mix("y") });
      }
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.imageSmoothingQuality = "high";
    drawGlows(approach, revealed);
    drawPoints(approach, revealed);
    drawMarker();
    ctx.globalAlpha = 1;

    if (busy) draw();
    else lastFrame = 0;
  }

  function drawGlows(approach, revealed) {
    const focus = focusedCluster();
    ["rest", ...topClusters].forEach(glowOf);
    if (focus != null) glowOf(focus);
    for (const [key, glow] of glows) {
      const always = key === "rest" || topColors.has(key);
      let goal = always ? 1 : 0;
      if (focus !== undefined) goal = key === focus ? 1.7 : always ? 0.55 : 0;
      glow.alpha = approach(glow.alpha, goal);
      const w = glow.surface.width * CELL * view.k, h = glow.surface.height * CELL * view.k;
      // 1을 넘는 세기는 겹쳐 그려서 낸다.
      for (let a = glow.alpha * clamp((revealed - 0.7) / 1.4, 0, 1); a > 0.004; a -= 1) {
        ctx.globalAlpha = Math.min(1, a);
        ctx.drawImage(glow.surface, view.x, view.y, w, h);
      }
    }
  }

  const pointZoom = () => clamp(scale / 85, 0.78, 1.15) * Math.min(1.7, Math.pow(view.k, 0.4));

  function drawPoints(approach, revealed) {
    const focus = focusedCluster();
    const zoom = pointZoom();
    const haloAlpha = scale * view.k < 60 ? 0.22 : 0.45;
    for (const p of points) {
      const isNoise = p.cluster == null, isTop = topColors.has(p.cluster);
      let goal = baseAlpha(p);
      if (focus !== undefined) goal = p.cluster === focus || (focus === null && isNoise) ? 1 : goal * 0.5;
      p.alpha = approach(p.alpha, goal);
      if (p.px < -12 || p.py < -12 || p.px > width + 12 || p.py > height + 12) continue;
      const alpha = p.alpha * clamp((revealed - p.reveal * 1.3) / 0.8, 0, 1);
      if (alpha <= 0.004) continue;

      const color = colorOf(p.cluster);
      if (isTop) {
        const h = 6.5 * zoom * (0.85 + p.h2 * 0.3);
        ctx.globalAlpha = alpha * haloAlpha;
        ctx.drawImage(haloOf(color), p.px - h, p.py - h, h * 2, h * 2);
      }
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      if (isNoise) {
        // 미분류는 채우지 않은 원으로 그려 다른 관심사와 구분한다.
        ctx.arc(p.px, p.py, 1.7 * zoom, 0, Math.PI * 2);
        ctx.strokeStyle = color;
        ctx.lineWidth = 0.8;
        ctx.stroke();
      } else {
        ctx.arc(p.px, p.py, (isTop ? 1.1 + p.h1 * 0.7 : 0.95 + p.h1 * 0.5) * zoom, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
      }
    }
  }

  function drawMarker() {
    const p = points[hoverIndex >= 0 ? hoverIndex : tapIndex];
    if (!p) return;
    const zoom = pointZoom();
    ctx.strokeStyle = ctx.fillStyle = INK;
    ctx.lineWidth = 1;
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.arc(p.px, p.py, 2.6 * Math.max(1, zoom), 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 0.6;
    ctx.beginPath();
    ctx.arc(p.px, p.py, 7 * Math.max(1, zoom * 0.8), 0, Math.PI * 2);
    ctx.stroke();
  }

  // ===== 라벨: cluster 바로 옆 빈자리에만 놓고, 자리가 없으면 숨긴다 =====
  let labels = [];
  let focusLabel = null;         // 라벨이 없는 작은 관심사를 가리킬 때만 잠깐 보이는 라벨
  let reserved = [];             // 제목, 하단 정보처럼 라벨이 피해야 할 영역

  function createLabel(c) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "interest-map-label";
    button.dataset.mapCluster = c;
    button.style.setProperty("--dot", colorOf(c));
    button.textContent = shortNames.get(c);
    button.setAttribute("aria-label", `${nameOf(c)}, 북마크 ${sizeOf(c)}개`);
    button.addEventListener("pointerenter", (e) => { if (e.pointerType === "mouse") hover(-1, c); });
    button.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") hover(-1, undefined); });
    button.addEventListener("focus", () => { if (button.matches(":focus-visible")) hover(-1, c); });
    button.addEventListener("blur", () => hover(-1, undefined));
    button.addEventListener("click", () => {
      if (dragged) { dragged = false; return; }
      choose(pinned === c ? null : c);
    });
    return button;
  }

  function placeLabel(c, avoid) {
    const button = createLabel(c);
    labelsEl.append(button);
    const g = geometry.get(c);
    const cx = g.cx * view.k + view.x, cy = g.cy * view.k + view.y, r = g.r * view.k;
    const w = button.offsetWidth, h = button.offsetHeight;
    let best = null;
    for (let step = 0; step < 24; step++) {
      const ux = Math.cos((step * Math.PI) / 12), uy = Math.sin((step * Math.PI) / 12);
      for (const gap of [2, 10, 20, 32]) {
        const x = cx + ux * (r + gap + (w / 2) * Math.abs(ux)) - w / 2;
        const y = cy + uy * (r + gap + (h / 2) * Math.abs(uy)) - h / 2;
        if (x < 6 || y < 2 || x + w > width - 6 || y + h > height - 2) continue;
        if (avoid.some((a) => x < a.right && x + w > a.left && y < a.bottom && y + h > a.top)) continue;
        let cost = gap * 0.16;
        for (const p of points) {
          if (p.px > x - 1 && p.px < x + w + 1 && p.py > y + 1 && p.py < y + h - 1) {
            cost += p.cluster === c ? 1.3 : 1;
          }
        }
        if (!best || cost < best.cost) best = { cost, x, y };
      }
    }
    if (!best) {
      button.remove();
      return null;
    }
    const label = {
      c, button, dx: best.x - cx, dy: best.y - cy, w, h,
      rect: { left: best.x - 5, top: best.y - 3, right: best.x + w + 5, bottom: best.y + h + 3 },
    };
    moveLabel(label);
    return label;
  }

  function moveLabel({ c, button, dx, dy, w, h }) {
    const g = geometry.get(c);
    const x = g.cx * view.k + view.x + dx, y = g.cy * view.k + view.y + dy;
    button.style.transform = `translate(${x}px,${y + canvas.offsetTop}px)`;
    button.style.visibility = x < 0 || y < -4 || x + w > width || y + h > height + 4 ? "hidden" : "";
  }

  function moveLabels() {
    labels.forEach(moveLabel);
    if (focusLabel) moveLabel(focusLabel);
  }

  function placeLabels() {
    labelsEl.textContent = "";
    labels = [];
    focusLabel = null;
    const origin = canvas.getBoundingClientRect();
    const area = (el, maxWidth = Infinity) => {
      const r = el.getBoundingClientRect();
      return {
        left: r.left - origin.left, top: r.top - origin.top - 4,
        right: Math.min(r.right, r.left + maxWidth) - origin.left, bottom: r.bottom - origin.top + 4,
      };
    };
    reserved = mobile ? [] : [area(headEl), area(footEl, 300)];
    if (zoomable) reserved.push(area(toolsEl));

    let list = topClusters.filter((c) => geometry.has(c));
    if (view.k > 1.6) {
      // 확대하면 화면 안의 작은 관심사 이름도 보여준다(이름이 겹치거나 "기타"인 것은 제외).
      const named = (c) => c === pinned || (!ambiguous.has(c) && keywordsOf(c)[0] !== "기타");
      const visible = ({ cx, cy }) => {
        const x = cx * view.k + view.x, y = cy * view.k + view.y;
        return x > 10 && y > 10 && x < width - 10 && y < height - 10;
      };
      list = [...geometry]
        .filter(([c, g]) => visible(g) && named(c))
        .sort((a, b) => (b[0] === pinned) - (a[0] === pinned) || b[1].n - a[1].n)
        .slice(0, mobile ? 7 : 12)
        .map(([c]) => c);
    }
    for (const c of list) {
      const label = placeLabel(c, [...reserved, ...labels.map((l) => l.rect)]);
      if (label) labels.push(label);
    }
    markLabels();
  }

  function markLabels() {
    const focus = focusedCluster();
    if (focusLabel && focusLabel.c !== focus) {
      focusLabel.button.remove();
      focusLabel = null;
    }
    if (focus != null && !focusLabel && geometry.has(focus) && !labels.some((l) => l.c === focus)) {
      focusLabel = placeLabel(focus, [...reserved, ...labels.map((l) => l.rect)]);
      if (focusLabel) {
        focusLabel.button.tabIndex = -1;
        focusLabel.button.style.pointerEvents = "none";
      }
    }
    labelsEl.querySelectorAll("button").forEach((button) => {
      const c = Number(button.dataset.mapCluster);
      button.classList.toggle("on", c === focus);
      button.classList.toggle("off", focus !== undefined && c !== focus);
      button.setAttribute("aria-pressed", String(c === pinned));
    });
  }

  // ===== 북마크 상세: umap 응답에는 이미지가 없어서 기존 cluster API를 cluster당 한 번만 불러 채운다 =====
  const requests = new Map();
  const loaded = new Map();
  function loadMembers(c) {
    const path = c == null ? "noise" : `clusters/${c}`;
    if (!requests.has(path)) {
      requests.set(path, fetch(`/api/interest-map/${path}`)
        .then((res) => {
          if (!res.ok) throw new Error("불러오기 실패: " + res.status);
          return res.json();
        })
        .then((list) => loaded.set(c, new Map(list.map((b) => [b.tweetId, b]))))
        .catch((err) => {
          console.error(err);
          requests.delete(path); // 다음에 다시 시도할 수 있게 한다
        }));
    }
    return requests.get(path);
  }
  const bookmarkOf = (p) => loaded.get(p.cluster)?.get(p.tweetId);
  const imageOf = (bookmark) => bookmark?.media?.find((m) => m.type === "photo")?.url || "";
  const imageHtml = (url) => (url ? `<img alt="" src="${escapeHtml(url)}">` : "");
  const textHtml = (p) => escapeHtml(p.text) || "내용이 없는 북마크입니다.";
  function dropBrokenImage(container, after) {
    container.querySelector("img")?.addEventListener("error", (e) => {
      e.target.remove();
      if (after) after();
    });
  }

  function renderCard(index) {
    const p = points[index], bookmark = bookmarkOf(p);
    const author = bookmark?.authorName ? `<p class="by">${escapeHtml(bookmark.authorName)}</p>` : "";
    cardEl.innerHTML = `${imageHtml(imageOf(bookmark))}<div class="in">${author}<p>${textHtml(p)}</p></div>`;
    dropBrokenImage(cardEl, () => positionCard(index));
    cardEl.hidden = false;
    positionCard(index);
  }

  // 화면 안에서, 고른 점과 그 관심사의 점을 가장 적게 가리는 자리를 고른다.
  function positionCard(index) {
    const p = points[index], w = cardEl.offsetWidth, h = cardEl.offsetHeight, gap = 18;
    const canvasTop = canvas.getBoundingClientRect().top;
    const minY = Math.max(0, -canvasTop) + 8;
    const maxY = Math.max(minY, Math.min(height, innerHeight - canvasTop) - 8 - h);
    const candidates = [
      [p.px + gap, p.py - 24], [p.px - gap - w, p.py - 24],
      [p.px + gap, p.py - h + 24], [p.px - gap - w, p.py - h + 24],
      [p.px - w / 2, p.py + gap], [p.px - w / 2, p.py - gap - h],
    ];
    let best = null;
    for (const [x, wantedY] of candidates) {
      const y = clamp(wantedY, minY, maxY);
      const covers = (q, margin) =>
        q.px > x - margin && q.px < x + w + margin && q.py > y - margin && q.py < y + h + margin;
      let cost = 0;
      if (x < 8 || x + w > width - 8) cost += 1e4;
      if (covers(p, 8)) cost += 5e3;
      for (const q of points) if (covers(q, 0)) cost += q.cluster === p.cluster ? 1 : 0.15;
      if (!best || cost < best.cost) best = { cost, x, y };
    }
    cardEl.style.left = clamp(best.x, 8, width - w - 8) + "px";
    cardEl.style.top = best.y + canvas.offsetTop + "px";
  }

  // ===== 하단 정보: 기본은 전체 수치, 관심사를 가리키면 관심사 정보, 손가락으로 점을 고르면 미리보기 =====
  let captionKey = "";
  function renderCaption() {
    const focus = focusedCluster();
    const key = tapIndex >= 0
      ? `tap:${tapIndex}:${loaded.has(points[tapIndex].cluster)}`
      : `cluster:${focus}:${pinned}:${nameOf(focus)}`;
    if (key === captionKey) return;
    captionKey = key;
    captionEl.classList.toggle("idle", focus === undefined && tapIndex < 0);

    if (tapIndex >= 0) {
      renderTapCaption(tapIndex);
    } else if (focus === undefined) {
      captionEl.innerHTML = `<p class="stats"><span>북마크 ${total.toLocaleString()}</span>`
        + `<span>관심사 ${clusterCount.toLocaleString()}</span><span>미분류 ${noiseCount.toLocaleString()}</span></p>`;
    } else {
      const rep = focus === null ? "" : representativeOf(focus);
      captionEl.innerHTML = `<p class="name">${escapeHtml(nameOf(focus))}</p>`
        + `<p>북마크 ${sizeOf(focus).toLocaleString()}개</p>`
        + (rep ? `<p class="rep"><span>대표 북마크</span> ${escapeHtml(rep)}</p>` : "")
        + (pinned !== null ? '<div class="row">'
          + '<button type="button" class="interest-map-link" data-action="open">북마크 모두 보기</button>'
          + '<button type="button" class="interest-map-link" data-action="clear">선택 해제</button></div>' : "");
    }
  }

  function renderTapCaption(index) {
    const p = points[index], bookmark = bookmarkOf(p);
    captionEl.innerHTML = `<div class="tap">${imageHtml(imageOf(bookmark))}<div>`
      + `<p class="by">${escapeHtml(bookmark?.authorName || nameOf(p.cluster))}</p>`
      + `<p class="rep">${textHtml(p)}</p></div></div><div class="row">`
      + `<a class="interest-map-link" target="_blank" rel="noopener" href="${escapeHtml(p.tweetUrl)}">원문 열기</a>`
      + (p.cluster == null ? "" : '<button type="button" class="interest-map-link" data-action="open">'
        + `${escapeHtml(shortNames.get(p.cluster))} 북마크 모두 보기</button>`) + "</div>";
    dropBrokenImage(captionEl);
    if (!loaded.has(p.cluster)) {
      loadMembers(p.cluster).then(() => { if (tapIndex === index) renderCaption(); });
    }
  }

  function renderLegend() {
    const top = topClusters.map((c) => `<button type="button" data-map-cluster="${c}">`
      + `<i style="--dot:${colorOf(c)}"></i>${escapeHtml(nameOf(c))}<span class="n">${sizeOf(c)}</span></button>`);
    legendEl.innerHTML = top.join("")
      + `<div><i style="--dot:${REST_COLOR}"></i>그 밖의 관심사 ${clusterCount - topClusters.length}개</div>`
      + '<div><i class="ring"></i>미분류</div>'
      + `<p>점 하나가 북마크 하나이고, 누르면 ${innerWidth <= 720 ? "미리보기가" : "원문이"} 열립니다. `
      + "가까이 있는 점일수록 내용이 비슷합니다. 점마다 다른 크기와 밝기에는 뜻이 없습니다.</p>";
  }

  // ===== 상태 바꾸기 =====
  function refresh() {
    markLabels();
    renderCaption();
    draw();
  }

  let leaveTimer = 0, cardTimer = 0;
  // 점 사이를 지날 때 미리보기가 깜빡이지 않도록, 사라질 때만 잠깐 기다린다.
  function hover(index, cluster) {
    clearTimeout(leaveTimer);
    const leaving = index < 0 && (cluster === undefined || hoverIndex >= 0);
    if (leaving) leaveTimer = setTimeout(() => setHover(index, cluster), 140);
    else setHover(index, cluster);
  }

  function setHover(index, cluster) {
    if (index === hoverIndex && cluster === hoverCluster) return;
    const pointChanged = index !== hoverIndex;
    hoverIndex = index;
    hoverCluster = cluster;
    if (cluster !== undefined) loadMembers(cluster);
    refresh();
    if (!pointChanged) return;

    clearTimeout(cardTimer);
    if (index < 0) {
      cardEl.hidden = true;
      return;
    }
    const pointCluster = points[index].cluster;
    const show = () => { if (hoverIndex === index) renderCard(index); };
    if (loaded.has(pointCluster)) {
      cardTimer = setTimeout(show, cardEl.hidden ? 60 : 0);
      return;
    }
    // 이미지가 금방 오면 한 번에 보여주고, 늦으면 글부터 보여준 뒤 채운다.
    const loading = loadMembers(pointCluster);
    Promise.race([loading, new Promise((resolve) => setTimeout(resolve, 300))]).then(() => {
      show();
      if (!loaded.has(pointCluster)) loading.then(show);
    });
  }

  function choose(cluster, zoom = true) {
    clearTimeout(leaveTimer);
    pinned = cluster;
    hoverCluster = undefined;
    hoverIndex = tapIndex = -1;
    cardEl.hidden = true;
    if (cluster !== null) loadMembers(cluster);
    refresh();
    if (!zoomable) return;
    if (zoom && cluster !== null) zoomToCluster(cluster);
    else if (view.k !== 1) placeLabels();
  }

  // 아래 목록에서 펼친 관심사가 있으면 같이 닫는다(닫히면 interest-map:select 이벤트가 돌아온다).
  function clearSelection() {
    document.querySelector(".interest-map-cluster-item.active")?.click();
    choose(null);
  }

  function openMembers() {
    const item = items.get(tapIndex >= 0 ? points[tapIndex].cluster : focusedCluster());
    if (item && !item.classList.contains("active")) {
      item.click();
      return;
    }
    document.getElementById("interest-map-selected-heading")
      .scrollIntoView({ behavior: reducedMotion.matches ? "auto" : "smooth" });
  }

  captionEl.addEventListener("click", (e) => {
    const action = e.target.closest("[data-action]")?.dataset.action;
    if (action === "clear") clearSelection();
    if (action === "open") openMembers();
  });

  toolsEl.addEventListener("click", (e) => {
    const action = e.target.closest("[data-zoom]")?.dataset.zoom;
    if (action === "in") zoomBy(1.8);
    if (action === "out") zoomBy(1 / 1.8);
    if (action === "all") {
      clearSelection();
      showOverview();
    }
  });

  legendEl.addEventListener("click", (e) => {
    const button = e.target.closest("[data-map-cluster]");
    if (button) choose(Number(button.dataset.mapCluster));
  });

  document.addEventListener("interest-map:select", (e) => {
    if (points.length) choose(e.detail.cluster);
  });

  document.addEventListener("interest-map:rename", (e) => {
    names[e.detail.cluster] = e.detail.name;
    buildShortNames();
    renderLegend();
    if (!points.length) return;
    placeLabels();
    renderCaption();
  });

  // ===== 마우스/터치 =====
  function nearest(x, y, radius, accept) {
    let index = -1, distance = radius;
    points.forEach((p, i) => {
      if (accept && !accept(p)) return;
      const d = Math.hypot(p.px - x, p.py - y);
      if (d < distance) {
        distance = d;
        index = i;
      }
    });
    return index;
  }

  function positionOf(e) {
    const rect = canvas.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  }

  // 붙어 있는 점 사이에서 선택이 튀지 않도록, 확실히 더 가까운 점이 있을 때만 바꾼다.
  function pickPoint(x, y) {
    const index = nearest(x, y, PICK_RADIUS);
    if (hoverIndex < 0 || index === hoverIndex) return index;
    const distance = (p) => Math.hypot(p.px - x, p.py - y);
    const current = distance(points[hoverIndex]);
    if (current < PICK_RADIUS && (index < 0 || current - distance(points[index]) < 1.5)) return hoverIndex;
    return index;
  }

  function pickRegion(x, y) {
    const index = nearest(x, y, 22, (p) => topColors.has(p.cluster));
    return index < 0 ? undefined : points[index].cluster;
  }

  const fingers = new Map();
  let gesture = null;
  let dragged = false;           // 방금 끝난 동작이 드래그였으면 뒤따르는 click을 무시한다
  let pointerType = "mouse";
  const onMap = (e) => e.target === canvas || e.target.closest?.(".interest-map-label");

  function startGesture() {
    gesture = fingers.size ? { fingers: [...fingers.values()], view: { ...view } } : null;
  }

  stage.addEventListener("pointerdown", (e) => {
    if (!onMap(e)) return;
    pointerType = e.pointerType;
    if (!zoomable) return;
    if (!fingers.size) dragged = false;
    fingers.set(e.pointerId, positionOf(e));
    startGesture();
  });

  stage.addEventListener("pointermove", (e) => {
    if (!points.length) return;
    if (!fingers.has(e.pointerId)) {
      if (e.pointerType !== "mouse" || e.target !== canvas) return;
      const [x, y] = positionOf(e);
      const index = pickPoint(x, y);
      const cluster = index >= 0 ? points[index].cluster : pickRegion(x, y);
      canvas.style.cursor = index >= 0 || cluster !== undefined ? "pointer" : "";
      hover(index, cluster);
      return;
    }

    fingers.set(e.pointerId, positionOf(e));
    const now = [...fingers.values()];
    if (!gesture || gesture.fingers.length !== now.length) {
      startGesture();
      return;
    }
    const pinching = now.length > 1;
    const center = (f) => (f.length > 1 ? [(f[0][0] + f[1][0]) / 2, (f[0][1] + f[1][1]) / 2] : f[0]);
    const spread = (f) => Math.hypot(f[0][0] - f[1][0], f[0][1] - f[1][1]) || 1;
    const from = center(gesture.fingers), to = center(now);
    if (!pinching && !dragged && Math.hypot(to[0] - from[0], to[1] - from[1]) < 7) return;
    if (!pinching && gesture.view.k <= 1.01) {
      dragged = true; // 전체 지도에서는 페이지 스크롤에 맡긴다
      return;
    }
    if (!dragged) {
      try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* 이미 끝난 터치 */ }
    }
    dragged = true;
    tween = null;
    const start = gesture.view;
    const k = clamp(start.k * (pinching ? spread(now) / spread(gesture.fingers) : 1), 1, MAX_ZOOM);
    const ratio = k / start.k;
    setView({ k, x: to[0] - (from[0] - start.x) * ratio, y: to[1] - (from[1] - start.y) * ratio });
    draw();
  });

  function endPointer(e) {
    if (!fingers.delete(e.pointerId)) return;
    startGesture();
    if (!fingers.size && dragged && points.length) placeLabels();
  }
  stage.addEventListener("pointerup", endPointer);
  stage.addEventListener("pointercancel", endPointer);
  // 두 손가락은 페이지 이동이 아니라 지도 확대에만 쓴다.
  stage.addEventListener("touchmove", (e) => {
    if (e.touches.length > 1 && e.cancelable) e.preventDefault();
  }, { passive: false });
  canvas.addEventListener("pointerleave", (e) => {
    if (e.pointerType === "mouse") hover(-1, undefined);
  });

  canvas.addEventListener("click", (e) => {
    if (dragged) {
      dragged = false;
      return;
    }
    if (!points.length) return;
    const [x, y] = positionOf(e);
    if (pointerType === "mouse" && !mobile) clickWithMouse(x, y);
    else if (view.k < 1.6) tapOverview(x, y);
    else tapPoint(x, y);
  });

  const openOriginal = (p) => window.open(p.tweetUrl, "_blank", "noopener");

  function clickWithMouse(x, y) {
    const index = pickPoint(x, y);
    if (index >= 0) {
      openOriginal(points[index]);
      return;
    }
    const cluster = pickRegion(x, y);
    choose(cluster === undefined || cluster === pinned ? null : cluster, false);
  }

  // 전체 지도에서는 점이 촘촘해 하나를 고르기 어려우므로 관심사를 고르고 그곳으로 확대한다.
  function tapOverview(x, y) {
    const top = nearest(x, y, 20, (p) => topColors.has(p.cluster));
    const index = top >= 0 ? top : nearest(x, y, 26, (p) => p.cluster != null);
    choose(index < 0 ? null : points[index].cluster);
  }

  function tapPoint(x, y) {
    const index = nearest(x, y, TAP_RADIUS);
    tapIndex = index;
    if (index >= 0) {
      pinned = points[index].cluster;
      hoverCluster = pinned === null ? null : undefined;
    }
    refresh();
    if (index < 0) return;
    // 아래 미리보기에 가려지면 지도를 올려 고른 점이 보이게 한다.
    requestAnimationFrame(() => {
      const captionTop = captionEl.getBoundingClientRect().top - canvas.getBoundingClientRect().top;
      const limit = Math.min(height, captionTop) - 30, p = points[index];
      if (p.py > limit) animateTo({ k: view.k, x: view.x, y: view.y - (p.py - limit) });
    });
  }

  // ===== 키보드: 방향키로 가까운 점으로 옮기고 Enter로 원문을 연다 =====
  const DIRECTIONS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  canvas.addEventListener("keydown", (e) => {
    if (!points.length) return;
    if (e.key === "Escape") {
      setHover(-1, undefined);
      clearSelection();
      if (zoomable) showOverview();
      return;
    }
    if (e.key === "Enter" && hoverIndex >= 0) {
      openOriginal(points[hoverIndex]);
      return;
    }
    if (zoomable && (e.key === "+" || e.key === "-")) {
      zoomBy(e.key === "+" ? 1.8 : 1 / 1.8);
      return;
    }
    const direction = DIRECTIONS[e.key];
    if (!direction) return;
    e.preventDefault();
    clearTimeout(leaveTimer);
    const from = points[hoverIndex] || { px: width / 2, py: height / 2 };
    let next = -1, shortest = Infinity;
    points.forEach((p, i) => {
      const dx = p.px - from.px, dy = p.py - from.py;
      const forward = dx * direction[0] + dy * direction[1];
      const sideways = Math.abs(dx * direction[1]) + Math.abs(dy * direction[0]);
      if (i === hoverIndex || forward <= 0.5) return;
      if (forward + sideways * 2.2 < shortest) {
        shortest = forward + sideways * 2.2;
        next = i;
      }
    });
    if (next < 0) return;
    const p = points[next];
    setHover(next, p.cluster);
    canvas.setAttribute("aria-label", `${nameOf(p.cluster)}. ${p.text} Enter로 원문을 엽니다.`);
  });
  canvas.addEventListener("blur", () => hover(-1, undefined));

  // ===== 시작 =====
  let resizeTimer = 0, lastWidth = 0;
  addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      // 모바일 주소창이 접힐 때 생기는 높이 변화로는 다시 배치하지 않는다.
      if (!points.length || (mobile && innerWidth === lastWidth)) return;
      lastWidth = innerWidth;
      hoverIndex = tapIndex = -1;
      cardEl.hidden = true;
      layout();
      renderLegend();
      refresh();
    }, 120);
  });

  buildShortNames();
  renderCaption();
  renderLegend();
  fetch("/api/interest-map/umap")
    .then((res) => {
      if (!res.ok) throw new Error("UMAP 불러오기 실패: " + res.status);
      return res.json();
    })
    .then(async (data) => {
      await document.fonts.ready; // 라벨과 제목 크기를 재기 전에 글꼴을 기다린다
      points = data.map((p) => ({ ...p, h1: hash(p.tweetId, 1), h2: hash(p.tweetId, 2) }));
      points.forEach((p) => { p.alpha = baseAlpha(p); });
      lastWidth = innerWidth;
      layout();
      revealStart = performance.now();
      draw();
    })
    .catch((err) => {
      console.error(err);
      captionEl.textContent = "지도를 불러오지 못했습니다. 새로고침해 주세요.";
    });
})();
