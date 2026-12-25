// IRON NEST fire control: the report notebook, the map and the firing solution.
// geo.js has the map and gun math, notes.js reads the reports, solver.js places the points and aims.

const VERSION_QUERY = new URL(document.currentScript.src).search;
const STORAGE_KEY = 'ironnest-fire-control';
const G = IronGeo;
const TURRET = IronNotes.TURRET;
const MAX_DRAWN = 1500; // cloud points drawn per point on the map

const $ = (id) => document.getElementById(id);
function el(type, props = {}, ...children) {
    const node = Object.assign(document.createElement(type), props);
    node.append(...children);
    return node;
}

// A made-up mission in the teleprinter's format, from known positions rounded the game's way.
// FDC1's two bearings cross at a shallow angle, so it comes out as a long streak.
const EXAMPLE = `# Example: a made-up mission, written like the teleprinter prints it.
IRON NEST - B3 4:2
Spotter#1 - H1 8:8
Spotter#2 - G7 9:8
Spotter#3 - L5 2:6

Reference Point Alpha:
   Bearing 63° from Spotter#1
   Distance 6.53km from Spotter#2

FDC1:
   Bearing 129° from Alpha
   Bearing 136° from Spotter#3

FDC2:
   Bearing 10° from Alpha
   Distance 8.41km from Spotter#1

AA:
   Bearing 116° & Distance 2.83km from FDC2`;

// ---- storage (best effort; private windows may block it) ----

const state = { notes: null, gridMode: 'anywhere', slackDeg: 0, slackKm: 0, target: '', shell: 'HE', charges: 'auto', armour: {} };

function load() {
    try {
        const saved = JSON.parse(localStorage.getItem(STORAGE_KEY)) || {};
        if (typeof saved.notes === 'string') state.notes = saved.notes;
        if (saved.gridMode === 'centre' || saved.gridMode === 'anywhere') state.gridMode = saved.gridMode;
        for (const k of ['slackDeg', 'slackKm']) if (Number.isFinite(saved[k]) && saved[k] >= 0) state[k] = saved[k];
        for (const k of ['target', 'shell', 'charges']) if (typeof saved[k] === 'string') state[k] = saved[k];
        if (saved.armour && typeof saved.armour === 'object') {
            for (const [k, v] of Object.entries(saved.armour)) if (Number.isInteger(v) && v >= 0 && v <= 2) state.armour[k] = v;
        }
    } catch { /* ignore */ }
}

function save() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch { /* ignore */ }
}

let toastTimer;
function toast(message) {
    const t = $('toast');
    t.textContent = message;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 1800);
}

// ---- points: what kind of thing a name is, for colours and the target list ----

function role(key) {
    if (key === TURRET) return 'turret';
    if (/^shot/.test(key)) return 'shot';
    if (/spot|observ|listen|^lp\d|post|ally|friend|scout/.test(key)) return 'friend';
    if (/^(alpha|bravo|charlie|delta|echo|ref|wp|waypoint)/.test(key)) return 'ref';
    return 'target';
}

const ROLE_VAR = { turret: '--accent', friend: '--accent-2', ref: '--warn', target: '--danger', shot: '--fg-muted' };

// ---- solving ----

let model = { facts: [], names: new Map(), errors: [] };
let solution = new Map();
let aimResult = null;
let jobId = 0;
let worker = null;
let solveStarted = 0;

function solverOptions() {
    return { gridMode: state.gridMode, slackDeg: state.slackDeg, slackKm: state.slackKm };
}

function startWorker() {
    try {
        worker = new Worker(`solve-worker.js${VERSION_QUERY}`);
        worker.onmessage = (e) => {
            if (e.data.id !== jobId) return; // an older job; a newer one is on its way
            if (e.data.error) { $('solve-status').textContent = `solver error: ${e.data.error}`; return; }
            finishSolve(e.data.result);
        };
        worker.onerror = () => { worker = null; solve(); };
    } catch {
        worker = null;
    }
}

function solve() {
    model = IronNotes.parse($('notes').value);
    const id = ++jobId;
    solveStarted = performance.now();
    $('solve-status').textContent = 'solving…';
    if (worker) worker.postMessage({ id, model, options: solverOptions() });
    else finishSolve(IronSolver.solve(model, solverOptions()));
}

function finishSolve(result) {
    solution = result;
    const ms = performance.now() - solveStarted;
    $('solve-status').textContent = model.names.size ? `solved in ${(ms / 1000).toFixed(1)} s` : '';
    renderTargets();
    renderPoints();
    renderProblems();
    updateAim();
}

// ---- reports pane ----

function renderProblems() {
    const items = model.errors.map(e => el('li', { className: 'error' }, `line ${e.line}: ${e.msg}`));
    for (const [key, r] of solution) {
        const name = model.names.get(key);
        if (r.status === 'conflict') {
            const fix = r.culprits && r.culprits.length
                ? ` Leaving out line ${r.culprits.join(' or ')} makes the rest agree; the map shows that.`
                : ' No single report explains it; check the anchors\' positions too.';
            items.push(el('li', { className: 'error' }, `${name}: no position fits all its reports.${fix}`));
        } else if (r.status === 'unknown') {
            const usedBy = model.facts.filter(f => f.from === key && f.who !== key).map(f => model.names.get(f.who));
            if (usedBy.length) {
                items.push(el('li', { className: 'warn' },
                    `${name} has no position yet, so ${[...new Set(usedBy)].join(', ')} can't be placed from it. Give its grid.`));
            }
        }
    }
    $('problems').replaceChildren(...items);
}

function describeSpread(r) {
    if (!r || r.status === 'unknown') return 'unknown';
    if (r.status === 'exact') return 'exact';
    const m = r.stats.spread * 1000;
    return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.max(10, Math.round(m / 10) * 10)} m`;
}

function renderPoints() {
    const rows = [];
    for (const [key, name] of model.names) {
        const r = solution.get(key);
        if (!r) continue;
        const where = r.status === 'unknown' ? '?' : G.formatGrid(r.stats.x, r.stats.y);
        const tr = el('tr', { className: `role-${role(key)}${r.status === 'conflict' ? ' conflict' : ''}` },
            el('td', {}, el('span', { className: 'swatch', ariaHidden: 'true' }), name),
            el('td', {}, where),
            el('td', {}, r.status === 'conflict' ? 'reports disagree' : describeSpread(r)));
        tr.addEventListener('click', () => {
            if (key !== TURRET && r.status !== 'unknown') { $('target').value = key; state.target = key; save(); updateAim(); }
            focusOn(r);
        });
        rows.push(tr);
    }
    $('points').replaceChildren(...rows);
}

// ---- firing solution ----

function renderTargets() {
    const select = $('target');
    const keys = [...model.names.keys()].filter(k => k !== TURRET && solution.get(k) && solution.get(k).status !== 'unknown');
    keys.sort((a, b) => (role(a) === 'target' ? 0 : 1) - (role(b) === 'target' ? 0 : 1));
    select.replaceChildren(...keys.map(k => el('option', { value: k, textContent: model.names.get(k) })));
    if (keys.includes(state.target)) select.value = state.target;
    else if (keys.length) { select.value = keys[0]; state.target = keys[0]; }
}

const shellOf = (id) => G.SHELLS.find(s => s.id === id) || G.SHELLS[0];

// The target's armour: what you picked for it, else a guess from its name. Armour 1 in the game's
// missions: bunkers, pillboxes, armoured artillery and command posts, coastal batteries, the
// Phantom Battery and HMS Rockingham (other targets of the same kind are sometimes armoured too).
function armourOf(key) {
    if (key in state.armour) return state.armour[key];
    return /bunker|pillbox|armou?red|coastal|phantom|rockingham/i.test(model.names.get(key) || key) ? 1 : 0;
}
const fmtKm = (km) => `${km.toFixed(2)} km`;
const fmtM = (km) => km >= 1 ? `${km.toFixed(2)} km` : `${Math.round(km * 1000)} m`;

function gunSettings(range) {
    const charges = state.charges === 'auto' ? G.minCharges(range) : Number(state.charges);
    if (!charges) return { error: `${fmtKm(range)} is past the gun's 30 km reach.` };
    const elevation = G.elevation(range, charges);
    if (elevation === null) return { error: `${charges} charge${charges > 1 ? 's' : ''} reach ${charges * G.KM_PER_CHARGE} km; this needs ${G.minCharges(range) || 'more than 6'}.` };
    return { charges, elevation };
}

function updateAim() {
    const out = $('solution');
    const turret = solution.get(TURRET);
    const target = solution.get(state.target);
    aimResult = null;
    $('log-shot').disabled = true;
    const say = (text, cls = 'muted') => out.replaceChildren(el('p', { className: cls }, text));

    if (!turret || turret.status === 'unknown') say('Give the turret\'s position (e.g. "Turret - B3 4:2") to get a firing solution.');
    else if (!target) say(model.names.size ? 'No target placed yet.' : 'Type the reports on the left, or load the example.');
    else if (turret.status === 'conflict') say('The turret\'s reports disagree; fix them first.', 'error');
    else {
        const shell = shellOf(state.shell);
        aimResult = IronSolver.aim(target.cloud, turret.cloud, shell.radius);
        const [first, ...more] = aimResult.shots;
        const gun = gunSettings(first.range);
        const rows = [
            ['bearing', `${first.bearing.toFixed(1)}°`],
            ['range', fmtKm(first.range)],
        ];
        if (!gun.error) rows.push(['charges', String(gun.charges)], ['elevation', `${gun.elevation.toFixed(2)}°`]);
        const parts = [el('dl', { className: 'gun' }, ...rows.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)]))];
        if (gun.error) parts.push(el('p', { className: 'error' }, gun.error));
        const armour = armourOf(state.target);
        $('armour').value = String(armour);
        const through = G.damageTo(shell, armour);
        if (!through) {
            const better = G.SHELLS.filter(s => G.damageTo(s, armour) > 0).map(s => s.id);
            const why = shell.damage
                ? `its damage ${shell.damage} is stopped by armour ${armour}.`
                : 'it does no damage.';
            parts.push(el('p', { className: 'error' }, `${shell.id} can't hurt this target: ${why} `,
                better.length ? `Shells that get through: ${better.join(', ')}.` : 'No shell gets through that much armour.'));
        }
        const pct = Math.round(first.hit * 100);
        parts.push(el('p', { className: `chance ${!through ? 'poor' : pct >= 90 ? 'good' : pct >= 50 ? 'fair' : 'poor'}` },
            `hit chance ${pct}%`, el('span', { className: 'muted' }, ` with ${shell.id} (${fmtM(shell.radius)} blast)${through ? '' : ', but no damage'}`)));
        if (target.status === 'conflict') parts.push(el('p', { className: 'error' }, 'The target\'s reports disagree, so this aims at the best guess. See the problems under the reports.'));
        parts.push(el('p', { className: 'muted' }, `9 in 10 of the target's possible positions are within ${fmtM(aimResult.spread)} of this aim.`));

        if (more.length) {
            parts.push(el('p', { className: 'muted' }, 'If it misses, the next shots that cover the most of the rest:'));
            parts.push(el('ol', { className: 'follow' }, ...more.map(s => {
                const g = gunSettings(s.range);
                const set = g.error ? g.error : `${g.charges} ch, ${g.elevation.toFixed(2)}°`;
                return el('li', {}, `${s.bearing.toFixed(1)}°, ${fmtKm(s.range)} (${set}): +${Math.round(s.hit * 100)}%, ${Math.round(s.total * 100)}% in all`);
            })));
        }
        if (pct < 90) {
            parts.push(el('p', { className: 'hint' }, 'To raise the chance: another report from a different direction, a STAR shell or a scout plane over the area, or a bigger blast.'));
        }
        out.replaceChildren(...parts);
        $('log-shot').disabled = !!gun.error;
    }
    drawMap();
}

function logShot() {
    if (!aimResult) return;
    const s = aimResult.shots[0];
    const used = new Set([...model.names.keys()]);
    let n = 1;
    while (used.has(`shot${n}`)) n++;
    const line = `Shot${n}: Bearing ${s.bearing.toFixed(1)}° & Distance ${s.range.toFixed(2)}km from Turret`;
    const ta = $('notes');
    ta.value = `${ta.value.replace(/\s*$/, '')}\n\n${line}\n`;
    state.notes = ta.value;
    save();
    solve();
    $('log-hint').textContent = `Added Shot${n}. From the correction photo, add e.g. "${model.names.get(state.target) || 'Target'}: brg 230±20 from Shot${n}" for the arrow (± your correction tier) and "dist 1-2 from Shot${n}" for the distance band.`;
    toast(`Shot${n} logged`);
}

// ---- map ----

const canvas = $('map');
const ctx2d = canvas.getContext('2d');
const view = { cx: G.WIDTH / 2, cy: G.HEIGHT / 2, s: 40, w: 0, h: 0 };
let pin = null;
let hover = null;

function fitView() {
    view.cx = G.WIDTH / 2;
    view.cy = G.HEIGHT / 2;
    view.s = Math.min(view.w / (G.WIDTH + 1.2), view.h / (G.HEIGHT + 1.2));
}

function focusOn(r) {
    if (!r || r.status === 'unknown') return;
    view.cx = r.stats.x;
    view.cy = r.stats.y;
    view.s = Math.max(view.s, Math.min(400, view.w / Math.max(1.5, r.stats.spread * 6)));
    drawMap();
}

const toScreen = (x, y) => [view.w / 2 + (x - view.cx) * view.s, view.h / 2 - (y - view.cy) * view.s];
const toMap = (sx, sy) => [view.cx + (sx - view.w / 2) / view.s, view.cy - (sy - view.h / 2) / view.s];

function colors() {
    const cs = getComputedStyle(document.documentElement);
    const v = (name) => cs.getPropertyValue(name).trim();
    return {
        bg: v('--bg'), panel: v('--bg-panel'), border: v('--border'), fg: v('--fg'), muted: v('--fg-muted'),
        dim: v('--fg-dim'), accent: v('--accent'), mono: v('--mono'),
        role: Object.fromEntries(Object.entries(ROLE_VAR).map(([k, name]) => [k, v(name)])),
    };
}

function drawMap() {
    if (!view.w) return;
    const c = colors();
    const g = ctx2d;
    g.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
    g.fillStyle = c.bg;
    g.fillRect(0, 0, view.w, view.h);

    // Map area and grid.
    const [x0, y0] = toScreen(0, G.HEIGHT);
    const [x1, y1] = toScreen(G.WIDTH, 0);
    g.fillStyle = c.panel;
    g.fillRect(x0, y0, x1 - x0, y1 - y0);
    if (view.s > 70) {
        g.strokeStyle = c.border;
        g.globalAlpha = 0.45;
        g.lineWidth = 1;
        g.beginPath();
        for (let x = 0; x <= G.WIDTH * 10; x++) { const [sx] = toScreen(x / 10, 0); g.moveTo(sx, y0); g.lineTo(sx, y1); }
        for (let y = 0; y <= G.HEIGHT * 10; y++) { const [, sy] = toScreen(0, y / 10); g.moveTo(x0, sy); g.lineTo(x1, sy); }
        g.stroke();
        g.globalAlpha = 1;
    }
    g.strokeStyle = c.dim;
    g.lineWidth = 1;
    g.beginPath();
    for (let x = 0; x <= G.WIDTH; x++) { const [sx] = toScreen(x, 0); g.moveTo(sx, y0); g.lineTo(sx, y1); }
    for (let y = 0; y <= G.HEIGHT; y++) { const [, sy] = toScreen(0, y); g.moveTo(x0, sy); g.lineTo(x1, sy); }
    g.stroke();

    g.font = `12px ${c.mono}`;
    g.fillStyle = c.muted;
    g.textAlign = 'center';
    g.textBaseline = 'bottom';
    for (let i = 0; i < G.WIDTH; i++) {
        const [sx] = toScreen(i + 0.5, 0);
        g.fillText(G.COLS[i], sx, Math.max(14, y0 - 3));
    }
    g.textAlign = 'right';
    g.textBaseline = 'middle';
    for (let j = 0; j < G.HEIGHT; j++) {
        const [, sy] = toScreen(0, j + 0.5);
        g.fillText(String(j + 1), Math.max(18, x0 - 4), sy);
    }

    g.save();
    g.beginPath();
    g.rect(x0, y0, x1 - x0, y1 - y0);
    g.clip();
    drawFocusLines(c);
    g.restore();

    // Clouds, then markers on top.
    for (const [key, r] of solution) {
        if (r.status === 'unknown' || r.status === 'exact') continue;
        g.fillStyle = c.role[role(key)];
        g.globalAlpha = 0.35;
        const step = Math.max(1, Math.floor(r.cloud.n / MAX_DRAWN));
        for (let i = 0; i < r.cloud.n; i += step) {
            const [sx, sy] = toScreen(r.cloud.xs[i], r.cloud.ys[i]);
            g.fillRect(sx - 1, sy - 1, 2, 2);
        }
        g.globalAlpha = 1;
    }
    drawAim(c);
    g.font = `12px ${c.mono}`;
    g.textAlign = 'left';
    g.textBaseline = 'middle';
    for (const [key, r] of solution) {
        if (r.status === 'unknown') continue;
        const [sx, sy] = toScreen(r.stats.x, r.stats.y);
        const col = c.role[role(key)];
        g.fillStyle = col;
        g.strokeStyle = c.bg;
        g.lineWidth = 2;
        g.beginPath();
        if (key === TURRET) { g.moveTo(sx, sy - 7); g.lineTo(sx + 6, sy); g.lineTo(sx, sy + 7); g.lineTo(sx - 6, sy); g.closePath(); }
        else g.arc(sx, sy, 4, 0, Math.PI * 2);
        g.stroke();
        g.fill();
        g.lineWidth = 3;
        g.strokeText(model.names.get(key) || key, sx + 9, sy);
        g.fillText(model.names.get(key) || key, sx + 9, sy);
    }
    drawPin(c);
}

// The selected target's reports: bearing rays and distance rings from its anchors' middles.
function drawFocusLines(c) {
    const g = ctx2d;
    g.save();
    g.setLineDash([4, 4]);
    g.strokeStyle = c.dim;
    g.lineWidth = 1;
    for (const f of model.facts) {
        if ((f.kind !== 'bearing' && f.kind !== 'dist') || f.who !== state.target) continue;
        const anchor = solution.get(f.from);
        if (!anchor || anchor.status === 'unknown') continue;
        const [ax, ay] = toScreen(anchor.stats.x, anchor.stats.y);
        g.beginPath();
        if (f.kind === 'bearing') {
            for (const b of [f.value - f.tol - state.slackDeg, f.value + f.tol + state.slackDeg]) {
                const L = Math.hypot(G.WIDTH, G.HEIGHT) * view.s;
                g.moveTo(ax, ay);
                g.lineTo(ax + L * Math.sin(b * G.DEG), ay - L * Math.cos(b * G.DEG));
            }
        } else {
            for (const r of [f.lo, f.hi]) {
                if (!Number.isFinite(r) || r <= 0) continue;
                g.moveTo(ax + r * view.s, ay);
                g.arc(ax, ay, r * view.s, 0, Math.PI * 2);
            }
        }
        g.stroke();
    }
    g.restore();
}

function drawAim(c) {
    if (!aimResult || !aimResult.shots.length) return;
    const g = ctx2d;
    const radius = shellOf(state.shell).radius;
    const [tx, ty] = toScreen(aimResult.turret.x, aimResult.turret.y);
    const [fx, fy] = toScreen(aimResult.shots[0].x, aimResult.shots[0].y);
    g.save();
    g.strokeStyle = c.accent;
    g.globalAlpha = 0.6;
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(tx, ty);
    g.lineTo(fx, fy);
    g.stroke();
    g.globalAlpha = 1;
    aimResult.shots.forEach((s, i) => {
        const [sx, sy] = toScreen(s.x, s.y);
        g.setLineDash(i ? [5, 4] : []);
        g.lineWidth = i ? 1 : 2;
        g.beginPath();
        g.arc(sx, sy, Math.max(3, radius * view.s), 0, Math.PI * 2);
        g.stroke();
        g.beginPath();
        g.moveTo(sx - 5, sy); g.lineTo(sx + 5, sy);
        g.moveTo(sx, sy - 5); g.lineTo(sx, sy + 5);
        g.stroke();
    });
    g.restore();
}

function describeSpot(x, y) {
    let text = `${G.formatGrid(x, y)} · ${x.toFixed(2)}, ${y.toFixed(2)} km`;
    const t = solution.get(TURRET);
    if (t && t.status !== 'unknown') {
        text += ` · from turret ${G.bearing(t.stats.x, t.stats.y, x, y).toFixed(1)}°, ${fmtKm(G.distance(t.stats.x, t.stats.y, x, y))}`;
    }
    return text;
}

function drawPin(c) {
    if (!pin) return;
    const g = ctx2d;
    const [sx, sy] = toScreen(pin.x, pin.y);
    g.save();
    g.strokeStyle = c.fg;
    g.lineWidth = 1.5;
    g.beginPath();
    g.moveTo(sx - 8, sy); g.lineTo(sx + 8, sy);
    g.moveTo(sx, sy - 8); g.lineTo(sx, sy + 8);
    g.stroke();
    const t = solution.get(TURRET);
    if (t && t.status !== 'unknown') {
        const [tx, ty] = toScreen(t.stats.x, t.stats.y);
        g.setLineDash([2, 3]);
        g.beginPath();
        g.moveTo(tx, ty);
        g.lineTo(sx, sy);
        g.stroke();
    }
    g.restore();
}

function showReadout() {
    const spot = hover || pin;
    $('readout').textContent = spot ? `${hover ? '' : 'pinned: '}${describeSpot(spot.x, spot.y)}` : '\u00a0';
}

function resizeCanvas() {
    const wrap = canvas.parentElement;
    const w = wrap.clientWidth;
    const h = Math.max(260, Math.round(w * 0.56));
    const first = !view.w;
    const ratio = view.w ? w / view.w : 1;
    view.w = w;
    view.h = h;
    canvas.style.height = `${h}px`;
    canvas.width = Math.round(w * devicePixelRatio);
    canvas.height = Math.round(h * devicePixelRatio);
    if (first) fitView(); else view.s *= ratio;
    drawMap();
}

function setupMap() {
    new ResizeObserver(resizeCanvas).observe(canvas.parentElement);
    const pointers = new Map();
    let moved = false;
    let pinchStart = null;

    const local = (e) => {
        const b = canvas.getBoundingClientRect();
        return [e.clientX - b.left, e.clientY - b.top];
    };
    const zoomAt = (sx, sy, factor) => {
        const [mx, my] = toMap(sx, sy);
        view.s = Math.min(2000, Math.max(view.w / (G.WIDTH * 3), view.s * factor));
        view.cx = mx - (sx - view.w / 2) / view.s;
        view.cy = my + (sy - view.h / 2) / view.s;
        drawMap();
    };

    canvas.addEventListener('wheel', (e) => {
        e.preventDefault();
        const [sx, sy] = local(e);
        zoomAt(sx, sy, Math.exp(-e.deltaY * 0.0015));
    }, { passive: false });

    canvas.addEventListener('pointerdown', (e) => {
        canvas.setPointerCapture(e.pointerId);
        pointers.set(e.pointerId, local(e));
        moved = false;
        if (pointers.size === 2) {
            const [a, b] = [...pointers.values()];
            pinchStart = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), s: view.s };
        }
    });
    canvas.addEventListener('pointermove', (e) => {
        const p = local(e);
        if (pointers.has(e.pointerId)) {
            const prev = pointers.get(e.pointerId);
            pointers.set(e.pointerId, p);
            if (pointers.size === 2 && pinchStart) {
                const [a, b] = [...pointers.values()];
                const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
                zoomAt((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (pinchStart.s * d / pinchStart.d) / view.s);
                moved = true;
            } else if (pointers.size === 1) {
                const dx = p[0] - prev[0];
                const dy = p[1] - prev[1];
                if (Math.abs(dx) + Math.abs(dy) > 0) {
                    if (Math.hypot(dx, dy) > 2) moved = true;
                    view.cx -= dx / view.s;
                    view.cy += dy / view.s;
                    drawMap();
                }
            }
        }
        if (e.pointerType === 'mouse') {
            const [x, y] = toMap(p[0], p[1]);
            hover = { x, y };
            showReadout();
        }
    });
    const release = (e) => {
        const wasTap = pointers.size === 1 && !moved;
        pointers.delete(e.pointerId);
        if (pointers.size < 2) pinchStart = null;
        if (wasTap && e.type === 'pointerup') {
            const [sx, sy] = local(e);
            const [x, y] = toMap(sx, sy);
            pin = pin && Math.hypot(pin.x - x, pin.y - y) * view.s < 10 ? null : { x, y };
            showReadout();
            drawMap();
        }
    };
    canvas.addEventListener('pointerup', release);
    canvas.addEventListener('pointercancel', release);
    canvas.addEventListener('pointerleave', () => { hover = null; showReadout(); });
    canvas.addEventListener('dblclick', () => { fitView(); drawMap(); });
}

// ---- tabs (driven by the URL hash so each tab is linkable) ----

const tabs = [...document.querySelectorAll('.tab')];

function showTab() {
    const id = location.hash.slice(1);
    const active = tabs.find(t => t.hash === `#${id}`) ?? tabs[0];
    tabs.forEach(t => {
        const on = t === active;
        t.setAttribute('aria-selected', on);
        $(t.getAttribute('aria-controls')).hidden = !on;
    });
    if (active.hash === '#plot') resizeCanvas();
}

tabs.forEach(t => t.addEventListener('click', (e) => {
    e.preventDefault();
    history.replaceState(null, '', t.hash);
    showTab();
}));
window.addEventListener('hashchange', showTab);

document.addEventListener('keydown', (e) => {
    if (e.target.matches('input, textarea, select') || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === '1' || e.key === '2') tabs[+e.key - 1].click();
});

// ---- init ----

function init() {
    load();
    const notes = $('notes');
    notes.value = state.notes === null ? EXAMPLE : state.notes;
    $('grid-mode').value = state.gridMode;
    $('slack-deg').value = state.slackDeg;
    $('slack-km').value = state.slackKm;
    $('shell').replaceChildren(...G.SHELLS.map(s => el('option', {
        value: s.id,
        textContent: `${s.id} · ${fmtM(s.radius)} blast · ${s.damage ? `damage ${s.damage}` : 'no damage'}`,
    })));
    $('shell').value = shellOf(state.shell).id;
    $('charges').replaceChildren(el('option', { value: 'auto', textContent: 'auto (fewest)' }),
        ...Array.from({ length: G.MAX_CHARGES }, (_, i) => el('option', { value: String(i + 1), textContent: String(i + 1) })));
    $('charges').value = state.charges;
    $('shell-table').replaceChildren(...[...G.SHELLS].sort((a, b) => a.radius - b.radius)
        .map(s => el('tr', {}, el('td', {}, s.id), el('td', {}, fmtM(s.radius)), el('td', {}, String(s.damage)),
            el('td', { className: G.damageTo(s, 1) ? '' : 'no' }, !s.damage ? 'no damage' : G.damageTo(s, 1) ? 'gets through' : 'blocked'))));

    let timer;
    notes.addEventListener('input', () => {
        state.notes = notes.value;
        save();
        clearTimeout(timer);
        timer = setTimeout(solve, 250);
    });
    $('example').addEventListener('click', () => { notes.value = EXAMPLE; state.notes = EXAMPLE; save(); solve(); });
    $('clear').addEventListener('click', () => { notes.value = ''; state.notes = ''; save(); solve(); notes.focus(); });
    $('grid-mode').addEventListener('change', (e) => { state.gridMode = e.target.value; save(); solve(); });
    for (const [id, key] of [['slack-deg', 'slackDeg'], ['slack-km', 'slackKm']]) {
        $(id).addEventListener('change', (e) => {
            const v = Number(e.target.value);
            state[key] = Number.isFinite(v) && v >= 0 ? v : 0;
            e.target.value = state[key];
            save();
            solve();
        });
    }
    $('target').addEventListener('change', (e) => { state.target = e.target.value; save(); updateAim(); });
    $('armour').addEventListener('change', (e) => {
        if (state.target) state.armour[state.target] = Number(e.target.value);
        save();
        updateAim();
    });
    $('shell').addEventListener('change', (e) => { state.shell = e.target.value; save(); updateAim(); });
    $('charges').addEventListener('change', (e) => { state.charges = e.target.value; save(); updateAim(); });
    $('log-shot').addEventListener('click', logShot);
    // The theme can change while the page is open; the map reads its colours on every draw.
    matchMedia('(prefers-color-scheme: light)').addEventListener('change', drawMap);

    setupMap();
    showTab();
    startWorker();
    solve();
}

init();
