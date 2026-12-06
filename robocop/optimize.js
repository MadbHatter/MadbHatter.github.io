// Auto-9 optimizer: an integer linear program solved with HiGHS (vendor/highs.js + highs.wasm).
// Needs sim.js. No DOM here, so the same file runs in the page's worker and under `node --test`.
//
// Variables
//   x[s,g]  chip group g (same connectors and boost) placed in stat slot s      binary
//   p[v]    node v has power                                                     binary
//   f[u,v]  power flow from node u to its neighbor v                             >= 0
// Power is not optional in the game: whatever a powered node passes power to gets it.
//   forced:     p[v] >= p[u] + out(u→v) + in(u→v) - 2      for every connection u→v
//   supported:  flow from the power supply reaches every powered node (each uses 1 unit),
//               and flow only runs along connections that conduct:
//               f[u,v] <= N·p[u], f[u,v] <= N·out(u→v), f[u,v] <= N·in(u→v)
// out(u→v) is 1 for traces, perks and power, Σ x over the chips in u facing v for slots, 0
// for penalties; in(u→v) likewise for the side of v facing u.
// Chips: at most one per slot and only in a powered slot; each group at most its count.
// Score: Σ over stats of weight × stat %, where stat % = Σ boost·(1 + tech/20) − Σ penalty %
// (see sim.js). Tie-breaks, each below one point of the one before: the highest total over all
// stats, so a chip that costs nothing is placed even when its stat's weight is 0; then the
// most slots keeping the chip they already hold (options.current), so an equally good chip of
// another shape doesn't replace one for nothing. Kept in whole numbers: ×20 for the tech
// factor, the keeps (at most one per current chip) count 1 each, the total ×KEEP above them,
// and the score ×TIE above the total (always under 5000 in size).

const Auto9Optimize = (() => {
    const { DIRS, STATS } = Auto9Sim;
    const OPP = { Top: 'Down', Down: 'Top', Left: 'Right', Right: 'Left' };
    const TIE_TOTAL = 10000;

    function model(board, chips, options) {
        const current = options.current || [];
        const KEEP = current.length + 1;
        const TIE = TIE_TOTAL * KEEP;
        const weights = Object.fromEntries(STATS.map(s => [s, Math.max(0, Math.round((options.weights || {})[s] || 0))]));
        const totalWeight = STATS.reduce((a, s) => a + weights[s], 0);
        const factor = 20 + Math.max(0, Math.min(10, Math.round(options.technology ?? 0))); // 20 × (1 + tech/20)

        const nodes = board.nodes;
        const N = nodes.length;
        const has = (node, dir) => node.routes.includes(dir);

        // Chips with the same connectors and boost are interchangeable.
        const groups = new Map();
        for (const c of chips) {
            const sides = Auto9Sim.connectors(c.shape, c.rotation);
            const key = `${DIRS.filter(d => sides.includes(d)).join('')}|${c.boost}`;
            if (!groups.has(key)) groups.set(key, { sides, boost: c.boost, ids: [] });
            groups.get(key).ids.push(c.id);
        }
        const G = [...groups.values()];
        // slot -> the group of the chip it holds now
        const held = new Map(current.map(p => [p.slot, G.findIndex(g => g.ids.includes(p.chipId))]));

        const objective = [];
        const rows = [];
        const binaries = [];
        const bounds = [];
        const row = (terms, op, rhs) => { if (terms.length) rows.push({ terms, op, rhs }); };
        const x = (s, g) => `x_${s}_${g}`;
        const p = (v) => `p_${v}`;
        const f = (u, v) => `f_${u}_${v}`;

        // Which groups each slot can hold: the chip must be able to take power through a route.
        const fits = new Map();
        for (const n of nodes) {
            if (n.type !== 'Stat') continue;
            const list = [];
            G.forEach((g, k) => { if (g.sides.some(d => has(n, d))) list.push(k); });
            fits.set(n.index, list);
            const w = weights[n.stat] || 0;
            for (const k of list) {
                binaries.push(x(n.index, k));
                objective.push([TIE * G[k].boost * w * factor + KEEP * G[k].boost + (held.get(n.index) === k ? 1 : 0), x(n.index, k)]);
            }
            // one chip per slot, and only in a powered slot
            row([...list.map(k => [1, x(n.index, k)]), [-1, p(n.index)]], '<=', 0);
        }
        G.forEach((g, k) => {
            const terms = [];
            for (const [s, list] of fits) if (list.includes(k)) terms.push([1, x(s, k)]);
            row(terms, '<=', g.ids.length);
        });

        for (const n of nodes) {
            binaries.push(p(n.index));
            if (n.type === 'Start') bounds.push(`${p(n.index)} = 1`);
            if (n.type === 'Penalty') {
                if (options.noPenalty) bounds.push(`${p(n.index)} = 0`);
                else {
                    const points = Math.round(n.penalty * 100);
                    objective.push([-(TIE * 20 * points * totalWeight + KEEP * STATS.length * points), p(n.index)]);
                }
            }
        }

        // Connection u→v as constant part plus chip terms, for "u passes power toward v" (out)
        // and "v takes power from u" (in). null when it can never conduct.
        function side(node, dir, passing) {
            if (!has(node, dir)) return null;
            if (node.type === 'Stat') {
                const terms = fits.get(node.index).filter(k => G[k].sides.includes(dir)).map(k => [1, x(node.index, k)]);
                return terms.length ? { c: 0, terms } : null;
            }
            if (passing && node.type === 'Penalty') return null;
            return { c: 1, terms: [] };
        }

        const inflow = new Map(nodes.map(n => [n.index, []]));
        const outflow = new Map(nodes.map(n => [n.index, []]));
        for (const u of nodes) {
            for (const dir of DIRS) {
                const v = Auto9Sim.neighbor(board, u, dir);
                if (!v || v.type === 'Start') continue;
                const out = side(u, dir, true);
                const inn = out && side(v, OPP[dir], false);
                if (!inn) continue;
                const neg = (t) => t.map(([c, name]) => [-c, name]);
                // forced
                row([[1, p(v.index)], [-1, p(u.index)], ...neg(out.terms), ...neg(inn.terms)], '>=', -2 + out.c + inn.c);
                // flow only along conducting connections
                const fl = f(u.index, v.index);
                bounds.push(`${fl} >= 0`);
                row([[1, fl], [-N, p(u.index)]], '<=', 0);
                if (!out.c) row([[1, fl], ...out.terms.map(([, name]) => [-N, name])], '<=', 0);
                if (!inn.c) row([[1, fl], ...inn.terms.map(([, name]) => [-N, name])], '<=', 0);
                outflow.get(u.index).push(fl);
                inflow.get(v.index).push(fl);
            }
        }
        for (const v of nodes) {
            if (v.type === 'Start') continue;
            // supported: inflow − outflow = p[v]
            row([...inflow.get(v.index).map(n => [1, n]), ...outflow.get(v.index).map(n => [-1, n]), [-1, p(v.index)]], '=', 0);
        }

        const required = options.requiredPerks || [];
        for (const id of required) {
            const at = nodes.filter(n => n.type === 'Perk' && n.perk === id);
            if (!at.length) return null; // perk not on this board
            row(at.map(n => [1, p(n.index)]), '>=', 1);
        }

        const fmt = (terms) => {
            const parts = terms.map(([c, name]) => `${c < 0 ? '-' : '+'} ${Math.abs(c)} ${name}`);
            const lines = [];
            for (let i = 0; i < parts.length; i += 8) lines.push(' ' + parts.slice(i, i + 8).join(' '));
            return lines.join('\n') || ' 0 p_0';
        };
        const lp = [
            'Maximize',
            ' obj:',
            fmt(objective),
            'Subject To',
            ...rows.map((r, i) => ` r${i}:\n${fmt(r.terms)}\n ${r.op} ${r.rhs}`),
            'Bounds',
            ...bounds.map(b => ` ${b}`),
            'Binary',
            ...binaries.map(b => ` ${b}`),
            'End',
        ].join('\n');

        return { lp, groups: G, fits, weights, factor };
    }

    // highs: a loaded HiGHS instance (see optimize-worker.js).
    // options: { weights: { stat: whole number }, technology, noPenalty, requiredPerks: [perkId],
    //   current: [{ slot, chipId }] (the board's layout now, kept where nothing beats it), timeLimitMs }
    // Returns { placements: [{ slot, chipId }], score, penalty, feasible, complete }; score is
    // Σ weight × stat %. complete = HiGHS proved it, so no layout scores higher (or, if not
    // feasible, that none exists).
    function optimize(highs, board, chips, options = {}) {
        const none = { placements: [], score: 0, penalty: 0, feasible: false, complete: true };
        const m = model(board, chips, options);
        if (!m) return none;
        const sol = highs.solve(m.lp, {
            time_limit: (options.timeLimitMs ?? 5000) / 1000,
            mip_rel_gap: 0,
            output_flag: false,
        });
        const complete = sol.Status === 'Optimal' || sol.Status === 'Infeasible';
        if (sol.Status === 'Infeasible' || !sol.Columns) return { ...none, complete };
        const value = (name) => (sol.Columns[name] ? sol.Columns[name].Primal : 0);

        // Which chip of a group goes where: a slot keeps its own chip when it's of the group
        // placed there, the others get the group's first unused chips.
        const chosen = [];
        for (const [s, list] of m.fits) for (const k of list) if (value(`x_${s}_${k}`) >= 0.5) chosen.push([s, k]);
        const now = new Map((options.current || []).map(p => [p.slot, p.chipId]));
        const used = new Set();
        const pick = new Map();
        for (const [s, k] of chosen) {
            const id = now.get(s);
            if (id && m.groups[k].ids.includes(id) && !used.has(id)) { pick.set(s, id); used.add(id); }
        }
        const placements = [];
        const placed = new Map();
        for (const [s, k] of chosen) {
            if (!pick.has(s)) {
                const id = m.groups[k].ids.find(i => !used.has(i));
                pick.set(s, id);
                used.add(id);
            }
            placements.push({ slot: s, chipId: pick.get(s) });
            placed.set(s, chips.find(c => c.id === pick.get(s)));
        }

        // Check the answer with the game rules: on a time-out without a layout HiGHS returns
        // all zeros, and this also catches any gap between the model and the simulator.
        const r = Auto9Sim.simulate(board, placed);
        const valid = [...placed.keys()].every(s => r.powered.has(s))
            && !(options.noPenalty && r.penalties.length)
            && (options.requiredPerks || []).every(id => r.perks.includes(id));
        if (!valid) return { ...none, complete: false };
        const points = Auto9Sim.penaltyPoints(r);
        const score = STATS.reduce((a, s) => a + m.weights[s] * (r.boosts[s] * m.factor / 20 - points), 0);
        return { placements, score, penalty: points / 100, feasible: true, complete };
    }

    return { model, optimize };
})();

if (typeof module !== 'undefined') module.exports = Auto9Optimize;
