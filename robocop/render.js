// Draws an Auto-9 board on a canvas the way the game does: white game textures
// tinted with the colors from the game's widget files.

const Auto9Render = (() => {
    const { DIRS, connectors } = Auto9Sim;

    // Colors from the game's widget files (WB_PCBBoardSlot, WB_PCBChip, node widgets).
    // Perk and penalty fills are set by game script; those come from screenshots.
    const C = {
        line: '#81FF9B',
        lineOff: 'rgba(129,255,155,0.3)',
        chip: '#81FF9B',
        chipOff: '#265131',
        slotBg: '#060806',
        slotBorder: 'rgba(129,255,155,0.6)',
        penalty: '#C82626',
        penaltyOff: '#782A2A',
        penaltyBg: '#1C0808',
        perk: '#ECCD2A',
        perkOff: '#6B5E1A',
        perkBg: '#141208',
        ink: '#000000',
        select: '#FFFFFF',
        grid: 'rgba(129,255,155,0.05)',
        bg: '#08120D',
    };

    // Texture names; tools/publish_site.py exports exactly these into img/.
    const TEXTURES = [
        ...['LongShape', 'LShape', 'TShape', 'OmniShape'].flatMap(s => [`line_${s}`, `line_${s}Inactive`]),
        'pin', 'power_bg', 'power_border', 'power_icon', 'penalty_bg', 'penalty_border', 'perk_bg', 'perk_border',
        ...[1, 2, 3, 4].flatMap(t => [`chip${t}_bg`, `chip${t}_border`]),
        ...Auto9Sim.STATS.map(s => `stat_${s}`),
    ];

    // Sides each trace texture connects at rotation 0.
    const LINE_SHAPES = {
        LongShape: ['Left', 'Right'],
        LShape: ['Top', 'Left'],
        TShape: ['Top', 'Left', 'Down'],
        OmniShape: ['Top', 'Right', 'Down', 'Left'],
    };

    const images = new Map();

    function load(perkIds) {
        const names = [...TEXTURES, ...perkIds.map(id => `perk_${id}`)];
        return Promise.all(names.map(name => new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => { images.set(name, img); resolve(); };
            img.onerror = () => reject(new Error(`missing texture img/${name}.png`));
            img.src = `img/${name}.png`;
        })));
    }

    // White texture -> colored copy, cached per name, color and pixel size.
    const tinted = new Map();
    function tint(name, color, size) {
        const px = Math.max(1, Math.round(size));
        const key = `${name}|${color}|${px}`;
        let c = tinted.get(key);
        if (!c) {
            c = document.createElement('canvas');
            c.width = c.height = px;
            const g = c.getContext('2d');
            g.drawImage(images.get(name), 0, 0, px, px);
            g.globalCompositeOperation = 'source-in';
            g.fillStyle = color;
            g.fillRect(0, 0, px, px);
            tinted.set(key, c);
        }
        return c;
    }

    // Draws a texture centered on (cx, cy), turned `quarter` × 90° clockwise.
    function draw(ctx, name, color, cx, cy, size, quarter = 0) {
        const m = ctx.getTransform();
        const img = tint(name, color, size * Math.hypot(m.a, m.b)); // device px, also when already rotated
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(quarter * Math.PI / 2);
        ctx.drawImage(img, -size / 2, -size / 2, size, size);
        ctx.restore();
    }

    function lineShape(routes) {
        for (const [shape, base] of Object.entries(LINE_SHAPES)) {
            if (base.length !== routes.length) continue;
            for (let q = 0; q < 4; q++) {
                const turned = base.map(d => DIRS[(DIRS.indexOf(d) + q) % 4]);
                if (routes.every(d => turned.includes(d))) return { shape, quarter: q };
            }
        }
        return null;
    }

    // Trace from the cell edge on side `dir` to the cell center.
    function stub(ctx, cx, cy, cell, dir, on) {
        const quarter = (DIRS.indexOf(dir) + 1) % 4; // texture half used points Left
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(quarter * Math.PI / 2);
        ctx.beginPath();
        ctx.rect(-cell / 2, -cell / 2, cell / 2, cell);
        ctx.clip();
        draw(ctx, on ? 'line_LongShape' : 'line_LongShapeInactive', on ? C.line : C.lineOff, 0, 0, cell);
        ctx.restore();
    }

    function label(ctx, text, x, y, px, color) {
        ctx.fillStyle = color;
        ctx.font = `700 ${px}px Bahnschrift, "DIN Alternate", "Segoe UI", system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, x, y);
    }

    // A chip: tier frame, its connectors, percent on top and (in a slot) the stat icon.
    function drawChip(ctx, cx, cy, size, chip, { stat, on = true, technology = 10 } = {}) {
        const tier = Math.min(Math.max(chip.tier || 0, 0), 3) + 1;
        const color = on ? C.chip : C.chipOff;
        for (const dir of connectors(chip.shape, chip.rotation || 0)) {
            draw(ctx, 'pin', color, cx, cy, size * 1.18, (DIRS.indexOf(dir) + 1) % 4); // pin texture sits on the Left
        }
        draw(ctx, `chip${tier}_bg`, color, cx, cy, size);
        draw(ctx, `chip${tier}_border`, color, cx, cy, size);
        const ink = on ? C.ink : C.line;
        label(ctx, `${Auto9Sim.percent(chip.boost, technology)}%`, cx, cy - size * (stat ? 0.17 : 0), size * (stat ? 0.22 : 0.3), ink);
        if (stat) draw(ctx, `stat_${stat}`, ink, cx, cy + size * 0.17, size * 0.36);
    }

    // Grid geometry for a board drawn `cell` css px per node.
    function layout(board, cell) {
        const rows = Math.max(...board.nodes.map(n => n.row)) + 1;
        const cols = Math.max(...board.nodes.map(n => n.col)) + 1;
        const pad = cell * 0.4;
        return { rows, cols, cell, pad, width: cols * cell + 2 * pad, height: rows * cell + 2 * pad };
    }

    function nodeAt(board, geo, x, y) {
        const col = Math.floor((x - geo.pad) / geo.cell);
        const row = Math.floor((y - geo.pad) / geo.cell);
        return board.nodes.find(n => n.row === row && n.col === col) || null;
    }

    // chips: slot -> { shape, rotation, boost, tier }; result: Auto9Sim.simulate output.
    // target: { node, ok } = where a dragged chip would land; outlined green if it can go there, else red.
    // changed: slot nodes whose chip differs from the game's layout; outlined dashed in the perk yellow.
    function drawBoard(ctx, board, geo, chips, result, { technology = 10, selected = null, hover = null, target = null, changed = [] } = {}) {
        const { cell, pad, width, height } = geo;
        ctx.fillStyle = C.bg;
        ctx.fillRect(0, 0, width, height);
        ctx.strokeStyle = C.grid;
        ctx.lineWidth = 1;
        for (let x = pad % (cell / 4); x < width; x += cell / 4) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, height); ctx.stroke(); }
        for (let y = pad % (cell / 4); y < height; y += cell / 4) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(width, y); ctx.stroke(); }

        const node = cell * 0.72;
        const center = (n) => [pad + (n.col + 0.5) * cell, pad + (n.row + 0.5) * cell];

        for (const n of board.nodes) {
            const [cx, cy] = center(n);
            const on = result.powered.has(n.index);
            if (n.type === 'Base') {
                const s = lineShape(n.routes);
                if (s) draw(ctx, on ? `line_${s.shape}` : `line_${s.shape}Inactive`, on ? C.line : C.lineOff, cx, cy, cell, s.quarter);
            } else {
                for (const dir of n.routes) stub(ctx, cx, cy, cell, dir, result.lit.has(`${n.index}:${dir}`));
            }
        }

        for (const n of board.nodes) {
            const [cx, cy] = center(n);
            const on = result.powered.has(n.index);
            switch (n.type) {
                case 'Start':
                    draw(ctx, 'power_bg', C.chip, cx, cy, node);
                    draw(ctx, 'power_border', C.chip, cx, cy, node);
                    draw(ctx, 'power_icon', C.ink, cx, cy, node * 0.5);
                    break;
                case 'Penalty': {
                    const color = on ? C.penalty : C.penaltyOff;
                    draw(ctx, 'penalty_bg', C.penaltyBg, cx, cy, node * 0.8);
                    draw(ctx, 'penalty_border', color, cx, cy, node * 0.8);
                    label(ctx, `${Math.round(n.penalty * 100)}%`, cx, cy, node * 0.17, color);
                    break;
                }
                case 'Perk':
                    draw(ctx, 'perk_bg', on ? C.perk : C.perkBg, cx, cy, node);
                    draw(ctx, 'perk_border', on ? C.perk : C.perkOff, cx, cy, node);
                    draw(ctx, `perk_${n.perk}`, on ? C.ink : C.perkOff, cx, cy, node * 0.62);
                    break;
                case 'Stat': {
                    const chip = chips.get(n.index);
                    if (chip) drawChip(ctx, cx, cy, node, chip, { stat: n.stat, on, technology });
                    else {
                        draw(ctx, 'chip1_bg', C.slotBg, cx, cy, node);
                        draw(ctx, 'chip1_border', C.slotBorder, cx, cy, node);
                        draw(ctx, `stat_${n.stat}`, C.slotBorder, cx, cy, node * 0.42);
                    }
                    break;
                }
            }
        }

        ctx.strokeStyle = C.perk;
        ctx.lineWidth = 2;
        ctx.setLineDash([6, 4]);
        for (const n of changed) {
            const [cx, cy] = center(n);
            ctx.strokeRect(cx - cell / 2 + 5, cy - cell / 2 + 5, cell - 10, cell - 10);
        }
        ctx.setLineDash([]);

        for (const [n, alpha] of [[hover, 0.35], [selected, 1]]) {
            if (!n) continue;
            const [cx, cy] = center(n);
            ctx.strokeStyle = `rgba(255,255,255,${alpha})`;
            ctx.lineWidth = 2;
            ctx.strokeRect(cx - cell / 2 + 3, cy - cell / 2 + 3, cell - 6, cell - 6);
        }

        if (target && target.node) {
            const [cx, cy] = center(target.node);
            ctx.strokeStyle = target.ok ? C.line : C.penalty;
            ctx.lineWidth = 3;
            ctx.strokeRect(cx - cell / 2 + 2, cy - cell / 2 + 2, cell - 4, cell - 4);
        }
    }

    return { load, layout, nodeAt, drawBoard, drawChip, COLORS: C };
})();
