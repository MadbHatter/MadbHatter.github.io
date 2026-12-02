// Run from the repo root with: node --test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ctx = {};
vm.createContext(ctx);
const src = ['data.js', 'sim.js'].map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');
vm.runInContext(src + '\nthis.auto9Data = auto9Data; this.Auto9Sim = Auto9Sim;', ctx);
const { auto9Data, Auto9Sim: Sim } = ctx;
const board = (id) => auto9Data.boards.find(b => b.id === id);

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

test('a chip turned away from the power cuts off everything behind it', () => {
    // The straight chip in slot 18 carries power left-right; turned upright it blocks.
    const turned = TIER4_2.map(c => (c[0] === 18 ? [18, 'PassThrough', 1, 20] : c));
    const r = Sim.simulate(board('Tier4_2'), chips(turned));
    assert.deepStrictEqual(TIER4_2.map(c => c[0]).filter(s => !r.powered.has(s)), [18, 25, 28, 30, 31, 32, 38]);
    assert.deepStrictEqual({ ...r.boosts }, { MagazineCapacity: 13, WeaponSpread: 0, ReloadSpeed: 21, WeaponDamage: 19, ArmorPiercing: 0 });
    assert.strictEqual(r.perks.length, 0);
});

test('perks and penalties take power but do not pass it on', () => {
    for (const type of ['Perk', 'Penalty']) {
        const nodes = [
            { index: 0, row: 0, col: 0, type: 'Start', routes: ['Right'] },
            { index: 1, row: 0, col: 1, type, routes: ['Left', 'Right'], perk: 'MoreGore', penalty: 0.1 },
            { index: 2, row: 0, col: 2, type: 'Base', routes: ['Left'] },
        ];
        const r = Sim.simulate({ nodes }, new Map());
        assert.deepStrictEqual([...r.powered].sort(), [0, 1], type);
    }
});

test('connectors turn clockwise and best rotation picks one that gets power', () => {
    assert.deepStrictEqual([...Sim.connectors('LShape', 1)], ['Left', 'Top']);
    assert.deepStrictEqual([...Sim.connectors('PassThrough', 1)], ['Top', 'Down']);
    const others = chips(TIER4_2.filter(c => c[0] !== 1));
    const rotation = Sim.bestRotation(board('Tier4_2'), others, 1, { shape: 'LShape', boost: 21 });
    assert.strictEqual(rotation, 0);
});

test('every board is a consistent grid: unique cells, two-way traces, a power supply', () => {
    for (const b of auto9Data.boards) {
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
