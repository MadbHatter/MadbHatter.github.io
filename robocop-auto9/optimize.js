// Finds the chip layout for a board that gives the best weighted stats, optionally with no
// powered penalty and with chosen perks powered. Needs sim.js. No DOM here, so the same file
// runs in the page's worker and under `node --test`.
//
// Search: grow the powered area out from the power supply. At each step take the slot on the
// edge of the power that has the most valuable stat and either put a chip there that takes
// power from that side, or leave the slot empty. Chips with the same connectors route power
// the same way, so the search only picks a connector pattern per slot; at the end each
// pattern's chips go best-boost-first to its best-weighted slots, which is optimal for that
// routing. Branches that can no longer beat the best layout are cut.

const Auto9Optimize = (() => {
    const { DIRS, STATS } = Auto9Sim;
    const bit = (dir) => 1 << DIRS.indexOf(dir);
    const OPP = [2, 3, 0, 1]; // Top<->Down, Right<->Left by DIRS index

    // chips: [{ id, shape, rotation, boost }]
    // options: { weights: { stat: whole number }, noPenalty, requiredPerks: [perkId], timeLimitMs,
    //            onImprove(result) called with every better layout found }
    // Score = Σ chip boost × its slot's stat weight; among equal scores, less powered penalty wins.
    // Returns { placements: [{ slot, chipId }], score, penalty, foundMs, feasible, complete, explored };
    // complete = the search finished, so no layout scores higher.
    function optimize(board, chips, options = {}) {
        const weights = Object.fromEntries(STATS.map(s => [s, Math.max(0, Math.round((options.weights || {})[s] || 0))]));
        const noPenalty = !!options.noPenalty;
        const required = new Set(options.requiredPerks || []);
        const started = Date.now();
        const deadline = started + (options.timeLimitMs ?? 5000);

        const nodes = board.nodes;
        const n = nodes.length;
        const weightOf = (node) => (node.type === 'Stat' ? (weights[node.stat] || 0) : 0);
        const routes = nodes.map(x => x.routes.reduce((m, d) => m | bit(d), 0));
        const near = nodes.map(x => DIRS.map(d => {
            const t = Auto9Sim.neighbor(board, x, d);
            return t ? t.index : -1;
        }));
        const statSlots = nodes.filter(x => x.type === 'Stat').map(x => x.index);
        const byWeight = [...statSlots].sort((a, b) => weightOf(nodes[b]) - weightOf(nodes[a]));
        const perkNodes = (id) => nodes.filter(x => x.type === 'Perk' && x.perk === id).map(x => x.index);
        const requiredNodes = [...required].map(perkNodes);

        // Chips grouped by connector pattern; boosts sorted high to low.
        const groups = new Map();
        for (const c of chips) {
            const mask = Auto9Sim.connectors(c.shape, c.rotation).reduce((m, d) => m | bit(d), 0);
            if (!groups.has(mask)) groups.set(mask, []);
            groups.get(mask).push(c);
        }
        const patterns = [...groups.entries()].map(([mask, list]) => ({ mask, chips: list.sort((a, b) => b.boost - a.boost) }));
        const left = patterns.map(p => p.chips.length);
        const allBoosts = chips.map(c => c.boost).sort((a, b) => b - a);

        const powered = new Uint8Array(n);
        const pattern = new Int8Array(n).fill(-1); // pattern index per stat slot, -1 = empty
        const skipped = new Uint8Array(n); // entry sides already tried empty, per slot
        let penaltyHit = 0;
        // Penalties in whole percent points. Weighted boosts are whole numbers, so scaling them
        // by SCALE (above any board's penalty total) makes penalty only a tie-break.
        let penaltyPoints = 0;
        const SCALE = 1000;
        const points = (i) => Math.round(nodes[i].penalty * 100);

        const outMask = (i) => {
            const t = nodes[i].type;
            if (t === 'Perk' || t === 'Penalty') return 0;
            if (t === 'Stat') return pattern[i] < 0 ? 0 : routes[i] & patterns[pattern[i]].mask;
            return routes[i];
        };
        const inMask = (i) => (nodes[i].type === 'Stat' ? (pattern[i] < 0 ? 0 : routes[i] & patterns[pattern[i]].mask) : routes[i]);

        // Powers everything reachable from `start`; returns the nodes it switched on.
        function spread(start) {
            const added = [];
            const queue = [...start];
            for (const i of queue) { if (!powered[i]) { powered[i] = 1; added.push(i); } }
            while (queue.length) {
                const i = queue.pop();
                const out = outMask(i);
                for (let d = 0; d < 4; d++) {
                    if (!(out & (1 << d))) continue;
                    const t = near[i][d];
                    if (t < 0 || powered[t] || !(inMask(t) & (1 << OPP[d]))) continue;
                    powered[t] = 1;
                    added.push(t);
                    queue.push(t);
                }
            }
            for (const i of added) if (nodes[i].type === 'Penalty') { penaltyHit++; penaltyPoints += points(i); }
            return added;
        }
        function unspread(added) {
            for (const i of added) {
                powered[i] = 0;
                if (nodes[i].type === 'Penalty') { penaltyHit--; penaltyPoints -= points(i); }
            }
        }

        // Sides an empty slot could take power from right now.
        function entrySides(i) {
            let sides = 0;
            for (let d = 0; d < 4; d++) {
                if (!(routes[i] & (1 << d))) continue;
                const t = near[i][d];
                if (t >= 0 && powered[t] && (outMask(t) & (1 << OPP[d]))) sides |= 1 << d;
            }
            return sides & ~skipped[i];
        }

        // Best boost-weighted total for the slots in use: per pattern, best chips to best slots.
        function layoutScore() {
            let total = 0;
            const bySlot = [];
            patterns.forEach((p, k) => {
                const slots = statSlots.filter(s => pattern[s] === k).sort((a, b) => weightOf(nodes[b]) - weightOf(nodes[a]));
                slots.forEach((s, j) => {
                    total += p.chips[j].boost * weightOf(nodes[s]);
                    bySlot.push({ slot: s, chipId: p.chips[j].id });
                });
            });
            return { total, bySlot };
        }

        // What power could still reach. An empty slot counts (and passes power on) only if some
        // chip pattern still in hand takes power from a side it can be reached from and that
        // wasn't tried empty; it then passes power through every side such a chip could have.
        const reach = new Uint8Array(n);
        const fill = new Uint8Array(n); // empty slots a chip could still be put into
        const slotBest = new Uint8Array(n); // best boost any chip that fits there could bring
        const inSides = new Uint8Array(n);
        const out = new Uint8Array(n);
        const nextBoost = (k) => patterns[k].chips[patterns[k].chips.length - left[k]].boost;
        function potentialReach() {
            reach.fill(0);
            fill.fill(0);
            slotBest.fill(0);
            inSides.fill(0);
            out.fill(0);
            const queue = [];
            for (let i = 0; i < n; i++) {
                if (!powered[i]) continue;
                reach[i] = 1;
                out[i] = outMask(i);
                queue.push(i);
            }
            while (queue.length) {
                const i = queue.pop();
                for (let d = 0; d < 4; d++) {
                    if (!(out[i] & (1 << d))) continue;
                    const t = near[i][d];
                    if (t < 0 || powered[t]) continue;
                    const side = 1 << OPP[d];
                    if (!(routes[t] & side) || (inSides[t] & side)) continue;
                    inSides[t] |= side;
                    const type = nodes[t].type;
                    let o = 0;
                    if (type === 'Stat') {
                        if (skipped[t] & side) continue;
                        for (let k = 0; k < patterns.length; k++) {
                            const m = patterns[k].mask;
                            if (left[k] > 0 && (m & side) && !(m & skipped[t] & routes[t])) {
                                o |= m & routes[t];
                                slotBest[t] = Math.max(slotBest[t], nextBoost(k));
                            }
                        }
                        if (!o) continue;
                        fill[t] = 1;
                    } else if (type !== 'Perk' && type !== 'Penalty') o = routes[t];
                    reach[t] = 1;
                    if ((out[t] | o) !== out[t]) { out[t] |= o; queue.push(t); }
                }
            }
        }

        // Upper bound on the score from here, minus the penalty already powered (it only grows).
        // Two bounds, both valid, the smaller one is used: (1) the best chips overall go to the
        // best-weighted usable slots; (2) every usable slot gets the best chip that fits it.
        // -Infinity when a required perk can't be reached any more.
        function cap() {
            potentialReach();
            for (const list of requiredNodes) if (!list.some(i => reach[i])) return -Infinity;
            let shared = 0;
            let each = 0;
            let j = 0;
            for (const s of byWeight) {
                const used = pattern[s] >= 0;
                if (!used && !fill[s]) continue;
                const w = weightOf(nodes[s]);
                if (j < allBoosts.length) shared += allBoosts[j++] * w;
                each += (used ? patterns[pattern[s]].chips[0].boost : slotBest[s]) * w;
            }
            return Math.min(shared, each) * SCALE - penaltyPoints;
        }

        let best = null;
        let explored = 0;
        let complete = true;
        let solved = false; // best already matches the bound for the whole board
        let rootCap = Infinity;

        function consider() {
            for (const list of requiredNodes) if (!list.some(i => powered[i])) return;
            const { total, bySlot } = layoutScore();
            const score = total * SCALE - penaltyPoints;
            if (best && score <= best.score) return;
            best = { score, total, penalty: penaltyPoints / 100, placements: bySlot, foundMs: Date.now() - started };
            if (best.score >= rootCap) solved = true;
            if (options.onImprove) options.onImprove(result());
        }

        function search() {
            if (solved) return true;
            if (++explored % 2048 === 0 && Date.now() > deadline) { complete = false; return true; }
            const c = cap();
            if (c === -Infinity || (best && c <= best.score)) return false;

            // Next slot: on the edge of the power, fewest fitting chip patterns first (they
            // decide the most), then the highest stat weight.
            let slot = -1;
            let sides = 0;
            let order = null;
            for (const s of statSlots) {
                if (pattern[s] >= 0) continue;
                const e = entrySides(s);
                if (!e) continue;
                // A pattern that also faces a side tried empty before would repeat a layout
                // already searched.
                const fits = [];
                for (let k = 0; k < patterns.length; k++) {
                    const m = patterns[k].mask;
                    if (left[k] > 0 && (m & e & routes[s]) && !(m & skipped[s] & routes[s])) fits.push(k);
                }
                if (slot < 0 || fits.length < order.length || (fits.length === order.length && weightOf(nodes[s]) > weightOf(nodes[slot]))) {
                    slot = s;
                    sides = e;
                    order = fits;
                }
            }
            if (slot < 0) { consider(); return false; }

            order.sort((a, b) => nextBoost(b) - nextBoost(a)); // best chip first
            for (const k of order) {
                pattern[slot] = k;
                left[k]--;
                const added = spread([slot]);
                const stop = !(noPenalty && penaltyHit) && search();
                unspread(added);
                left[k]++;
                pattern[slot] = -1;
                if (stop) return true;
            }

            const before = skipped[slot];
            skipped[slot] |= sides;
            const stop = search();
            skipped[slot] = before;
            return stop;
        }

        const startAdded = spread(nodes.filter(x => x.type === 'Start').map(x => x.index));
        if (!(noPenalty && penaltyHit)) {
            rootCap = cap();
            search();
        }
        unspread(startAdded);

        return result();

        function result() {
            return {
                placements: best ? best.placements : [],
                score: best ? best.total : 0,
                penalty: best ? best.penalty : 0,
                foundMs: best ? best.foundMs : 0,
                feasible: !!best,
                complete,
                explored,
            };
        }
    }

    return { optimize, STATS };
})();

if (typeof module !== 'undefined') module.exports = Auto9Optimize;
