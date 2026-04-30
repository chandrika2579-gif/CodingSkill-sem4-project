/* =====================================================================
   Balloon Burst Optimizer — Main Game Logic
   Pure vanilla JavaScript. No frameworks. No build step.

   Sections:
     1. Constants & state
     2. Audio (synthesized via Web Audio API)
     3. Balloon generator (per level, with lane packing)
     4. Greedy algorithm + scoring
     5. SVG rendering (boards, balloons, axis)
     6. Interaction (hover preview, shoot arrow, particles)
     7. Game modes (Play / AI / Compare)
     8. Level progression + persistence
     9. UI wiring (header, HUD, overlays, buttons)
    10. Bootstrap
===================================================================== */


/* ---------- 1. Constants & state ---------- */

const SVG_NS = "http://www.w3.org/2000/svg";

const X_MIN = 0;
const X_MAX = 100;
const PAD_X = 28;
const PAD_TOP = 24;
const PAD_BOTTOM = 38;

const COLORS = [
  { fill: "#f472b6", glow: "#f472b6" }, // pink
  { fill: "#22d3ee", glow: "#22d3ee" }, // cyan
  { fill: "#a3e635", glow: "#a3e635" }, // lime
  { fill: "#fb923c", glow: "#fb923c" }, // amber
  { fill: "#a855f7", glow: "#a855f7" }, // violet
  { fill: "#facc15", glow: "#facc15" }, // gold
];

const STORAGE_KEY = "balloon-burst-progress-v1";

const state = {
  level: 1,
  unlockedLevel: 1,
  score: 0,
  mode: "play",         // 'play' | 'ai' | 'compare'
  balloons: [],         // master list for the level
  optimal: 0,
  bestScores: {},       // levelNumber -> best arrows used
  // play board live state
  play: {
    arrows: 0,
    balloons: [],
  },
  // ai board live state (compare mode)
  ai: {
    arrows: 0,
    balloons: [],
    running: false,
  },
  cleared: false,
};

const els = {};


/* ---------- 2. Audio (synthesized) ---------- */

let audioCtx = null;
function getAudio() {
  if (audioCtx) return audioCtx;
  try {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  } catch {
    audioCtx = null;
  }
  return audioCtx;
}

function playPop() {
  const ctx = getAudio();
  if (!ctx) return;
  const t = ctx.currentTime;

  // body of the pop: short pitched blip
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "triangle";
  osc.frequency.setValueAtTime(720 + Math.random() * 180, t);
  osc.frequency.exponentialRampToValueAtTime(180, t + 0.12);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(0.22, t + 0.005);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
  osc.connect(gain).connect(ctx.destination);
  osc.start(t);
  osc.stop(t + 0.18);

  // a tiny noise tail
  const buf = ctx.createBuffer(1, 1024, ctx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / data.length);
  const noise = ctx.createBufferSource();
  noise.buffer = buf;
  const ng = ctx.createGain();
  ng.gain.setValueAtTime(0.05, t);
  ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.08);
  noise.connect(ng).connect(ctx.destination);
  noise.start(t);
  noise.stop(t + 0.1);
}

function playArrow() {
  const ctx = getAudio();
  if (!ctx) return;
  const t = ctx.currentTime;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "sawtooth";
  osc.frequency.setValueAtTime(180, t);
  osc.frequency.exponentialRampToValueAtTime(820, t + 0.13);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(0.06, t + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.15);
  osc.connect(gain).connect(ctx.destination);
  osc.start(t);
  osc.stop(t + 0.16);
}


/* ---------- 3. Balloon generator ---------- */

let _idCounter = 0;
function nextId() {
  _idCounter += 1;
  return `b-${_idCounter}`;
}

// seeded RNG so each level is deterministic per level number
function mulberry32(seed) {
  return function () {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function levelConfig(level) {
  if (level === 1) return { count: 5,  minLen: 6,  maxLen: 14, bias: "low" };
  if (level === 2) return { count: 9,  minLen: 8,  maxLen: 22, bias: "mid" };
  if (level === 3) return { count: 14, minLen: 8,  maxLen: 28, bias: "high" };
  // Level 4+: scales up, capped, with trick long balloons
  const count = Math.min(22, 14 + (level - 3) * 2);
  return { count, minLen: 6, maxLen: 34, bias: "trick" };
}

// Pack balloons into vertical lanes so overlapping ones don't visually collide.
function assignLanes(balloons) {
  const lanes = []; // each lane = max end so far placed
  const sorted = [...balloons].sort((a, b) => a.start - b.start);
  for (const b of sorted) {
    let placed = false;
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i] < b.start) {
        b.lane = i;
        lanes[i] = b.end;
        placed = true;
        break;
      }
    }
    if (!placed) {
      b.lane = lanes.length;
      lanes.push(b.end);
    }
  }
  return lanes.length;
}

function generateBalloons(level) {
  _idCounter = 0;
  const cfg = levelConfig(level);
  const rand = mulberry32(level * 9173 + 7);
  const balloons = [];

  for (let i = 0; i < cfg.count; i++) {
    const len = cfg.minLen + Math.floor(rand() * (cfg.maxLen - cfg.minLen + 1));
    const maxStart = X_MAX - len;
    const start = Math.floor(rand() * (maxStart + 1));
    const end = start + len;
    balloons.push({
      id: nextId(),
      start,
      end,
      color: COLORS[i % COLORS.length],
      popped: false,
      lane: 0,
    });
  }

  // Trick cases on hard levels: a couple of very long balloons spanning many shorts
  if (cfg.bias === "trick") {
    for (let k = 0; k < 2; k++) {
      const start = Math.floor(rand() * 30);
      const end = Math.min(X_MAX, start + 50 + Math.floor(rand() * 25));
      balloons.push({
        id: nextId(),
        start,
        end,
        color: COLORS[(balloons.length + k) % COLORS.length],
        popped: false,
        lane: 0,
      });
    }
  }

  assignLanes(balloons);
  return balloons;
}


/* ---------- 4. Greedy algorithm + scoring ---------- */

// Returns the x positions of arrows in an optimal greedy solution.
function greedySolution(balloons) {
  if (balloons.length === 0) return [];
  const sorted = [...balloons].sort((a, b) => a.end - b.end);
  const arrows = [];
  let arrow = sorted[0].end;
  arrows.push(arrow);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].start > arrow) {
      arrow = sorted[i].end;
      arrows.push(arrow);
    }
  }
  return arrows;
}

function computeOptimalCount(balloons) {
  return greedySolution(balloons).length;
}

function balloonsHitAt(balloons, x) {
  return balloons.filter((b) => !b.popped && b.start <= x && x <= b.end);
}

function calculateEfficiency(used, optimal) {
  if (used <= 0) return 0;
  return Math.round((optimal / used) * 100);
}

function getStars(used, optimal) {
  if (used <= optimal) return 3;
  if (used <= optimal + 1) return 2;
  return 1;
}

function getMessage(stars) {
  if (stars >= 3) return "Perfect Strategy";
  if (stars === 2) return "Almost Optimal";
  return "Try Again";
}


/* ---------- 5. SVG rendering ---------- */

// Convert game x [0..100] to SVG coordinate
function toSvgX(svgWidth, x) {
  const usable = svgWidth - PAD_X * 2;
  return PAD_X + (x / X_MAX) * usable;
}
function toSvgXInverse(svgWidth, sx) {
  const usable = svgWidth - PAD_X * 2;
  const v = ((sx - PAD_X) / usable) * X_MAX;
  return Math.max(X_MIN, Math.min(X_MAX, v));
}
function laneY(svgHeight, lane, totalLanes) {
  const usable = svgHeight - PAD_TOP - PAD_BOTTOM;
  const slots = Math.max(totalLanes, 4);
  const step = usable / (slots + 1);
  return PAD_TOP + step * (lane + 1);
}

function setAttrs(el, attrs) {
  for (const k in attrs) el.setAttribute(k, attrs[k]);
  return el;
}
function svg(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  return setAttrs(el, attrs);
}

// One board owns its SVG, balloon list, and renderers
function createBoard({ label, interactive }) {
  const wrap = document.createElement("div");
  wrap.className = "board";

  if (label) {
    const tag = document.createElement("div");
    tag.className = `board-label ${label.toLowerCase()}`;
    tag.textContent = label;
    wrap.appendChild(tag);
  }

  const sv = svg("svg", { class: "field-svg", preserveAspectRatio: "none" });
  wrap.appendChild(sv);

  const board = {
    wrap,
    svg: sv,
    label: label || "",
    interactive: !!interactive,
    balloons: [],          // active balloons (clones)
    totalLanes: 1,
    aimLayer: null,
    arrowLayer: null,
    fxLayer: null,
    balloonLayer: null,
    axisLayer: null,
    onShoot: null,         // callback(x)
    width: 800,
    height: 460,
  };

  // resize observer keeps coordinate math accurate
  const ro = new ResizeObserver(() => layoutBoard(board));
  ro.observe(sv);

  if (interactive) bindBoardInteraction(board);
  return board;
}

function layoutBoard(board) {
  const rect = board.svg.getBoundingClientRect();
  board.width = Math.max(320, rect.width);
  board.height = Math.max(180, rect.height);
  board.svg.setAttribute("viewBox", `0 0 ${board.width} ${board.height}`);
  renderBoardStatic(board);
}

function clearChildren(el) { while (el.firstChild) el.removeChild(el.firstChild); }

function renderBoardStatic(board) {
  clearChildren(board.svg);

  // defs: per-balloon glow filter (single shared filter via feGaussianBlur)
  const defs = svg("defs");
  const filter = svg("filter", { id: "balloon-glow", x: "-50%", y: "-50%", width: "200%", height: "200%" });
  filter.appendChild(svg("feGaussianBlur", { stdDeviation: "3", result: "blur" }));
  const merge = svg("feMerge");
  merge.appendChild(svg("feMergeNode", { in: "blur" }));
  merge.appendChild(svg("feMergeNode", { in: "SourceGraphic" }));
  filter.appendChild(merge);
  defs.appendChild(filter);
  board.svg.appendChild(defs);

  // axis
  const axis = svg("g", { class: "axis" });
  const axisY = board.height - PAD_BOTTOM + 16;
  axis.appendChild(svg("line", {
    class: "axis-line",
    x1: PAD_X, y1: axisY, x2: board.width - PAD_X, y2: axisY,
  }));
  for (let v = 0; v <= X_MAX; v += 10) {
    const x = toSvgX(board.width, v);
    axis.appendChild(svg("line", {
      class: "axis-tick", x1: x, y1: axisY - 4, x2: x, y2: axisY + 4,
    }));
    if (v % 20 === 0) {
      const lbl = svg("text", { class: "axis-label", x: x, y: axisY + 16, "text-anchor": "middle" });
      lbl.textContent = String(v);
      axis.appendChild(lbl);
    }
  }
  board.axisLayer = axis;
  board.svg.appendChild(axis);

  // layers
  board.balloonLayer = svg("g", { class: "balloons-layer" });
  board.arrowLayer   = svg("g", { class: "arrows-layer" });
  board.fxLayer      = svg("g", { class: "fx-layer" });
  board.aimLayer     = svg("g", { class: "aim-layer" });
  board.svg.appendChild(board.balloonLayer);
  board.svg.appendChild(board.arrowLayer);
  board.svg.appendChild(board.fxLayer);
  board.svg.appendChild(board.aimLayer);

  renderBalloons(board);
}

function renderBalloons(board) {
  clearChildren(board.balloonLayer);
  for (const b of board.balloons) {
    if (b.popped) continue;
    const x1 = toSvgX(board.width, b.start);
    const x2 = toSvgX(board.width, b.end);
    const y  = laneY(board.height, b.lane, board.totalLanes);
    const w  = Math.max(22, x2 - x1);
    const h  = 22;

    const g = svg("g", { class: "balloon-group", "data-id": b.id });
    g.style.color = b.color.glow;

    // tether
    g.appendChild(svg("path", {
      class: "balloon-string",
      d: `M ${(x1 + x2) / 2} ${y + h / 2} q -2 14 4 28`,
    }));

    // body (rounded rectangle)
    const rect = svg("rect", {
      class: "balloon-body",
      x: x1, y: y - h / 2,
      width: w, height: h,
      rx: h / 2, ry: h / 2,
      fill: b.color.fill,
      filter: "url(#balloon-glow)",
    });
    g.appendChild(rect);

    // highlight stripe
    g.appendChild(svg("rect", {
      x: x1 + 6, y: y - h / 2 + 4,
      width: Math.max(8, w / 3), height: 4,
      rx: 2, ry: 2,
      fill: "rgba(255,255,255,0.5)",
    }));

    // label if wide enough
    if (w > 56) {
      const t = svg("text", {
        class: "balloon-label",
        x: (x1 + x2) / 2, y: y + 3,
        "text-anchor": "middle",
      });
      t.textContent = `[${b.start},${b.end}]`;
      g.appendChild(t);
    }

    // floating animation via SMIL (smooth, no JS rAF needed)
    const animate = svg("animateTransform", {
      attributeName: "transform",
      type: "translate",
      values: "0 0; 0 -3.5; 0 0",
      dur: `${2.4 + (b.lane % 4) * 0.3}s`,
      begin: `${(parseInt(b.id.split("-")[1], 10) % 7) * 0.18}s`,
      repeatCount: "indefinite",
    });
    g.appendChild(animate);

    board.balloonLayer.appendChild(g);
  }
}

function highlightHits(board, x) {
  const hitIds = new Set(balloonsHitAt(board.balloons, x).map((b) => b.id));
  const groups = board.balloonLayer.querySelectorAll(".balloon-group");
  groups.forEach((g) => {
    const id = g.getAttribute("data-id");
    g.classList.toggle("hovered", hitIds.has(id));
  });
  return hitIds.size;
}

function clearAim(board) {
  clearChildren(board.aimLayer);
  const groups = board.balloonLayer.querySelectorAll(".balloon-group");
  groups.forEach((g) => g.classList.remove("hovered"));
}

function drawAim(board, x) {
  clearChildren(board.aimLayer);
  const sx = toSvgX(board.width, x);
  const top = PAD_TOP - 8;
  const bot = board.height - PAD_BOTTOM + 12;
  board.aimLayer.appendChild(svg("line", {
    class: "aim-line", x1: sx, y1: top, x2: sx, y2: bot,
  }));

  const count = highlightHits(board, x);

  // floating count badge at top of aim line
  const bw = 64, bh = 22;
  const bx = Math.max(PAD_X, Math.min(board.width - PAD_X - bw, sx - bw / 2));
  const by = 4;
  board.aimLayer.appendChild(svg("rect", {
    class: "aim-badge-bg", x: bx, y: by, width: bw, height: bh, rx: 11, ry: 11,
  }));
  const t = svg("text", {
    class: "aim-badge-text",
    x: bx + bw / 2, y: by + 15,
    "text-anchor": "middle",
  });
  t.textContent = `Pops: ${count}`;
  board.aimLayer.appendChild(t);
}


/* ---------- 6. Interaction ---------- */

function bindBoardInteraction(board) {
  board.svg.addEventListener("mousemove", (e) => {
    if (state.mode === "ai") { clearAim(board); return; }
    const pt = svgPointer(board.svg, e);
    const gx = toSvgXInverse(board.width, pt.x);
    drawAim(board, gx);
  });
  board.svg.addEventListener("mouseleave", () => clearAim(board));
  board.svg.addEventListener("click", (e) => {
    if (state.mode === "ai") return;
    const pt = svgPointer(board.svg, e);
    const gx = toSvgXInverse(board.width, pt.x);
    if (board.onShoot) board.onShoot(gx);
  });
}

function svgPointer(sv, e) {
  const rect = sv.getBoundingClientRect();
  return { x: e.clientX - rect.left, y: e.clientY - rect.top };
}

// Animate an arrow flying upward through gx. Pops everything it passes.
function shootArrow(board, gx, { onDone, onPop } = {}) {
  playArrow();
  const sx = toSvgX(board.width, gx);
  const startY = board.height - PAD_BOTTOM + 6;
  const endY = PAD_TOP - 12;

  // arrow as a small group
  const ag = svg("g", { class: "arrow-shape", transform: `translate(${sx}, ${startY})` });
  // shaft
  ag.appendChild(svg("rect", { x: -1.5, y: 0, width: 3, height: 26, fill: "#facc15", rx: 1.5 }));
  // head
  ag.appendChild(svg("polygon", { points: "0,-12 -7,4 7,4", fill: "#facc15" }));
  // fletching
  ag.appendChild(svg("polygon", { points: "-6,26 0,18 6,26 0,22", fill: "#fb923c" }));
  board.arrowLayer.appendChild(ag);

  // determine which balloons get popped along the way
  const hits = balloonsHitAt(board.balloons, gx).sort((a, b) => {
    const ya = laneY(board.height, a.lane, board.totalLanes);
    const yb = laneY(board.height, b.lane, board.totalLanes);
    return yb - ya; // bottom-most first
  });

  const duration = 260;
  const t0 = performance.now();
  function tick(now) {
    const t = Math.min(1, (now - t0) / duration);
    const ease = 1 - Math.pow(1 - t, 2.2);
    const cy = startY + (endY - startY) * ease;
    ag.setAttribute("transform", `translate(${sx}, ${cy})`);

    // pop balloons whose y is below current arrow tip
    while (hits.length) {
      const next = hits[0];
      const ny = laneY(board.height, next.lane, board.totalLanes);
      if (cy <= ny + 4) {
        hits.shift();
        popBalloon(board, next);
        if (onPop) onPop(next);
      } else break;
    }

    if (t < 1) requestAnimationFrame(tick);
    else {
      ag.remove();
      if (onDone) onDone();
    }
  }
  requestAnimationFrame(tick);
}

function popBalloon(board, balloon) {
  if (balloon.popped) return;
  balloon.popped = true;
  playPop();
  const g = board.balloonLayer.querySelector(`[data-id="${balloon.id}"]`);
  if (g) {
    g.classList.add("popped");
    setTimeout(() => g.remove(), 360);
  }
  // particles
  const cx = toSvgX(board.width, (balloon.start + balloon.end) / 2);
  const cy = laneY(board.height, balloon.lane, board.totalLanes);
  spawnParticles(board, cx, cy, balloon.color.fill);
}

function spawnParticles(board, cx, cy, color) {
  const n = 8;
  for (let i = 0; i < n; i++) {
    const angle = (Math.PI * 2 * i) / n + Math.random() * 0.4;
    const dist = 22 + Math.random() * 18;
    const dx = Math.cos(angle) * dist;
    const dy = Math.sin(angle) * dist;
    const c = svg("circle", {
      class: "particle",
      cx: cx, cy: cy, r: 2.4 + Math.random() * 1.4,
      fill: color, opacity: 0.95,
    });
    board.fxLayer.appendChild(c);
    const t0 = performance.now();
    const dur = 460 + Math.random() * 140;
    function step(now) {
      const t = Math.min(1, (now - t0) / dur);
      c.setAttribute("cx", cx + dx * t);
      c.setAttribute("cy", cy + dy * t + 18 * t * t);
      c.setAttribute("opacity", 0.95 * (1 - t));
      if (t < 1) requestAnimationFrame(step);
      else c.remove();
    }
    requestAnimationFrame(step);
  }
}


/* ---------- 7. Game modes ---------- */

let playBoard = null;
let aiBoard = null;

function buildBoardsForMode() {
  els.boards.innerHTML = "";
  els.boards.classList.toggle("compare", state.mode === "compare");
  document.body.classList.toggle("compare-mode", state.mode === "compare");

  if (state.mode === "compare") {
    playBoard = createBoard({ label: "You",   interactive: true });
    aiBoard   = createBoard({ label: "AI",    interactive: false });
    els.boards.appendChild(playBoard.wrap);
    els.boards.appendChild(aiBoard.wrap);
  } else {
    playBoard = createBoard({ label: "",      interactive: state.mode !== "ai" });
    aiBoard = null;
    els.boards.appendChild(playBoard.wrap);
  }

  playBoard.onShoot = (gx) => {
    if (state.cleared) return;
    state.play.arrows += 1;
    shootArrow(playBoard, gx, { onDone: () => checkClear() });
    updateHud();
  };

  // attach balloons (deep clone so each board has independent popped state)
  const cloneBalloons = () => state.balloons.map((b) => ({ ...b, popped: false }));
  state.play.balloons = cloneBalloons();
  state.play.arrows = 0;

  playBoard.balloons = state.play.balloons;
  playBoard.totalLanes = Math.max(...state.balloons.map((b) => b.lane)) + 1;
  // initial layout (will trigger renderBoardStatic via observer)
  requestAnimationFrame(() => layoutBoard(playBoard));

  if (aiBoard) {
    state.ai.balloons = cloneBalloons();
    state.ai.arrows = 0;
    state.ai.running = false;
    aiBoard.balloons = state.ai.balloons;
    aiBoard.totalLanes = playBoard.totalLanes;
    requestAnimationFrame(() => layoutBoard(aiBoard));
  }

  // mode-specific UI
  els.aiRunBtn.hidden = !(state.mode === "ai" || state.mode === "compare");
  if (state.mode === "play")    els.modeHint.textContent = "Hover to aim. Click to shoot an arrow.";
  if (state.mode === "ai")      els.modeHint.textContent = "Watch the greedy algorithm solve it step-by-step.";
  if (state.mode === "compare") els.modeHint.textContent = "Play the top board, then run the AI to compare.";

  state.cleared = false;
  els.nextLevelBtn.disabled = state.cleared === false;
  updateHud();
}

function checkClear() {
  const remaining = state.play.balloons.filter((b) => !b.popped).length;
  if (remaining === 0 && !state.cleared) {
    state.cleared = true;
    onLevelCleared();
  }
  updateHud();
}

function runAi(board, balloons, betweenMs = 600) {
  return new Promise((resolve) => {
    const arrows = greedySolution(balloons);
    let i = 0;
    const fireNext = () => {
      if (i >= arrows.length) return resolve();
      const x = arrows[i++];
      // pre-highlight the balloons it will hit
      drawAim(board, x);
      setTimeout(() => {
        clearAim(board);
        shootArrow(board, x, { onDone: () => setTimeout(fireNext, betweenMs - 260) });
      }, 240);
    };
    fireNext();
  });
}

async function handleRunAi() {
  if (state.mode === "ai") {
    state.play.arrows = 0;
    state.play.balloons = state.balloons.map((b) => ({ ...b, popped: false }));
    playBoard.balloons = state.play.balloons;
    renderBalloons(playBoard);
    state.cleared = false;
    updateHud();

    const arrows = greedySolution(state.balloons);
    state.play.arrows = arrows.length;
    updateHud();
    await runAi(playBoard, state.play.balloons, 580);
    state.cleared = true;
    onLevelCleared();
  } else if (state.mode === "compare") {
    if (state.ai.running) return;
    state.ai.running = true;
    state.ai.balloons = state.balloons.map((b) => ({ ...b, popped: false }));
    aiBoard.balloons = state.ai.balloons;
    renderBalloons(aiBoard);
    const arrows = greedySolution(state.balloons);
    state.ai.arrows = arrows.length;
    updateHud();
    await runAi(aiBoard, state.ai.balloons, 520);
    state.ai.running = false;
  }
}


/* ---------- 8. Level progression + persistence ---------- */

function loadProgress() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const data = JSON.parse(raw);
    state.unlockedLevel = Math.max(1, data.unlockedLevel || 1);
    state.bestScores = data.bestScores || {};
    state.score = data.score || 0;
  } catch { /* ignore */ }
}

function saveProgress() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      unlockedLevel: state.unlockedLevel,
      bestScores: state.bestScores,
      score: state.score,
    }));
  } catch { /* ignore */ }
}

function loadLevel(level) {
  state.level = level;
  state.balloons = generateBalloons(level);
  state.optimal = computeOptimalCount(state.balloons);
  buildBoardsForMode();
  els.levelLabel.textContent = String(level);
  els.optimal.textContent = String(state.optimal);
  els.efficiency.textContent = "—";
  closeOverlay();
}

function onLevelCleared() {
  const used = state.play.arrows;
  const opt = state.optimal;
  const stars = getStars(used, opt);
  const eff = calculateEfficiency(used, opt);

  // score: base 100 per star + bonus when matching optimal
  const gained = 100 * stars + Math.max(0, (opt - Math.max(0, used - opt)) * 25);
  state.score += gained;

  const prevBest = state.bestScores[state.level];
  if (prevBest === undefined || used < prevBest) state.bestScores[state.level] = used;

  state.unlockedLevel = Math.max(state.unlockedLevel, state.level + 1);
  saveProgress();

  // Update header score with quick count-up
  animateNumber(els.scoreLabel, state.score - gained, state.score, 600);

  els.nextLevelBtn.disabled = false;
  showLevelOverlay({ used, opt, eff, stars });
}

function animateNumber(el, from, to, duration = 500) {
  const t0 = performance.now();
  function step(now) {
    const t = Math.min(1, (now - t0) / duration);
    const v = Math.round(from + (to - from) * (1 - Math.pow(1 - t, 3)));
    el.textContent = String(v);
    if (t < 1) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}


/* ---------- 9. UI wiring ---------- */

function updateHud() {
  els.arrowsUsed.textContent = String(state.play.arrows);
  const remaining = state.play.balloons.filter((b) => !b.popped).length;
  els.remaining.textContent = String(remaining);
  els.optimal.textContent = String(state.optimal);
  if (state.play.arrows > 0) {
    els.efficiency.textContent = `${calculateEfficiency(state.play.arrows, state.optimal)}%`;
  } else {
    els.efficiency.textContent = "—";
  }
  if (els.aiArrows) els.aiArrows.textContent = String(state.ai.arrows || 0);
}

function showLevelOverlay({ used, opt, eff, stars }) {
  els.overlayTitle.textContent = "Level Complete";
  els.overlaySubtitle.textContent = getMessage(stars);
  els.oUser.textContent = String(used);
  els.oOpt.textContent = String(opt);
  els.oEff.textContent = `${eff}%`;
  const starEls = els.stars.querySelectorAll(".star");
  starEls.forEach((s) => s.classList.remove("on"));
  els.levelOverlay.hidden = false;
  starEls.forEach((s, i) => setTimeout(() => { if (i < stars) s.classList.add("on"); }, 220 + i * 180));
}

function closeOverlay() {
  els.levelOverlay.hidden = true;
}

function setMode(mode) {
  state.mode = mode;
  document.querySelectorAll(".seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.mode === mode);
  });
  loadLevel(state.level);
}

function bindUi() {
  els.boards = document.getElementById("boards");
  els.levelLabel = document.getElementById("levelLabel");
  els.scoreLabel = document.getElementById("scoreLabel");
  els.arrowsUsed = document.getElementById("arrowsUsed");
  els.remaining = document.getElementById("remaining");
  els.optimal = document.getElementById("optimal");
  els.efficiency = document.getElementById("efficiency");
  els.aiArrows = document.getElementById("aiArrows");
  els.aiRunBtn = document.getElementById("aiRunBtn");
  els.restartBtn = document.getElementById("restartBtn");
  els.nextLevelBtn = document.getElementById("nextLevelBtn");
  els.modeHint = document.getElementById("modeHint");

  els.levelOverlay = document.getElementById("levelOverlay");
  els.overlayTitle = document.getElementById("overlayTitle");
  els.overlaySubtitle = document.getElementById("overlaySubtitle");
  els.stars = document.getElementById("stars");
  els.oUser = document.getElementById("oUser");
  els.oOpt = document.getElementById("oOpt");
  els.oEff = document.getElementById("oEff");
  els.overlayReplay = document.getElementById("overlayReplay");
  els.overlayNext = document.getElementById("overlayNext");

  els.helpBtn = document.getElementById("helpBtn");
  els.helpOverlay = document.getElementById("helpOverlay");
  els.helpClose = document.getElementById("helpClose");

  document.querySelectorAll(".seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => setMode(btn.dataset.mode));
  });

  els.restartBtn.addEventListener("click", () => loadLevel(state.level));
  els.nextLevelBtn.addEventListener("click", () => loadLevel(state.level + 1));
  els.aiRunBtn.addEventListener("click", () => handleRunAi());
  els.overlayReplay.addEventListener("click", () => loadLevel(state.level));
  els.overlayNext.addEventListener("click", () => loadLevel(state.level + 1));

  els.helpBtn.addEventListener("click", () => { els.helpOverlay.hidden = false; });
  els.helpClose.addEventListener("click", () => { els.helpOverlay.hidden = true; });
  els.helpOverlay.addEventListener("click", (e) => {
    if (e.target === els.helpOverlay) els.helpOverlay.hidden = true;
  });
  els.levelOverlay.addEventListener("click", (e) => {
    if (e.target === els.levelOverlay) closeOverlay();
  });

  // Resume audio on first interaction (browser autoplay policy)
  const resume = () => { const c = getAudio(); if (c && c.state === "suspended") c.resume(); };
  window.addEventListener("pointerdown", resume, { once: true });
}


/* ---------- 10. Bootstrap ---------- */

function start() {
  loadProgress();
  bindUi();
  els.scoreLabel.textContent = String(state.score);
  loadLevel(1);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", start);
} else {
  start();
}
