// Auto-9 board simulation: which nodes get power, which perks and penalties are
// reached, and how much each stat gains. No DOM here, so the same file runs in the
// page and under `node --test`.
//
// Rules (checked against real saves and in-game screenshots):
// - Power starts at Start nodes and runs along every trace (Base nodes conduct in all
//   their routes).
// - A Stat node only conducts with a chip in it. Power has to enter through one of the
//   chip's connectors and leaves through the others, limited to the node's routes.
// - Perks pass power on along their traces like a trace does; reaching one switches it on.
//   Penalty nodes are end points (none has a second trace anyway).
// - Stat % = Σ powered chip Boost × (1 + Technology / 20) − Σ powered penalty %, the same
//   penalty taken off every stat. The game shows the chip part rounded half to even
//   (19.5 → 20, 28.5 → 28). Checked against every save: perks passing power is what makes
//   Full Auto active on a Tier 5.3 build. No save has a stat pushed below 0, so whether the
//   game stops at 0 is unknown; it isn't clamped here.

const Auto9Sim = (() => {
    const DIRS = ['Top', 'Right', 'Down', 'Left']; // clockwise
    const DELTA = { Top: [-1, 0], Right: [0, 1], Down: [1, 0], Left: [0, -1] };
    const OPPOSITE = { Top: 'Down', Down: 'Top', Left: 'Right', Right: 'Left' };
    const STATS = ['MagazineCapacity', 'WeaponSpread', 'ReloadSpeed', 'WeaponDamage', 'ArmorPiercing'];

    // Chip connectors at RotationOffset 0; each step turns them 90° clockwise. Every chip
    // drops with a fixed RotationOffset (the game has no way to turn a chip).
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
            if (node.type === 'Penalty') continue; // end point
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

    // Penalty percentage points powered in a simulate() result.
    function penaltyPoints(result) {
        return result.penalties.reduce((a, x) => a + Math.round(x * 100), 0);
    }

    // Boost range [min, max] of chips found during a mission (and the ceiling of merged chips).
    // The chip randomizer steps it up once the main quests of missions 10 and 19 are complete
    // (objectives OB_L10_MQ_PoliceStation and OB_L19_MQ_PoliceStation).
    function chipBoostRange(mission) {
        return mission > 19 ? [20, 25] : mission > 10 ? [15, 20] : [10, 15];
    }

    // Each stat's percent as the game's Auto-9 panel shows it, for a simulate() result.
    function stats(result, technology) {
        const pen = penaltyPoints(result);
        return Object.fromEntries(STATS.map(s => [s, percent(result.boosts[s], technology) - pen]));
    }

    return { DIRS, OPPOSITE, STATS, SHAPES, connectors, neighbor, simulate, percent, penaltyPoints, stats, chipBoostRange };
})();

if (typeof module !== 'undefined') module.exports = Auto9Sim;
