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

    // Boost range [min, max] of chips found during a mission. The chip randomizer steps it up once
    // the main quests of the two missions in `steps` (a game's chipSteps in data.js) are complete.
    function chipBoostRange(steps, mission) {
        return mission > steps[1] ? [20, 25] : mission > steps[0] ? [15, 20] : [10, 15];
    }

    // The boosts merging three chips can give, as [boost, chance] sorted by boost (the merge
    // board's MergeChips + SetChipProperties): avg = ⌊sum / 3⌋; a roll avg + 2…5 of 30 or more
    // makes the floor 30, else the floor is a fresh avg + 2…5; the boost is then a roll from the
    // floor up to `cap` (the story's chip cap: 15, 20 or 25), or the floor when that's above the
    // cap. The new chip's shape and rotation are random, whatever went in.
    function mergeOutcomes(boosts, cap) {
        const avg = Math.floor(boosts.reduce((a, b) => a + b, 0) / 3);
        const chance = new Map();
        const add = (boost, p) => chance.set(boost, (chance.get(boost) || 0) + p);
        const fromFloor = (floor, p) => {
            if (floor >= cap) return add(floor, p);
            for (let b = floor; b <= cap; b++) add(b, p / (cap - floor + 1));
        };
        for (let first = 2; first <= 5; first++) {
            if (avg + first >= 30) fromFloor(30, 1 / 4);
            else for (let second = 2; second <= 5; second++) fromFloor(avg + second, 1 / 16);
        }
        return [...chance].sort((a, b) => a[0] - b[0]);
    }

    // Which spare chips to merge (`boosts` of chips on no board): index triples, best first. A
    // merge uses up three chips for one, so it's only worth it when the result should beat the
    // best of the three: on average, and in at least 3 rolls out of 4 (a coin flip that may cost
    // two good chips isn't). Close boosts merge best (the result follows the average), so the
    // candidates are three neighbors in boost order; the one gaining the most goes first, until
    // no merge is worth it. The other chips are better kept.
    function planMerges(boosts, cap) {
        const gain = (three) => {
            const best = Math.max(...three.map(i => boosts[i]));
            const outcomes = mergeOutcomes(three.map(i => boosts[i]), cap);
            const beats = outcomes.reduce((a, [b, p]) => a + (b > best ? p : 0), 0);
            return beats >= 0.75 - 1e-9 ? outcomes.reduce((a, [b, p]) => a + p * b, 0) - best : 0;
        };
        const rest = boosts.map((_, i) => i).sort((a, b) => boosts[a] - boosts[b]);
        const plan = [];
        for (;;) {
            let best = null;
            for (let i = 0; i + 3 <= rest.length; i++) {
                const g = gain(rest.slice(i, i + 3));
                if (g > 0 && (!best || g > best.g)) best = { i, g };
            }
            if (!best) return plan;
            plan.push(rest.splice(best.i, 3));
        }
    }

    // Each stat's percent as the game's Auto-9 panel shows it, for a simulate() result.
    function stats(result, technology) {
        const pen = penaltyPoints(result);
        return Object.fromEntries(STATS.map(s => [s, percent(result.boosts[s], technology) - pen]));
    }

    return { DIRS, OPPOSITE, STATS, SHAPES, connectors, neighbor, simulate, percent, penaltyPoints, stats, chipBoostRange, mergeOutcomes, planMerges };
})();

if (typeof module !== 'undefined') module.exports = Auto9Sim;
