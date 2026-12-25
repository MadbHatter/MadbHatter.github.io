// Works out where every point can be from the notebook's facts, and how to aim at it.
// Needs geo.js. Each point gets a cloud of possible positions (samples): every position that
// fits all of its reports once the game's rounding is allowed for, nothing else.
const IronSolver = (() => {
    const G = IronGeo;
    const MAP_AREA = G.WIDTH * G.HEIGHT;
    const MAP_REACH = Math.hypot(G.WIDTH, G.HEIGHT);

    // Small seeded generator, so the same notes always draw the same cloud.
    function makeRandom(seed) {
        let a = seed >>> 0;
        return () => {
            a = (a + 0x6D2B79F5) >>> 0;
            let t = a;
            t = Math.imul(t ^ (t >>> 15), t | 1);
            t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    const onMap = (x, y) => x >= 0 && x <= G.WIDTH && y >= 0 && y <= G.HEIGHT;

    function uniformCloud(n, rand) {
        const xs = new Float64Array(n);
        const ys = new Float64Array(n);
        for (let i = 0; i < n; i++) { xs[i] = rand() * G.WIDTH; ys[i] = rand() * G.HEIGHT; }
        return { xs, ys, n };
    }

    // A constraint on one point, possibly measured from another point's cloud ("other").
    // box: inside a square. bearing: seen from other at value +- tol. dist: lo..hi km from other.
    function constraintsFor(key, facts, opts) {
        const own = [];
        const relations = [];
        let exact = null;
        for (const f of facts) {
            if (f.kind === 'exact' && f.who === key) exact = f;
            else if (f.kind === 'grid' && f.who === key) {
                // "centre": the point sits in the middle of its 100 m square instead of anywhere in it.
                if (opts.gridMode === 'centre' && f.size < 1) exact = exact || { x: f.x0 + f.size / 2, y: f.y0 + f.size / 2 };
                else own.push({ type: 'box', x0: f.x0, y0: f.y0, size: f.size, fact: f });
            } else if (f.kind === 'bearing' || f.kind === 'dist') {
                if (f.who === key) relations.push({ fact: f, other: f.from, inverse: false });
                else if (f.from === key) relations.push({ fact: f, other: f.who, inverse: true });
            }
        }
        return { own, relations, exact };
    }

    function relationConstraint(rel, cloud, opts) {
        const f = rel.fact;
        if (f.kind === 'bearing') {
            // A bearing from A to B is the reverse bearing from B to A.
            return { type: 'bearing', cloud, value: rel.inverse ? (f.value + 180) % 360 : f.value, tol: f.tol + opts.slackDeg, fact: f };
        }
        return { type: 'dist', cloud, lo: Math.max(0, f.lo - opts.slackKm), hi: f.hi + opts.slackKm, fact: f };
    }

    // How well a position fits a constraint, 0-1: for one measured from another point, the share
    // of that point's possible positions (a handful of them) from which the report would come out.
    const ANCHORS = 16;
    const EMPTY_TRIES = 50000;
    function fit(c, x, y, rand) {
        if (c.type === 'box') return x >= c.x0 && x <= c.x0 + c.size && y >= c.y0 && y <= c.y0 + c.size ? 1 : 0;
        if (c.type === 'rects') return 1;
        const k = Math.min(ANCHORS, c.cloud.n);
        const start = Math.floor(rand() * c.cloud.n);
        let hits = 0;
        for (let i = 0; i < k; i++) {
            const j = (start + i) % c.cloud.n;
            const ox = c.cloud.xs[j];
            const oy = c.cloud.ys[j];
            if (c.type === 'dist') {
                const d = Math.hypot(x - ox, y - oy);
                if (d >= c.lo && d <= c.hi) hits++;
            } else if (G.angleDiff(G.bearing(ox, oy, x, y), c.value) <= c.tol) hits++;
        }
        return hits / k;
    }

    // Rough area each constraint allows, to draw candidates from the tightest one.
    function area(c) {
        if (c.type === 'box') return c.size * c.size;
        if (c.type === 'dist') {
            const hi = Math.min(c.hi, MAP_REACH);
            return Math.max(1e-6, Math.PI * (hi * hi - c.lo * c.lo));
        }
        return Math.max(1e-6, Math.min(180, c.tol) * G.DEG * MAP_REACH * MAP_REACH);
    }

    function propose(c, rand, out) {
        if (!c) { out.x = rand() * G.WIDTH; out.y = rand() * G.HEIGHT; return; }
        if (c.type === 'box') { out.x = c.x0 + rand() * c.size; out.y = c.y0 + rand() * c.size; return; }
        if (c.type === 'rects') {
            // Uniform over the union of boxes: pick one by area, then thin points where boxes overlap.
            for (;;) {
                let u = rand() * c.total;
                let b = c.boxes[c.boxes.length - 1];
                for (const x of c.boxes) { u -= x.w * x.h; if (u <= 0) { b = x; break; } }
                out.x = b.x0 + rand() * b.w;
                out.y = b.y0 + rand() * b.h;
                let k = 0;
                for (const x of c.boxes) if (out.x >= x.x0 && out.x <= x.x0 + x.w && out.y >= x.y0 && out.y <= x.y0 + x.h) k++;
                if (k <= 1 || rand() * k < 1) return;
            }
        }
        const j = Math.floor(rand() * c.cloud.n);
        const ox = c.cloud.xs[j];
        const oy = c.cloud.ys[j];
        let angle;
        let r;
        if (c.type === 'dist') {
            const hi = Math.min(c.hi, MAP_REACH);
            r = Math.sqrt(c.lo * c.lo + rand() * (hi * hi - c.lo * c.lo));
            angle = rand() * 360;
        } else {
            r = MAP_REACH * Math.sqrt(rand());
            angle = c.value + (rand() * 2 - 1) * Math.min(180, c.tol);
        }
        out.x = ox + r * Math.sin(angle * G.DEG);
        out.y = oy + r * Math.cos(angle * G.DEG);
    }

    // Boxes around groups of points (a bearing and a distance can cross twice, so the answer can be
    // two separate spots), each widened well past its points: a first batch rarely reaches the edges.
    function pilotBoxes(xs, ys, n) {
        const LINK = 0.3;
        const parent = Array.from({ length: n }, (_, i) => i);
        const find = (i) => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
        for (let i = 0; i < n; i++) {
            for (let j = i + 1; j < n; j++) {
                if (Math.abs(xs[i] - xs[j]) < LINK && Math.abs(ys[i] - ys[j]) < LINK) parent[find(i)] = find(j);
            }
        }
        const groups = new Map();
        for (let i = 0; i < n; i++) {
            const g = find(i);
            const b = groups.get(g) || { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity };
            b.x0 = Math.min(b.x0, xs[i]); b.x1 = Math.max(b.x1, xs[i]);
            b.y0 = Math.min(b.y0, ys[i]); b.y1 = Math.max(b.y1, ys[i]);
            groups.set(g, b);
        }
        return [...groups.values()].map(b => {
            const mx = Math.max(0.3 * (b.x1 - b.x0), 0.05);
            const my = Math.max(0.3 * (b.y1 - b.y0), 0.05);
            return { x0: b.x0 - mx, y0: b.y0 - my, w: b.x1 - b.x0 + 2 * mx, h: b.y1 - b.y0 + 2 * my };
        });
    }

    // Candidates where two reports cross. Each report is taken at a random value within its rounding
    // and from a random position of its anchor, and the crossing point is computed directly: a ray
    // for a bearing, a circle for a distance. Returns how many crossings there were (0-2) after
    // putting one of them in out, and out.jac: how fast the two report values change with position
    // there. Crossings bunch up where that is large, so each candidate is weighted by 1 / jac.
    function cross(c1, c2, rand, out) {
        // Two reports from the same point ("bearing & distance from FDC2") use the same position of it.
        const j1 = Math.floor(rand() * c1.cloud.n);
        const j2 = c1.cloud === c2.cloud ? j1 : Math.floor(rand() * c2.cloud.n);
        const ax = c1.cloud.xs[j1]; const ay = c1.cloud.ys[j1];
        const bx = c2.cloud.xs[j2]; const by = c2.cloud.ys[j2];
        const pts = [];
        if (c1.type === 'bearing' && c2.type === 'bearing') {
            const t1 = (c1.value + (rand() * 2 - 1) * c1.tol) * G.DEG;
            const t2 = (c2.value + (rand() * 2 - 1) * c2.tol) * G.DEG;
            const ux = Math.sin(t1); const uy = Math.cos(t1);
            const vx = Math.sin(t2); const vy = Math.cos(t2);
            const den = ux * vy - uy * vx;
            if (Math.abs(den) > 1e-9) {
                const s = ((bx - ax) * vy - (by - ay) * vx) / den;
                const t = ((bx - ax) * uy - (by - ay) * ux) / den;
                if (s > 0 && t > 0) pts.push([ax + s * ux, ay + s * uy, Math.abs(den) / (s * t)]);
            }
        } else if (c1.type === 'dist' && c2.type === 'dist') {
            const r1 = c1.lo + rand() * (c1.hi - c1.lo);
            const r2 = c2.lo + rand() * (c2.hi - c2.lo);
            const d = Math.hypot(bx - ax, by - ay);
            if (d > 1e-9 && d <= r1 + r2 && d >= Math.abs(r1 - r2)) {
                const a = (r1 * r1 - r2 * r2 + d * d) / (2 * d);
                const h = Math.sqrt(Math.max(0, r1 * r1 - a * a));
                const mx = ax + a * (bx - ax) / d; const my = ay + a * (by - ay) / d;
                for (const sgn of [1, -1]) {
                    const x = mx + sgn * h * (by - ay) / d;
                    const y = my - sgn * h * (bx - ax) / d;
                    // |sin| of the angle between the two radii.
                    const cr = Math.abs((x - ax) * (y - by) - (y - ay) * (x - bx)) / (r1 * r2);
                    pts.push([x, y, cr]);
                }
            }
        } else {
            const [b, dd] = c1.type === 'bearing' ? [c1, c2] : [c2, c1];
            const [px, py, qx, qy] = c1.type === 'bearing' ? [ax, ay, bx, by] : [bx, by, ax, ay];
            const t = (b.value + (rand() * 2 - 1) * b.tol) * G.DEG;
            const r = dd.lo + rand() * (dd.hi - dd.lo);
            const ux = Math.sin(t); const uy = Math.cos(t);
            const fx = px - qx; const fy = py - qy;
            const B = ux * fx + uy * fy;
            const C = fx * fx + fy * fy - r * r;
            const disc = B * B - C;
            if (disc >= 0) {
                for (const s of [-B + Math.sqrt(disc), -B - Math.sqrt(disc)]) {
                    if (s <= 0) continue;
                    const x = px + s * ux; const y = py + s * uy;
                    // (1 / ray length) * |cos| of the angle between the ray and the radius.
                    const cs = Math.abs(ux * (x - qx) + uy * (y - qy)) / r;
                    pts.push([x, y, cs / s]);
                }
            }
        }
        if (!pts.length) return 0;
        const [x, y, jac] = pts[Math.floor(rand() * pts.length)];
        out.x = x; out.y = y; out.jac = jac;
        return pts.length;
    }

    function sampleCrossings(c1, c2, cons, opts, rand) {
        const rest = cons.filter(c => c !== c1 && c !== c2);
        const want = opts.particles;
        const cap = want * 2;
        const xs = new Float64Array(cap);
        const ys = new Float64Array(cap);
        const ws = new Float64Array(cap);
        const p = { x: 0, y: 0, jac: 0 };
        let found = 0;
        let weight = 0;
        let tries = 0;
        // Gives up early when nothing at all has fit: the reports disagree.
        while (found < cap && tries < opts.maxTries && (found || tries < EMPTY_TRIES)) {
            tries++;
            const k = cross(c1, c2, rand, p);
            if (!k || !onMap(p.x, p.y)) continue;
            let w = k / p.jac;
            for (const c of rest) { w *= fit(c, p.x, p.y, rand); if (!w) break; }
            if (!w) continue;
            xs[found] = p.x; ys[found] = p.y; ws[found] = w; found++;
            weight += w;
        }
        return resample(xs, ys, ws, found, weight, want, rand, tries);
    }

    function resample(xs, ys, ws, found, weight, want, rand, tries) {
        const outX = new Float64Array(found ? want : 0);
        const outY = new Float64Array(found ? want : 0);
        if (found) {
            const step = weight / want;
            let u = rand() * step;
            let acc = ws[0];
            let i = 0;
            for (let k = 0; k < want; k++) {
                while (acc < u && i < found - 1) acc += ws[++i];
                outX[k] = xs[i]; outY[k] = ys[i];
                u += step;
            }
        }
        return { xs: outX, ys: outY, n: outX.length, found, tries };
    }

    // Draws positions that satisfy every constraint. With two or more reports measured from other
    // points (and no small square to start from) candidates are where two of them cross. Otherwise
    // candidates come from the tightest constraint,
    // then (once a first batch shows where the answer is) from boxes around that batch; each is
    // weighted by how well it fits the rest, and the cloud is drawn from them by weight.
    // Returns the cloud and "found": how many candidates fit at all (too few = the reports disagree).
    function sample(cons, opts, rand) {
        const pairable = cons.filter(c => c.type === 'bearing' || (c.type === 'dist' && Number.isFinite(c.hi)))
            .sort((a, b) => area(a) - area(b));
        const smallBox = cons.some(c => c.type === 'box' && c.size < 1);
        if (pairable.length >= 2 && !smallBox) return sampleCrossings(pairable[0], pairable[1], cons, opts, rand);

        let lead = null;
        for (const c of cons) if (!lead || area(c) < area(lead)) lead = c;
        let rest = cons.filter(c => c !== lead);
        const want = opts.particles;
        const pilot = Math.min(want, 200);
        const cap = want * 3;
        const xs = new Float64Array(cap);
        const ys = new Float64Array(cap);
        const ws = new Float64Array(cap);
        const p = { x: 0, y: 0 };
        let found = 0;
        let weight = 0;
        let tries = 0;
        let switched = false;
        // Enough once the weights add up to the cloud size (or every slot is used).
        while (found < cap && weight < want && tries < opts.maxTries && (found || tries < EMPTY_TRIES)) {
            tries++;
            propose(lead, rand, p);
            if (!onMap(p.x, p.y)) continue;
            let w = 1;
            for (const c of rest) { w *= fit(c, p.x, p.y, rand); if (!w) break; }
            if (!w) continue;
            xs[found] = p.x; ys[found] = p.y; ws[found] = w; found++;
            weight += w;

            if (found === pilot && !switched) {
                switched = true;
                const boxes = pilotBoxes(xs, ys, found);
                const total = boxes.reduce((s, b) => s + b.w * b.h, 0);
                if (lead && total < 0.5 * area(lead)) {
                    // From now on candidates are spread evenly over the boxes; earlier ones came
                    // from the lead constraint, so they are dropped to keep the weights comparable.
                    rest = cons; lead = { type: 'rects', boxes, total };
                    found = 0; weight = 0;
                }
            }
        }
        return resample(xs, ys, ws, found, weight, want, rand, tries);
    }

    function stats(cloud) {
        let sx = 0;
        let sy = 0;
        for (let i = 0; i < cloud.n; i++) { sx += cloud.xs[i]; sy += cloud.ys[i]; }
        const mx = sx / cloud.n;
        const my = sy / cloud.n;
        const d = Array.from({ length: cloud.n }, (_, i) => Math.hypot(cloud.xs[i] - mx, cloud.ys[i] - my)).sort((a, b) => a - b);
        return { x: mx, y: my, spread: d[Math.min(d.length - 1, Math.floor(d.length * 0.9))] || 0 };
    }

    // Solves every named point. Points are taken in an order where each one's anchors are done
    // first, using the reports about the point itself. Second passes add reports that became usable
    // later, then reports measured from the point ("A is 3 km from B" also places B), skipping any
    // from points that already depend on it so nothing is counted twice. Forward reports go first so
    // a logged shot (placed from the turret) narrows the target, not the other way round.
    function solve(model, options = {}) {
        const opts = {
            particles: 3000, gridMode: 'anywhere', slackDeg: 0, slackKm: 0, seed: 1, maxTries: 1500000,
            ...options,
        };
        const minGood = Math.max(30, Math.floor(opts.particles * 0.02));
        const rand = makeRandom(opts.seed);
        const keys = [...model.names.keys()];
        const info = new Map(keys.map(k => [k, constraintsFor(k, model.facts, opts)]));
        const result = new Map();
        const deps = new Map(keys.map(k => [k, new Set()]));

        const usable = (k, rel, strict) => {
            const r = result.get(rel.other);
            if (!r || r.status === 'unknown' || !r.cloud.n) return false;
            return !strict || !deps.get(rel.other).has(k);
        };

        // Reports usable for a point now. "forward": its own reports, and reports measured from it
        // only while it has nothing else. "all": both.
        function pick(k, strict, mode) {
            const { own, relations } = info.get(k);
            const rels = relations.filter(rel => usable(k, rel, strict));
            if (mode === 'all') return rels;
            const forward = rels.filter(rel => !rel.inverse);
            return forward.length || own.length ? forward : rels;
        }

        function solveOne(k, rels) {
            const { own, exact } = info.get(k);
            if (exact) {
                const cloud = { xs: new Float64Array([exact.x]), ys: new Float64Array([exact.y]), n: 1 };
                return { status: 'exact', cloud, used: [] };
            }
            if (!own.length && !rels.length) return { status: 'unknown', cloud: uniformCloud(opts.particles, rand), used: [] };
            const cons = [...own, ...rels.map(rel => relationConstraint(rel, result.get(rel.other).cloud, opts))];
            const cloud = sample(cons, opts, rand);
            if (cloud.found >= minGood) return { status: 'solved', cloud, used: rels.map(r => r.other) };

            // Nothing fits every report: find which single report, left out, makes the rest agree.
            const culprits = [];
            let fallback = null;
            const quick = { ...opts, maxTries: Math.min(opts.maxTries, 200000) };
            for (const c of cons) {
                const trial = sample(cons.filter(x => x !== c), quick, rand);
                if (trial.found >= minGood) {
                    culprits.push(c.fact.line);
                    if (!fallback || trial.found > fallback.found) fallback = trial;
                }
            }
            return { status: 'conflict', cloud: fallback || cloud, used: rels.map(r => r.other), culprits };
        }

        // Pass 1: anchors before the points measured from them.
        const pending = new Set(keys);
        while (pending.size) {
            let best = null;
            let bestScore = -1;
            for (const k of pending) {
                const { own, exact } = info.get(k);
                const score = exact ? 1e6 : own.length * 1000 + pick(k, false, 'forward').length;
                if (score > bestScore) { best = k; bestScore = score; }
            }
            const r = solveOne(best, pick(best, false, 'forward'));
            result.set(best, r);
            for (const o of r.used) { deps.get(best).add(o); for (const d of deps.get(o)) deps.get(best).add(d); }
            pending.delete(best);
        }

        // Passes 2 and 3: add reports that weren't usable yet, then reports measured from a point.
        for (const mode of ['forward', 'all']) {
            for (const k of keys) {
                const prev = result.get(k);
                if (prev.status === 'exact') continue;
                const rels = pick(k, true, mode);
                if (rels.length <= prev.used.length && prev.status !== 'unknown') continue;
                const r = solveOne(k, rels);
                if (r.status === 'unknown') continue;
                result.set(k, r);
                for (const o of r.used) { deps.get(k).add(o); for (const d of deps.get(o)) deps.get(k).add(d); }
            }
        }

        for (const r of result.values()) if (r.cloud.n) r.stats = stats(r.cloud);
        return result;
    }

    // Best aim at a target cloud from a turret cloud, for a blast radius in km. A shell lands
    // exactly where it's aimed, so the aim is the turret-relative point that has the most of the
    // target's possible positions within the radius. Further shots cover what the earlier ones miss.
    function aim(target, turret, radius, options = {}) {
        const opts = { maxShots: 3, samples: 3000, candidates: 300, seed: 7, ...options };
        const rand = makeRandom(opts.seed);
        const n = Math.min(opts.samples, target.n);
        const dx = new Float64Array(n);
        const dy = new Float64Array(n);
        let tx = 0;
        let ty = 0;
        for (let i = 0; i < n; i++) {
            const t = Math.floor(i * target.n / n);
            const j = Math.floor(rand() * turret.n);
            dx[i] = target.xs[t] - turret.xs[j];
            dy[i] = target.ys[t] - turret.ys[j];
        }
        for (let j = 0; j < turret.n; j++) { tx += turret.xs[j]; ty += turret.ys[j]; }
        tx /= turret.n; ty /= turret.n;

        const r2 = radius * radius;
        const alive = new Uint8Array(n).fill(1);
        const count = (ax, ay) => {
            let c = 0;
            for (let i = 0; i < n; i++) if (alive[i] && (dx[i] - ax) ** 2 + (dy[i] - ay) ** 2 <= r2) c++;
            return c;
        };

        const shots = [];
        let covered = 0;
        while (shots.length < opts.maxShots) {
            const left = [];
            for (let i = 0; i < n; i++) if (alive[i]) left.push(i);
            if (!left.length) break;
            let bx = 0;
            let by = 0;
            let best = -1;
            const step = Math.max(1, Math.floor(left.length / opts.candidates));
            const cands = [];
            for (let k = 0; k < left.length; k += step) cands.push([dx[left[k]], dy[left[k]]]);
            cands.push([left.reduce((s, i) => s + dx[i], 0) / left.length, left.reduce((s, i) => s + dy[i], 0) / left.length]);
            for (const [cx, cy] of cands) {
                const c = count(cx, cy);
                if (c > best) { best = c; bx = cx; by = cy; }
            }
            // Mean shift: move to the middle of what the blast covers while that doesn't lose any.
            for (let it = 0; it < 20; it++) {
                let sx = 0;
                let sy = 0;
                let m = 0;
                for (const i of left) if ((dx[i] - bx) ** 2 + (dy[i] - by) ** 2 <= r2) { sx += dx[i]; sy += dy[i]; m++; }
                if (!m) break;
                const nx = sx / m;
                const ny = sy / m;
                const c = count(nx, ny);
                if (c < best || (nx === bx && ny === by)) break;
                best = c; bx = nx; by = ny;
            }
            if (best <= 0 || (shots.length && best < n * 0.01)) break;
            for (const i of left) if ((dx[i] - bx) ** 2 + (dy[i] - by) ** 2 <= r2) alive[i] = 0;
            covered += best;
            shots.push({
                x: tx + bx, y: ty + by, dx: bx, dy: by,
                bearing: G.bearing(0, 0, bx, by), range: Math.hypot(bx, by),
                hit: best / n, total: covered / n,
            });
            if (covered >= n) break;
        }

        const first = shots[0];
        let spread = 0;
        if (first) {
            const d = Array.from(dx, (v, i) => Math.hypot(v - first.dx, dy[i] - first.dy)).sort((a, b) => a - b);
            spread = d[Math.floor(d.length * 0.9)] || 0;
        }
        return { shots, spread, turret: { x: tx, y: ty } };
    }

    return { solve, aim, makeRandom };
})();
