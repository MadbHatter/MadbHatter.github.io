// Auto-9 board simulation: which nodes get power, which perks and penalties are
// reached, and how much each stat gains. No DOM here, so the same file runs in the
// page and under `node --test`.
//
// Rules (checked against real saves and in-game screenshots):
// - Power starts at Start nodes and runs along every trace (Base nodes conduct in all
//   their routes).
// - A Stat node only conducts with a chip in it. Power has to enter through one of the
//   chip's connectors and leaves through the others, limited to the node's routes.
// - Perk and Penalty nodes are end points: reaching one switches it on.
// - A powered chip adds Boost × (1 + Technology / 20) percent to its node's stat.
//   The game shows that rounded half to even (19.5 → 20, 28.5 → 28).

const Auto9Sim = (() => {
    const DIRS = ['Top', 'Right', 'Down', 'Left']; // clockwise
    const DELTA = { Top: [-1, 0], Right: [0, 1], Down: [1, 0], Left: [0, -1] };
    const OPPOSITE = { Top: 'Down', Down: 'Top', Left: 'Right', Right: 'Left' };
    const STATS = ['MagazineCapacity', 'WeaponSpread', 'ReloadSpeed', 'WeaponDamage', 'ArmorPiercing'];

    // Chip connectors at rotation 0. Each rotation step turns the chip 90° clockwise.
    const SHAPES = {
        Omni: ['Top', 'Right', 'Down', 'Left'],
        TShape: ['Left', 'Right', 'Down'],
        LShape: ['Down', 'Left'],
        PassThrough: ['Left', 'Right'],
        DeadEnd: ['Left'],
    };

    function connectors(shape, rotation) {
        const base = SHAPES[shape];
        if (!base) throw new Error(`Unknown chip shape "${shape}"`);
        const r = ((rotation % 4) + 4) % 4;
        return base.map(d => DIRS[(DIRS.indexOf(d) + r) % 4]);
    }

    const grids = new WeakMap();
    function grid(board) {
        let g = grids.get(board);
        if (!g) {
            g = new Map(board.nodes.map(n => [`${n.row},${n.col}`, n]));
            grids.set(board, g);
        }
        return g;
    }

    function neighbor(board, node, dir) {
        const [dr, dc] = DELTA[dir];
        return grid(board).get(`${node.row + dr},${node.col + dc}`);
    }

    // Directions a node passes power through, or null if it can't take any.
    // `chips` maps slot index -> { shape, rotation, boost }.
    function conducting(node, chips) {
        if (node.type === 'Stat') {
            const chip = chips.get(node.index);
            if (!chip) return null;
            const out = connectors(chip.shape, chip.rotation);
            return node.routes.filter(d => out.includes(d));
        }
        return node.routes;
    }

    // Returns the powered node indices, the traces power runs along ("index:Dir" for
    // both ends), the boost sum per stat, and the perks and penalties reached.
    function simulate(board, chips) {
        const powered = new Set();
        const queue = [];
        for (const n of board.nodes) {
            if (n.type === 'Start') { powered.add(n.index); queue.push(n); }
        }
        while (queue.length) {
            const node = queue.pop();
            if (node.type === 'Perk' || node.type === 'Penalty') continue; // end points
            for (const dir of conducting(node, chips) || []) {
                const next = neighbor(board, node, dir);
                if (!next || powered.has(next.index)) continue;
                const back = conducting(next, chips);
                if (!back || !back.includes(OPPOSITE[dir])) continue;
                powered.add(next.index);
                queue.push(next);
            }
        }

        const lit = new Set();
        const boosts = Object.fromEntries(STATS.map(s => [s, 0]));
        const perks = [];
        const penalties = [];
        for (const node of board.nodes) {
            if (!powered.has(node.index)) continue;
            if (node.type === 'Stat') boosts[node.stat] += chips.get(node.index).boost;
            else if (node.type === 'Perk') perks.push(node.perk);
            else if (node.type === 'Penalty') penalties.push(node.penalty);
            for (const dir of conducting(node, chips)) {
                const next = neighbor(board, node, dir);
                if (next && powered.has(next.index) && (conducting(next, chips) || []).includes(OPPOSITE[dir])) lit.add(`${node.index}:${dir}`);
            }
        }
        return { powered, lit, boosts, perks, penalties };
    }

    // Rounds numerator / denominator half to even, like the game's percent labels.
    function roundHalfEven(numerator, denominator) {
        const q = Math.floor(numerator / denominator);
        const twice = 2 * (numerator - q * denominator);
        if (twice > denominator) return q + 1;
        if (twice < denominator) return q;
        return q % 2 === 0 ? q : q + 1;
    }

    // Percent a chip (or a stat's boost sum) gives at a Technology level, as the game shows it.
    function percent(boost, technology) {
        return roundHalfEven(boost * (20 + technology), 20);
    }

    // Rotation for `chip` in `slot` that powers the most chips, then reaches the most perks,
    // then the least penalty; lowest rotation on ties.
    function bestRotation(board, chips, slot, chip) {
        let best = 0;
        let bestScore = null;
        for (let rotation = 0; rotation < 4; rotation++) {
            const trial = new Map(chips).set(slot, { ...chip, rotation });
            const r = simulate(board, trial);
            const score = [
                [...trial.keys()].filter(s => r.powered.has(s)).length,
                r.perks.length,
                -r.penalties.reduce((a, b) => a + b, 0),
            ];
            const diff = bestScore && score.map((v, i) => v - bestScore[i]).find(d => d !== 0);
            if (!bestScore || diff > 0) {
                best = rotation;
                bestScore = score;
            }
        }
        return best;
    }

    return { DIRS, OPPOSITE, STATS, SHAPES, connectors, neighbor, simulate, percent, bestRotation };
})();

if (typeof module !== 'undefined') module.exports = Auto9Sim;
