// Run from the repo root with: node --test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ctx = {};
vm.createContext(ctx);
const src = ['data.js', 'sim.js', 'maps.js'].map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');
vm.runInContext(src + '\nthis.auto9Data = auto9Data; this.Auto9Sim = Auto9Sim; this.Auto9Map = Auto9Map;', ctx);
const { auto9Data, Auto9Sim: Sim, Auto9Map } = ctx;
const games = Object.values(auto9Data.games);
const board = (id) => auto9Data.games.rogueCity.boards.find(b => b.id === id);

// A real Tier 4.2 build from a save, with the stats and perks the game saved for it.
const TIER4_2 = [
    [1, 'LShape', 0, 21], [5, 'LShape', 2, 13], [6, 'TShape', 2, 19], [18, 'PassThrough', 0, 20],
    [25, 'LShape', 3, 23], [28, 'TShape', 1, 18], [30, 'LShape', 1, 15], [31, 'TShape', 0, 18],
    [32, 'LShape', 1, 12], [38, 'PassThrough', 0, 18],
];
const chips = (list) => new Map(list.map(([slot, shape, rotation, boost]) => [slot, { shape, rotation, boost }]));

test('a real Tier 4.2 build gives the stats and perks the game saved', () => {
    const r = Sim.simulate(board('Tier4_2'), chips(TIER4_2));
    for (const [slot] of TIER4_2) assert.ok(r.powered.has(slot), `chip in slot ${slot} is powered`);
    assert.deepStrictEqual({ ...r.boosts }, { MagazineCapacity: 31, WeaponSpread: 20, ReloadSpeed: 39, WeaponDamage: 72, ArmorPiercing: 15 });
    assert.deepStrictEqual([...r.perks].sort(), ['LaserFocus', 'MoreGore']);
    assert.strictEqual(r.penalties.length, 0);
    // The game showed 46.0 / 30.0 / 58.0 / 108.0 / 22.0 at Technology 10.
    assert.deepStrictEqual([...Sim.STATS.map(s => Sim.percent(r.boosts[s], 10))], [46, 30, 58, 108, 22]);
});

test('chip percents round half to even like the game (Technology 10)', () => {
    // boost -> shown in game: 13 -> 20 (19.5), 19 -> 28 (28.5), 21 -> 32 (31.5), 23 -> 34 (34.5), 15 -> 22 (22.5)
    assert.deepStrictEqual([13, 19, 21, 23, 15, 20].map(b => Sim.percent(b, 10)), [20, 28, 32, 34, 22, 30]);
    assert.strictEqual(Sim.percent(20, 0), 20);
});

test('found chips get stronger after missions 10 and 19 (Unfinished Business: 2 and 5)', () => {
    const ranges = (game, missions) => missions.map(n => [...Sim.chipBoostRange(auto9Data.games[game].chipSteps, n)]);
    assert.deepStrictEqual(ranges('rogueCity', [1, 10, 11, 19, 20, 27]), [[10, 15], [10, 15], [15, 20], [15, 20], [20, 25], [20, 25]]);
    assert.deepStrictEqual(ranges('unfinishedBusiness', [1, 2, 3, 5, 6, 11]), [[10, 15], [10, 15], [15, 20], [15, 20], [20, 25], [20, 25]]);
});

test('merging three chips: average + 2…5 as the floor, a roll up to the story cap, 30 at most', () => {
    const chances = (boosts, cap) => Object.fromEntries(Sim.mergeOutcomes(boosts, cap).map(([b, p]) => [b, Math.round(p * 1e6) / 1e6]));
    // Weak chips late in the story: a floor of 12…15, then anything up to 25.
    const weak = Sim.mergeOutcomes([10, 10, 11], 25);
    assert.deepStrictEqual([weak[0][0], weak.at(-1)[0]], [12, 25]);
    assert.ok(Math.abs(weak[0][1] - 1 / 4 / 14) < 1e-12);
    // Above the cap the floor is the result: ⌊41 / 3⌋ = 13, + 2…5.
    assert.deepStrictEqual(chances([14, 14, 13], 15), { 15: 0.25, 16: 0.25, 17: 0.25, 18: 0.25 });
    // 25 + 5 hits 30 on the first roll; otherwise a fresh 27…30.
    assert.deepStrictEqual(chances([25, 25, 25], 25), { 27: 0.1875, 28: 0.1875, 29: 0.1875, 30: 0.4375 });
    for (const [boosts, cap] of [[[10, 10, 11], 25], [[12, 18, 20], 20], [[28, 29, 30], 15]]) {
        assert.ok(Math.abs(Sim.mergeOutcomes(boosts, cap).reduce((a, [, p]) => a + p, 0) - 1) < 1e-12);
    }
});

test('merges are only suggested when they should beat the best chip going in', () => {
    // Plans come from the test's vm context; JSON copies them into this one for deepStrictEqual.
    const plan = (boosts, cap) => JSON.parse(JSON.stringify(Sim.planMerges(boosts, cap)));
    const boostsOf = (boosts, cap) => plan(boosts, cap).map(three => three.map(i => boosts[i]).sort((a, b) => a - b));
    // Early (cap 15): 16 + 11 + 11 gives 15.6 on average, less than the 16 it uses up.
    assert.deepStrictEqual(plan([16, 11, 11], 15), []);
    // 18 + 17 + 12 early gives 17…20, 18.5 on average, but beats the 18 only half the time.
    assert.deepStrictEqual(plan([18, 17, 12], 15), []);
    assert.strictEqual(plan([18, 17, 12], 25).length, 1);
    // Only the weakest three gain; the 16 isn't dragged into a losing merge.
    const boosts = [16, 10, 11, 10, 11, 10];
    assert.deepStrictEqual(boostsOf(boosts, 15), [[10, 10, 10]]);
    // Late (cap 25) the same chips are all worth merging: two merges, every chip used once.
    const late = plan(boosts, 25);
    assert.strictEqual(late.length, 2);
    assert.deepStrictEqual(late.flat().sort(), [0, 1, 2, 3, 4, 5]);
});

test('quest targets are done once their quest moves past their stage, current while it is on it', () => {
    const progress = (parts, quests) => Auto9Map.targetProgress(parts, quests);
    // A real quest from the live game: stages are revisited and skipped.
    const lab = { state: 'Active', stage: 39, history: [0, 1, 60, 1, 2, 3, 4, 5, 19, 20, 38, 39] };
    const quests = { lab, done: { state: 'Completed', stage: 4, history: [0, 1, 2, 3, 4] }, idle: { state: 'Inactive', stage: 0, history: [0] } };
    assert.strictEqual(progress([['lab', [3]]], quests), 'done');      // went through 3, moved on
    assert.strictEqual(progress([['lab', [39]]], quests), 'current'); // the step it's on
    assert.strictEqual(progress([['lab', [38, 39]]], quests), 'current');
    assert.strictEqual(progress([['lab', [45]]], quests), null);      // not reached yet
    assert.strictEqual(progress([['done', [4]]], quests), 'done');    // completed on that stage
    assert.strictEqual(progress([['done', []]], quests), 'done');
    assert.strictEqual(progress([['idle', [0]]], quests), null);      // set up, never started
    assert.strictEqual(progress([['unknown', [0]]], quests), null);   // not started at all
    // Shared by two quests: done only when both are, current when either is on it.
    assert.strictEqual(progress([['done', [4]], ['lab', [39]]], quests), 'current');
    assert.strictEqual(progress([['done', [4]], ['lab', [2]]], quests), 'done');
});

test('every board location and save level points at exactly one mission', () => {
    for (const game of games) {
        const names = new Set(game.missions.map(m => m.mission));
        for (const b of game.boards) for (const f of b.found) assert.ok(names.has(f.mission), `${game.name} ${b.id}: ${f.mission}`);
        const levels = game.missions.flatMap(m => m.levels);
        assert.strictEqual(new Set(levels).size, levels.length, game.name);
    }
    const rc = auto9Data.games.rogueCity.missions;
    assert.strictEqual(rc.find(m => m.levels.includes('L19_INT_Sewers_ALL')).mission, '20 - Downtown');
});

test('every mission has a map, and every map marker sits on its floor and names real quest steps', () => {
    for (const game of games) {
        for (const m of game.missions) assert.ok(m.levels.some(row => game.maps[row]), `${game.name} ${m.mission} has no map`);
        for (const [row, map] of Object.entries(game.maps)) {
            assert.ok(map.floors[map.start], `${row}: start floor`);
            const items = map.floors.flatMap(f => f.markers).filter(mk => mk.k !== 'objective').map(mk => mk.i);
            assert.ok(items.every(i => typeof i === 'string' && i), `${row}: marker without an id`);
            assert.strictEqual(new Set(items).size, items.length, `${row}: two items share an id, so marking one would mark both`);
            for (const f of map.floors) {
                assert.ok(f.world.length === 3 && f.world.every(Number.isFinite) && f.world[2] > 0, `${row}: floor world rectangle`);
                for (const mk of f.markers) {
                    assert.ok(mk.u >= 0 && mk.u <= 1 && mk.v >= 0 && mk.v <= 1, `${row}: marker off its image`);
                    // A save marks board pickups by the boards it owns.
                    if (mk.k === 'board') assert.ok(game.boards.some(b => b.id === mk.b), `${row}: board marker without a known board`);
                    if (mk.k !== 'objective') continue;
                    for (const [id, stages] of mk.q) {
                        const quest = game.quests[id];
                        assert.ok(quest, `${row}: unknown quest ${id}`);
                        for (const s of stages) assert.ok(quest.steps[s], `${row}: ${id} has no step ${s}`);
                    }
                }
            }
        }
    }
    // Who Killed Simon Page? points at Simon's office for finding Agatha (step 14).
    const office = auto9Data.games.rogueCity.maps.L19_INT_SimonOffice_ALL.floors.flatMap(f => f.markers);
    assert.ok(office.some(mk => mk.k === 'objective' && mk.q.some(([id, s]) => id === 'OB_L19_SQ_CSI2' && s.includes(14))));
});

test('the live player lands on the floor the game shows there', () => {
    // UB Dumpster: floor 03's box reaches z 991, floor 04's starts at 830; in the overlap the
    // player stands on floor 04 (the box with the higher bottom).
    const map = auto9Data.games.unfinishedBusiness.maps.DLC_L03_Dumpster_ALL;
    const floorOf = (name) => map.floors.findIndex(f => f.image.endsWith(`${name}.webp`));
    const upper = map.floors[floorOf('T_DLC_L03_Dumpster_04')].boxes.find(b => b[2] > 800 && b[2] < 900);
    const lower = map.floors[floorOf('T_DLC_L03_Dumpster_03')].boxes.find(b => b[5] > 900 && b[5] < 1000);
    const x = (Math.max(upper[0], lower[0]) + Math.min(upper[3], lower[3])) / 2;
    const y = (Math.max(upper[1], lower[1]) + Math.min(upper[4], lower[4])) / 2;
    assert.strictEqual(Auto9Map.floorAt(map, x, y, 900), floorOf('T_DLC_L03_Dumpster_04'));
    assert.strictEqual(Auto9Map.floorAt(map, x, y, 500), floorOf('T_DLC_L03_Dumpster_03'));
    // Outside every box: the level's own map.
    assert.strictEqual(Auto9Map.floorAt(map, x, y, -100000), map.start);
    for (const game of games) {
        for (const [row, m] of Object.entries(game.maps)) {
            for (const f of m.floors) for (const b of f.boxes) assert.ok(b.length === 6 && b[0] <= b[3] && b[1] <= b[4] && b[2] <= b[5], `${row}: floor box`);
        }
    }
});

test('a chip turned away from the power cuts off everything behind it', () => {
    // The straight chip in slot 18 carries power left-right; turned upright it blocks.
    const turned = TIER4_2.map(c => (c[0] === 18 ? [18, 'PassThrough', 1, 20] : c));
    const r = Sim.simulate(board('Tier4_2'), chips(turned));
    assert.deepStrictEqual(TIER4_2.map(c => c[0]).filter(s => !r.powered.has(s)), [18, 25, 28, 30, 31, 32, 38]);
    assert.deepStrictEqual({ ...r.boosts }, { MagazineCapacity: 13, WeaponSpread: 0, ReloadSpeed: 21, WeaponDamage: 19, ArmorPiercing: 0 });
    assert.strictEqual(r.perks.length, 0);
});

// A real Tier 5.3 build (save "24 - Downtown", Technology 10) with what the game stored for it.
const TIER5_3 = [
    [4, 'PassThrough', 1, 24], [3, 'DeadEnd', 2, 25], [15, 'LShape', 3, 28], [30, 'Omni', 2, 20],
    [7, 'PassThrough', 1, 22], [11, 'PassThrough', 3, 23], [10, 'PassThrough', 2, 22], [6, 'PassThrough', 3, 17],
    [1, 'DeadEnd', 2, 12], [24, 'TShape', 1, 17], [21, 'Omni', 1, 20], [25, 'PassThrough', 0, 23],
];

test('perks pass power on and penalties come off every stat, as in a real save', () => {
    const r = Sim.simulate(board('Tier5_3'), chips(TIER5_3));
    // Full Auto is only reachable through the More Gore perk; the game had it active.
    assert.deepStrictEqual([...r.perks].sort(), ['AutoFeeder', 'FullAutoMode', 'LaserFocus', 'MoreGore']);
    assert.strictEqual(Sim.penaltyPoints(r), 40);
    // The game stored these exact stat values: boost × 1.5 − 40.
    const stored = { MagazineCapacity: 36.5, WeaponSpread: 32, ReloadSpeed: 20, WeaponDamage: 68, ArmorPiercing: 23 };
    for (const s of Sim.STATS) assert.strictEqual(r.boosts[s] * 1.5 - 40, stored[s], s);
    assert.deepStrictEqual({ ...Sim.stats(r, 10) }, { MagazineCapacity: 36, WeaponSpread: 32, ReloadSpeed: 20, WeaponDamage: 68, ArmorPiercing: 23 });
});

test('penalties take power but do not pass it on', () => {
    const nodes = [
        { index: 0, row: 0, col: 0, type: 'Start', routes: ['Right'] },
        { index: 1, row: 0, col: 1, type: 'Penalty', routes: ['Left', 'Right'], penalty: 0.1 },
        { index: 2, row: 0, col: 2, type: 'Base', routes: ['Left'] },
    ];
    assert.deepStrictEqual([...Sim.simulate({ nodes }, new Map()).powered].sort(), [0, 1]);
});

test('chip connectors turn clockwise with RotationOffset', () => {
    assert.deepStrictEqual([...Sim.connectors('LShape', 1)], ['Left', 'Top']);
    assert.deepStrictEqual([...Sim.connectors('PassThrough', 1)], ['Top', 'Down']);
    assert.deepStrictEqual([...Sim.connectors('DeadEnd', 3)], ['Down']);
});

test('every board is a consistent grid: unique cells, two-way traces, a power supply', () => {
    for (const b of games.flatMap(g => g.boards)) {
        const cells = new Set(b.nodes.map(n => `${n.row},${n.col}`));
        assert.strictEqual(cells.size, b.nodes.length, `${b.id} has overlapping nodes`);
        assert.ok(b.nodes.some(n => n.type === 'Start'), `${b.id} has no power supply`);
        for (const n of b.nodes) {
            for (const dir of n.routes) {
                const t = Sim.neighbor(b, n, dir);
                assert.ok(t && t.routes.includes(Sim.OPPOSITE[dir]), `${b.id} node ${n.index} ${dir} is one-way`);
            }
        }
    }
});
