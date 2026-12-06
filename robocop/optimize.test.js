// Run from the repo root with: node --test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ctx = { Date };
vm.createContext(ctx);
const src = ['data.js', 'sim.js', 'optimize.js'].map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');
vm.runInContext(src + '\nthis.auto9Data = auto9Data; this.Auto9Sim = Auto9Sim; this.Auto9Optimize = Auto9Optimize;', ctx);
const { auto9Data, Auto9Sim: Sim, Auto9Optimize: Opt } = ctx;
const board = (id) => auto9Data.games.rogueCity.boards.find(b => b.id === id);

// The same HiGHS build the site ships.
let highs;
test.before(async () => { highs = await require('./vendor/highs.js')(); });
const solve = (b, chips, options) => Opt.optimize(highs, b, chips, { technology: 10, ...options });

// The chips of a real Tier 4.2 build plus three spares, as [shape, rotation, boost].
const CHIPS = [
    ['LShape', 0, 21], ['LShape', 2, 13], ['TShape', 2, 19], ['PassThrough', 0, 20], ['LShape', 3, 23],
    ['TShape', 1, 18], ['LShape', 1, 15], ['TShape', 0, 18], ['LShape', 1, 12], ['PassThrough', 0, 18],
    ['DeadEnd', 3, 17], ['Omni', 1, 17], ['TShape', 3, 14],
].map(([shape, rotation, boost], i) => ({ id: `c${i}`, shape, rotation, boost }));

const EVEN = { MagazineCapacity: 1, WeaponSpread: 1, ReloadSpeed: 1, WeaponDamage: 1, ArmorPiercing: 1 };

// Scores a layout with the simulator, independently of the optimizer:
// Σ weight × (boost × (1 + tech/20) − powered penalty %), with Technology 10.
function evaluate(b, placements, chips, weights) {
    const map = new Map(placements.map(p => [p.slot, chips.find(c => c.id === p.chipId)]));
    const r = Sim.simulate(b, map);
    const pen = Sim.penaltyPoints(r);
    const score = Sim.STATS.reduce((a, s) => a + (weights[s] || 0) * (r.boosts[s] * 1.5 - pen), 0);
    return { r, score, allPowered: [...map.keys()].every(s => r.powered.has(s)) };
}
const near = (a, b) => Math.abs(a - b) < 1e-9;

test('beats or matches the hand-made Tier 4.2 build, and reports its own score honestly', () => {
    const b = board('Tier4_2');
    const res = solve(b, CHIPS, { weights: EVEN, timeLimitMs: 60000 });
    const e = evaluate(b, res.placements, CHIPS, EVEN);
    assert.ok(res.complete);
    assert.ok(e.allPowered, 'every placed chip gets power');
    assert.ok(near(res.score, e.score), `${res.score} vs ${e.score}`);
    assert.ok(res.score >= 265.5, 'the saved build: 177 boost × 1.5, no penalties');
    assert.strictEqual(new Set(res.placements.map(p => p.chipId)).size, res.placements.length, 'no chip used twice');
});

test('no-penalty and required perks are respected', () => {
    const b = board('Tier4_2');
    const noPen = solve(b, CHIPS, { weights: EVEN, noPenalty: true, timeLimitMs: 60000 });
    assert.ok(noPen.feasible);
    assert.strictEqual(evaluate(b, noPen.placements, CHIPS, EVEN).r.penalties.length, 0);

    const both = solve(b, CHIPS, { weights: EVEN, requiredPerks: ['Piercer', 'LaserFocus'], timeLimitMs: 60000 });
    assert.ok(both.feasible);
    const perks = evaluate(b, both.placements, CHIPS, EVEN).r.perks;
    for (const p of ['Piercer', 'LaserFocus']) assert.ok(perks.includes(p), p);

    assert.strictEqual(solve(b, CHIPS, { weights: EVEN, requiredPerks: ['AutoFeeder'] }).feasible, false, 'perk not on this board');
});

// Every way to put some of `chips` into the board's slots (each chip at most once).
function bruteForce(b, chips, weights, noPenalty) {
    const slots = b.nodes.filter(n => n.type === 'Stat').map(n => n.index);
    let best = -1;
    const placed = [];
    const used = new Set();
    (function go(i) {
        if (i === slots.length) {
            const e = evaluate(b, placed, chips, weights);
            if (!(noPenalty && e.r.penalties.length)) best = Math.max(best, e.score);
            return;
        }
        go(i + 1);
        for (const c of chips) {
            if (used.has(c.id)) continue;
            used.add(c.id);
            placed.push({ slot: slots[i], chipId: c.id });
            go(i + 1);
            placed.pop();
            used.delete(c.id);
        }
    })(0);
    return best;
}

test('finds the true best layout on the tutorial board (checked by trying every layout)', () => {
    const b = board('Tier2_Tutorial');
    const chips = CHIPS.filter((c, i) => [0, 2, 3, 5, 11].includes(i));
    for (const weights of [EVEN, { WeaponDamage: 5, ReloadSpeed: 2, MagazineCapacity: 0, WeaponSpread: 1, ArmorPiercing: 3 }]) {
        for (const noPenalty of [false, true]) {
            const res = solve(b, chips, { weights, noPenalty, timeLimitMs: 60000 });
            assert.ok(res.complete);
            assert.ok(near(res.feasible ? res.score : -1, bruteForce(b, chips, weights, noPenalty)), JSON.stringify({ weights, noPenalty }));
        }
    }
});

test('weights steer chips toward the stats you care about', () => {
    const b = board('Tier4_2');
    const damage = { WeaponDamage: 5, MagazineCapacity: 0, WeaponSpread: 0, ReloadSpeed: 0, ArmorPiercing: 0 };
    const res = solve(b, CHIPS, { weights: damage, timeLimitMs: 60000 });
    const e = evaluate(b, res.placements, CHIPS, damage);
    const damageSlots = b.nodes.filter(n => n.type === 'Stat' && n.stat === 'WeaponDamage').length;
    const top = CHIPS.map(c => c.boost).sort((x, y) => y - x).slice(0, damageSlots).reduce((a, x) => a + x, 0);
    assert.ok(e.r.boosts.WeaponDamage >= 72, 'at least the saved build\'s damage');
    assert.ok(e.r.boosts.WeaponDamage <= top);
});

test('leaves no free chip unplaced, even for stats weighted 0', () => {
    const damage = { WeaponDamage: 5, MagazineCapacity: 0, WeaponSpread: 0, ReloadSpeed: 0, ArmorPiercing: 0 };
    for (const id of ['Tier4_2', 'Tier5_3', 'Tier6']) {
        const b = board(id);
        const res = solve(b, CHIPS, { weights: damage, timeLimitMs: 60000 });
        const map = new Map(res.placements.map(p => [p.slot, CHIPS.find(c => c.id === p.chipId)]));
        const base = Sim.simulate(b, map);
        const used = new Set(res.placements.map(p => p.chipId));
        for (const n of b.nodes.filter(x => x.type === 'Stat' && !map.has(x.index))) {
            for (const c of CHIPS.filter(x => !used.has(x.id))) {
                const r = Sim.simulate(b, new Map(map).set(n.index, c));
                const free = r.powered.has(n.index) && [...map.keys()].every(s => r.powered.has(s))
                    && Sim.penaltyPoints(r) === Sim.penaltyPoints(base);
                assert.ok(!free, `${id}: chip ${c.id} could go in slot ${n.index} for free`);
            }
        }
    }
});

const layoutKey = (list) => list.map(p => `${p.slot}:${p.chipId}`).sort().join(',');

test('keeps a best layout as it is, and keeping never costs score', () => {
    // Every chip also in each other rotation at the same boost: plenty of equally good swaps.
    const chips = CHIPS.flatMap(c => [0, 1, 2, 3].map(rotation => ({ ...c, id: rotation === c.rotation ? c.id : `${c.id}r${rotation}`, rotation })));
    const b = board('Tier4_2');
    const best = solve(b, chips, { weights: EVEN, timeLimitMs: 60000 });
    assert.ok(best.complete);
    // Same chips in another order (other groups, other first ids), with the best layout on the board.
    const again = solve(b, [...chips].reverse(), { weights: EVEN, current: best.placements, timeLimitMs: 60000 });
    assert.ok(near(again.score, best.score));
    assert.strictEqual(layoutKey(again.placements), layoutKey(best.placements));
    // A poor layout on the board doesn't hold the optimizer back.
    const poor = best.placements.map((p, i, all) => ({ slot: p.slot, chipId: all[(i + 1) % all.length].chipId }));
    const better = solve(b, chips, { weights: EVEN, current: poor, timeLimitMs: 60000 });
    assert.ok(near(better.score, best.score));
});
