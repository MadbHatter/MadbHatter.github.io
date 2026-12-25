// Map geometry and gun math for IRON NEST: Heavy Turret Simulator.
// Everything here was read out of the game (version 1.0, GameAssembly.dll and its data files);
// the reference tab on the page lists what comes from where.
const IronGeo = (() => {
    // The map: columns A-T left to right, rows 1-10 bottom to top, 1 km squares, each split into
    // 10 x 10 sub-squares of 100 m numbered 0-9 from the bottom left ("G6 9:1" = column G, row 6,
    // 9th sub-column, 1st sub-row). Positions here are km from the bottom left corner of A1.
    const COLS = 'ABCDEFGHIJKLMNOPQRST';
    const ROWS = 10;
    const WIDTH = COLS.length;
    const HEIGHT = ROWS;

    // Gun: range grows linearly with elevation, 0-60 degrees, up to 5 km per powder charge, 6 charges.
    const KM_PER_CHARGE = 5;
    const MAX_CHARGES = 6;
    const MAX_ELEVATION = 60;

    // Per shell: blast radius in km (ShellDefinition.ImpactRadius) and the damage its impact does
    // (the DamageEntity step of the shell's impact graph; SMK, STAR and TEAR have none). No shell or
    // gun has any dispersion: a shell lands exactly where bearing and elevation put it.
    const SHELLS = [
        ['HE', 0.25, 1], ['AP', 0.15, 2], ['APHE', 0.25, 2], ['LE', 0.15, 1], ['HCHE', 0.55, 1],
        ['INCN', 0.25, 1], ['THRM', 0.35, 1], ['FLCH', 0.62, 1], ['PHGN', 0.62, 2], ['CYAN', 0.75, 1],
        ['WP', 0.75, 2], ['SMK', 1.0, 0], ['STAR', 0.5, 0], ['TEAR', 0.75, 0], ['CLMN', 0.5, 1],
        ['PRPG', 0.5, 1], ['PLCM', 0.15, 1], ['DRIL', 0.07, 1], ['EQKE', 0.55, 2], ['ATMC', 3.0, 2],
    ].map(([id, radius, damage]) => ({ id, radius, damage }));

    // Damage a hit gets through to a target (EntityLocation.ApplyDamage): the shell's damage minus
    // the target's armour comes off its health; at 0 the game counts the hit as blocked by armour.
    // Most targets have 1 health, so anything that gets through destroys them.
    const damageTo = (shell, armour) => Math.max(0, shell.damage - armour);

    const DEG = Math.PI / 180;
    const GRID_BODY = '([a-t])\\s*(10|[1-9])(?:(?:\\s+|\\s*[:,.\\-/]\\s*)([0-9])\\s*[:,.\\-/\\s]?\\s*([0-9]))?';
    const GRID_RE = new RegExp(`^${GRID_BODY}$`, 'i');

    // "G6", "G6 9:1", "H1 8,8", "G6-91" -> the square or sub-square, or null.
    function parseGrid(text) {
        const m = GRID_RE.exec(String(text).trim());
        if (!m) return null;
        const col = COLS.indexOf(m[1].toUpperCase());
        const row = Number(m[2]) - 1;
        if (m[3] === undefined) return { x0: col, y0: row, size: 1 };
        return { x0: col + Number(m[3]) / 10, y0: row + Number(m[4]) / 10, size: 0.1 };
    }

    const clampIndex = (v, n) => Math.min(n - 1, Math.max(0, Math.floor(v)));

    function formatGrid(x, y) {
        const col = clampIndex(x, WIDTH);
        const row = clampIndex(y, HEIGHT);
        const sx = clampIndex((x - col) * 10, 10);
        const sy = clampIndex((y - row) * 10, 10);
        return `${COLS[col]}${row + 1} ${sx}:${sy}`;
    }

    // Compass bearing from a to b: 0 = up the map (north), 90 = right, like the game's atan2(dx, dy).
    function bearing(ax, ay, bx, by) {
        const b = Math.atan2(bx - ax, by - ay) / DEG;
        return b < 0 ? b + 360 : b;
    }

    const distance = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);

    // Smallest angle between two bearings, 0-180.
    function angleDiff(a, b) {
        const d = Math.abs(a - b) % 360;
        return d > 180 ? 360 - d : d;
    }

    // Compass words. The game names directions with 4, 8 or 16 points ([DIR 1|2|3 ...]); a word
    // only tells how fine it is when it can't come from a coarser compass, so "N" covers +-45 degrees,
    // "NE" +-22.5 and "NNE" +-11.25.
    const POINTS16 = ['n', 'nne', 'ne', 'ene', 'e', 'ese', 'se', 'sse', 's', 'ssw', 'sw', 'wsw', 'w', 'wnw', 'nw', 'nnw'];
    const WORDS = { north: 'n', east: 'e', south: 's', west: 'w' };

    function compass(word) {
        let w = String(word).toLowerCase().replace(/[\s_-]+/g, '');
        for (const [long, short] of Object.entries(WORDS)) w = w.split(long).join(short);
        const i = POINTS16.indexOf(w);
        if (i < 0) return null;
        return { bearing: i * 22.5, tol: i % 4 === 0 ? 45 : i % 2 === 0 ? 22.5 : 11.25 };
    }

    // Fewest charges that reach a range (fewest = finest elevation steps), or null past 30 km.
    function minCharges(rangeKm) {
        const n = Math.max(1, Math.ceil(rangeKm / KM_PER_CHARGE - 1e-9));
        return n <= MAX_CHARGES ? n : null;
    }

    // Gun elevation in degrees for a range and charge count, or null if the charges can't reach it.
    // The game: range = maxRange(charges) * elevation / 60, so 8.2 km on 2 charges is 49.2 degrees.
    function elevation(rangeKm, charges) {
        const e = MAX_ELEVATION * rangeKm / (KM_PER_CHARGE * charges);
        return e <= MAX_ELEVATION + 1e-9 ? e : null;
    }

    return {
        COLS, ROWS, WIDTH, HEIGHT, KM_PER_CHARGE, MAX_CHARGES, MAX_ELEVATION, SHELLS, DEG, GRID_BODY,
        parseGrid, formatGrid, bearing, distance, angleDiff, compass, minCharges, elevation, damageTo,
    };
})();
