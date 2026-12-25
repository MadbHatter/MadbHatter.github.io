// Run from the repo root with: node --test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Load the scripts the way the page does.
const ctx = {};
vm.createContext(ctx);
const src = ['geo.js', 'notes.js', 'solver.js'].map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');
vm.runInContext(`${src}\nthis.G = IronGeo; this.N = IronNotes; this.S = IronSolver;`, ctx);
const { G, N, S } = ctx;

const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg}: ${a} vs ${b}`);
// Values made inside the vm context have that context's prototypes; compare them as JSON.
const same = (actual, expected, msg) => assert.strictEqual(JSON.stringify(actual), JSON.stringify(expected), msg);
const solveText = (text, opts) => { const m = N.parse(text); return { m, r: S.solve(m, opts) }; };
// Closest a cloud gets to a point, in km.
const reach = (cloud, [x, y]) => {
    let best = Infinity;
    for (let i = 0; i < cloud.n; i++) best = Math.min(best, Math.hypot(cloud.xs[i] - x, cloud.ys[i] - y));
    return best;
};

// The made-up mission on the page, and the positions its reports were made from (rounded the game's
// way: whole degrees, 10 m, 100 m squares).
const TRUE = {
    turret: [1.43, 2.27], 'spotter#1': [7.85, 0.83], 'spotter#2': [6.96, 6.87], 'spotter#3': [11.24, 4.66],
    alpha: [12.31, 3.12], fdc1: [14.22, 1.57], fdc2: [13.08, 7.41], aa: [15.63, 6.18],
};
const EXAMPLE = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8').match(/const EXAMPLE = `([^`]*)`/)[1];

test('grid references read and write like the game prints them', () => {
    same(G.parseGrid('G6 9:1'), { x0: 6.9, y0: 5.1, size: 0.1 });
    same(G.parseGrid('h1 8,8'), { x0: 7.8, y0: 0.8, size: 0.1 });
    same(G.parseGrid('G10 5:3'), { x0: 6.5, y0: 9.3, size: 0.1 });
    same(G.parseGrid('F4'), { x0: 5, y0: 3, size: 1 });
    assert.strictEqual(G.parseGrid('U1'), null);
    assert.strictEqual(G.parseGrid('A11'), null);
    assert.strictEqual(G.formatGrid(6.95, 5.15), 'G6 9:1');
    assert.strictEqual(G.formatGrid(19.99, 9.99), 'T10 9:9');
});

test('bearings run clockwise from up the map', () => {
    near(G.bearing(5, 5, 5, 6), 0, 1e-9, 'north');
    near(G.bearing(5, 5, 6, 5), 90, 1e-9, 'east');
    near(G.bearing(5, 5, 5, 4), 180, 1e-9, 'south');
    near(G.bearing(5, 5, 4, 5), 270, 1e-9, 'west');
    assert.strictEqual(G.angleDiff(359, 1), 2);
});

test('gun: elevation is linear in range, 5 km per charge, 60 degrees max', () => {
    near(G.elevation(8.2, 2), 49.2, 1e-9, '8.2 km on 2 charges');
    near(G.elevation(30, 6), 60, 1e-9, 'full reach');
    assert.strictEqual(G.elevation(10.5, 2), null);
    assert.strictEqual(G.minCharges(5), 1);
    assert.strictEqual(G.minCharges(5.01), 2);
    assert.strictEqual(G.minCharges(30.01), null);
});

test('armour: only shells with more damage than the armour get through', () => {
    const shell = (id) => G.SHELLS.find(s => s.id === id);
    assert.strictEqual(G.damageTo(shell('HE'), 0), 1);
    assert.strictEqual(G.damageTo(shell('HE'), 1), 0);
    assert.strictEqual(G.damageTo(shell('AP'), 1), 1);
    assert.strictEqual(G.damageTo(shell('STAR'), 0), 0);
    same(G.SHELLS.filter(s => G.damageTo(s, 1)).map(s => s.id).sort(), ['AP', 'APHE', 'ATMC', 'EQKE', 'PHGN', 'WP']);
});

test('compass words get the width of the coarsest compass they can come from', () => {
    same(G.compass('N'), { bearing: 0, tol: 45 });
    same(G.compass('north-east'), { bearing: 45, tol: 22.5 });
    same(G.compass('ENE'), { bearing: 67.5, tol: 11.25 });
    assert.strictEqual(G.compass('up'), null);
});

test('reports read in the teleprinter\'s forms', () => {
    const m = N.parse([
        'IRON NEST - B3 4:2',
        'Reference Point Alpha:',
        '   Bearing 63° from Spotter#1',
        '   Distance 6.53km from Spotter #2',
        'AA: <b>Bearing 116°</b> & Distance 2.83km from FDC2 . . .',
        'Bravo is Bearing 179° from Spotter#3 = G6 9:1',
        'Art3: dir NE from LP3',
        'FDC1: brg 230±20 from Shot1',
        'FDC1: dist 1-2 from Shot1',
        'FDC1: dist >0.25 from Shot1',
        'Relay in grid F4',
        'Shot1 @ 12.34, 5.67',
    ].join('\n'));
    same(m.errors, []);
    const f = (who, kind) => m.facts.filter(x => x.who === who && x.kind === kind);
    same(f('turret', 'grid').map(x => [x.x0, x.y0, x.size]), [[1.4, 2.2, 0.1]]);
    same(f('alpha', 'bearing').map(x => [x.from, x.value, x.tol]), [['spotter#1', 63, 0.5]]);
    const d = f('alpha', 'dist')[0];
    assert.strictEqual(d.from, 'spotter#2');
    near(d.lo, 6.525, 1e-9, 'lo'); near(d.hi, 6.535, 1e-9, 'hi');
    same([f('aa', 'bearing').length, f('aa', 'dist').length], [1, 1]);
    same(f('spotter#3', 'grid').map(x => [x.x0, x.y0]), [[6.9, 5.1]]);
    same(f('art3', 'bearing').map(x => [x.value, x.tol]), [[45, 22.5]]);
    same(f('fdc1', 'bearing').map(x => [x.value, x.tol]), [[230, 20]]);
    same(f('fdc1', 'dist').map(x => [x.lo, x.hi === Infinity ? 'inf' : x.hi]), [[1, 2], [0.25, 'inf']]);
    same(f('relay', 'grid').map(x => x.size), [1]);
    same(f('shot1', 'exact').map(x => [x.x, x.y]), [[12.34, 5.67]]);
    assert.strictEqual(m.names.get('turret'), 'Turret');
});

test('unreadable lines are reported with their line number', () => {
    const m = N.parse('Alpha:\n   63 from Spotter1\nBearing 12° from Spotter1\nnonsense here');
    same(m.errors.map(e => e.line), [2, 4]);
    assert.match(m.errors[0].msg, /bearing|distance/);
    assert.strictEqual(m.facts.length, 1); // line 3 belongs to Alpha's block
});

test('the example mission: every point\'s cloud contains where it really is', () => {
    const { m, r } = solveText(EXAMPLE);
    same(m.errors, []);
    for (const [key, pos] of Object.entries(TRUE)) {
        const p = r.get(key);
        assert.strictEqual(p.status, 'solved', key);
        assert.ok(reach(p.cloud, pos) < 0.03, `${key} is ${reach(p.cloud, pos)} km from its cloud`);
    }
    // Well-crossing reports pin a point down; FDC1's bearings cross at 7 degrees and smear it out.
    assert.ok(r.get('fdc2').stats.spread < 0.2, 'FDC2 is tight');
    assert.ok(r.get('fdc1').stats.spread > 0.8, 'FDC1 is a long streak');
});

test('two clean bearings: the cloud sits on their crossing and every position fits both', () => {
    // Two exact anchors, two bearings: the answer is a known thin quadrilateral; its middle is the
    // crossing of the two centre lines.
    const { r } = solveText('A @ 2, 2\nB @ 8, 2\nT: Bearing 45° from A\nT: Bearing 315° from B');
    const s = r.get('t').stats;
    near(s.x, 5, 0.02, 'x'); near(s.y, 5, 0.02, 'y');
    const c = r.get('t').cloud;
    for (let i = 0; i < c.n; i++) {
        assert.ok(G.angleDiff(G.bearing(2, 2, c.xs[i], c.ys[i]), 45) <= 0.5 + 1e-9);
        assert.ok(G.angleDiff(G.bearing(8, 2, c.xs[i], c.ys[i]), 315) <= 0.5 + 1e-9);
    }
});

test('a bearing and a distance that cross twice give both places, each by its share', () => {
    // From S, bearing 90 passes 1 km below O; 2 km from O it crosses at x = 5 +- sqrt(3). The bearing's
    // half-degree margin is wider further from S, so the far crossing holds more possible positions:
    // the near one's share is 2.27 / (2.27 + 5.73) = 28%.
    const { r } = solveText('S @ 1, 4\nO @ 5, 5\nT: Bearing 90° from S\nT: Distance 2.00km from O');
    const c = r.get('t').cloud;
    let left = 0;
    for (let i = 0; i < c.n; i++) {
        const x = c.xs[i];
        assert.ok(Math.abs(Math.abs(x - 5) - Math.sqrt(3)) < 0.05, `x = ${x}`);
        if (x < 5) left++;
    }
    near(left / c.n, 0.284, 0.06, 'share of the near crossing');
});

test('a report measured from a point also places that point', () => {
    const { r } = solveText('Alpha @ 10, 5\nAlpha: Bearing 90° from Spotter\nSpotter: Distance 3.00km from Alpha');
    const s = r.get('spotter');
    assert.strictEqual(s.status, 'solved');
    near(s.stats.x, 7, 0.02, 'x'); near(s.stats.y, 5, 0.03, 'y');
});

test('reports that can\'t all be true are flagged with the one to check', () => {
    // A, B and D all see T at (5, 5); C's bearing is the wrong way round (it should be 225).
    const { r } = solveText('A @ 2, 2\nB @ 8, 2\nC @ 8, 8\nD @ 5, 1\nT: Bearing 45° from A\nT: Bearing 315° from B\nT: Bearing 45° from C\nT: Bearing 0° from D');
    const t = r.get('t');
    assert.strictEqual(t.status, 'conflict');
    same(t.culprits, [7]);
    near(t.stats.x, 5, 0.05, 'the map shows the answer without the bad report');
});

test('grid positions: anywhere in the square by default, or its middle', () => {
    const { r } = solveText('Turret - B3 4:2');
    const c = r.get('turret').cloud;
    for (let i = 0; i < c.n; i++) assert.ok(c.xs[i] >= 1.4 && c.xs[i] <= 1.5 && c.ys[i] >= 2.2 && c.ys[i] <= 2.3);
    const centre = solveText('Turret - B3 4:2', { gridMode: 'centre' }).r.get('turret');
    assert.strictEqual(centre.status, 'exact');
    near(centre.cloud.xs[0], 1.45, 1e-9, 'x'); near(centre.cloud.ys[0], 2.25, 1e-9, 'y');
});

test('a logged shot and its correction photo narrow the target down', () => {
    // A shot at the middle of FDC1's streak; the photo's arrow (turned 12 degrees, inside a +-20 tier)
    // and its 0.5 km distance band, worked out from FDC1's real position.
    const shotLine = 'Shot1: Bearing 93.8° & Distance 13.00km from Turret';
    const shot = solveText(`${EXAMPLE}\n${shotLine}`).r.get('shot1').stats;
    const [fx, fy] = TRUE.fdc1;
    const arrow = Math.round((G.bearing(shot.x, shot.y, fx, fy) + 12) % 360);
    const lo = Math.floor(G.distance(shot.x, shot.y, fx, fy) / 0.5) * 0.5;
    const { r } = solveText(`${EXAMPLE}\n${shotLine}\nFDC1: brg ${arrow}±20 from Shot1\nFDC1: dist ${lo}-${lo + 0.5} from Shot1`);
    const fdc1 = r.get('fdc1');
    assert.ok(fdc1.stats.spread < 0.4, `spread ${fdc1.stats.spread} km`);
    assert.ok(reach(fdc1.cloud, TRUE.fdc1) < 0.03);
    assert.ok(S.aim(fdc1.cloud, r.get('turret').cloud, 0.25).shots[0].hit > 0.8);
});

test('aim: a known target gets its exact bearing and range, a sure hit', () => {
    const { r } = solveText('Turret @ 1, 1\nT @ 4, 5');
    const a = S.aim(r.get('t').cloud, r.get('turret').cloud, 0.25);
    assert.strictEqual(a.shots.length, 1);
    near(a.shots[0].bearing, G.bearing(1, 1, 4, 5), 1e-9, 'bearing');
    near(a.shots[0].range, 5, 1e-9, 'range');
    assert.strictEqual(a.shots[0].hit, 1);
});

test('aim: a long streak gets follow-up shots that cover more of it', () => {
    const { r } = solveText(EXAMPLE);
    const a = S.aim(r.get('fdc1').cloud, r.get('turret').cloud, 0.25);
    assert.ok(a.shots[0].hit < 0.5, 'one HE shell can\'t cover a 1 km streak');
    assert.ok(a.shots.length > 1);
    for (let i = 1; i < a.shots.length; i++) assert.ok(a.shots[i].total > a.shots[i - 1].total);
    // A bigger blast covers more.
    const big = S.aim(r.get('fdc1').cloud, r.get('turret').cloud, 3.0);
    assert.ok(big.shots[0].hit > 0.95);
});
