// Reads the report notebook: one fact per line, written the way the teleprinter prints them.
// Needs geo.js. Returns { facts, names, errors }; see the reference tab for the accepted lines.
const IronNotes = (() => {
    const G = IronGeo;
    const TURRET = 'turret';
    const TURRET_NAMES = new Set(['turret', 'ironnest', 'nest']);

    // Names match without case and spaces: "Spotter #1" is "spotter#1".
    function keyOf(name) {
        const k = name.toLowerCase().replace(/\s+/g, '');
        return TURRET_NAMES.has(k) ? TURRET : k;
    }

    const NAME_RE = /^[a-z][\w#'.\- ]*$/i;
    const NUM = '(\\d+(?:\\.\\d+)?)';
    const PM = '\\s*(?:±|\\+-|\\+/-)\\s*';
    const GRID_TAIL = new RegExp(`^(.+?)\\s*(?:@|=|:|\\s-|\\bis at\\b-?|\\bat\\b-?|\\bin\\b|\\s)\\s*(?:grid\\s*)?(${G.GRID_BODY})\\s*$`, 'i');
    const EXACT_TAIL = new RegExp(`^(.+?)\\s*(?:@|=|:)\\s*(-?${NUM.slice(1, -1)})\\s*(?:km)?\\s*[,;]\\s*(-?${NUM.slice(1, -1)})\\s*(?:km)?$`, 'i');
    const BEARING_RE = new RegExp(`^(bearing|brg)?\\s*${NUM}\\s*(°|deg)?(?:${PM}${NUM}\\s*°?)?$`, 'i');
    const DIST_RE = new RegExp(`^(distance|dist)?\\s*([<>])?\\s*${NUM}\\s*(?:(?:-|–|to)\\s*${NUM})?\\s*(km)?(?:${PM}${NUM}\\s*(?:km)?)?$`, 'i');
    const DIR_RE = new RegExp(`^(?:dir|direction|to the|towards?)?\\s*([a-z][a-z\\s-]*?)(?:${PM}${NUM}\\s*°?)?$`, 'i');

    const decimals = (s) => (s.split('.')[1] || '').length;
    // A rounded number is off by up to half its last digit: "179" means 178.5-179.5.
    const halfStep = (s) => 0.5 * 10 ** -decimals(s);

    function clean(line) {
        return line.replace(/<[^>]*>/g, '').replace(/[º˚]/g, '°').replace(/\s+/g, ' ')
            .replace(/(?:\s*(?:\.\s*){2,}|\s+-(?:\s*-)+)\s*$/, '').trim();
    }

    // One measurement ("Bearing 179°", "dist 8.14", "NE", "brg 230±20", "dist 1-2", "dist >0.25").
    function measurement(text) {
        const t = text.trim().replace(/^(?:at|spotted\.?)\s+/i, '');
        let m = BEARING_RE.exec(t);
        if (m && (m[1] || m[3] || m[4])) {
            return { kind: 'bearing', value: Number(m[2]) % 360, tol: m[4] ? Number(m[4]) : halfStep(m[2]) };
        }
        m = DIST_RE.exec(t);
        if (m && (m[1] || m[5])) {
            const v = Number(m[3]);
            if (m[2] === '>') return { kind: 'dist', lo: v, hi: Infinity };
            if (m[2] === '<') return { kind: 'dist', lo: 0, hi: v };
            if (m[4]) return { kind: 'dist', lo: Math.min(v, Number(m[4])), hi: Math.max(v, Number(m[4])) };
            const tol = m[6] ? Number(m[6]) : halfStep(m[3]);
            return { kind: 'dist', lo: Math.max(0, v - tol), hi: v + tol };
        }
        m = DIR_RE.exec(t);
        const c = m && G.compass(m[1]);
        if (c) return { kind: 'bearing', value: c.bearing, tol: m[2] ? Number(m[2]) : c.tol, dir: true };
        if (/^\d/.test(t)) return { error: `"${t}": add ° or "bearing" for a bearing, km or "dist" for a distance` };
        return { error: `can't read "${t}"` };
    }

    function parse(text) {
        const facts = [];
        const names = new Map();
        const errors = [];
        let subject = null;

        const name = (raw, line) => {
            const n = raw.trim().replace(/^(?:reference point|report:?)\s+/i, '').replace(/[.:]+$/, '');
            if (!NAME_RE.test(n)) { errors.push({ line, msg: `"${n}" is not a name (start with a letter)` }); return null; }
            const key = keyOf(n);
            if (!names.has(key)) names.set(key, key === TURRET ? 'Turret' : n);
            return key;
        };
        const gridFact = (who, gridText, line) => {
            const g = G.parseGrid(gridText);
            facts.push({ kind: 'grid', who, ...g, line });
        };

        text.split(/\r?\n/).forEach((rawLine, i) => {
            const line = i + 1;
            const s = clean(rawLine);
            if (!s || /^(#|\/\/|\.+$)/.test(s)) return;

            // "Spotter1: G6 9:1", "IRON NEST - G6 4:2", "Relay in grid F4"
            let m = GRID_TAIL.exec(s);
            if (m && !/\bfrom\b/i.test(m[1])) {
                const who = name(m[1], line);
                if (who) { gridFact(who, m[2], line); subject = who; }
                return;
            }
            // "Shot1 @ 12.34, 5.67" (km from the bottom left of A1)
            m = EXACT_TAIL.exec(s);
            if (m) {
                const who = name(m[1], line);
                if (who) { facts.push({ kind: 'exact', who, x: Number(m[2]), y: Number(m[3]), line }); subject = who; }
                return;
            }

            let who = subject;
            let body = s;
            if ((m = /^(.+?)\s+is\s+(.*)$/i.exec(s)) && !/\bfrom\b/i.test(m[1])) {
                who = name(m[1], line); body = m[2];
            } else if ((m = /^([^:@=]+?)\s*[:@=]\s*(.*)$/.exec(s)) && !/\bfrom\b/i.test(m[1])) {
                who = name(m[1], line); body = m[2];
            }
            if (who === null && body !== s) return;
            if (!body) { subject = who; return; }
            subject = who;

            body = body.replace(/^(?:at-?|located at|reported active in grid|in grid|grid)\s*/i, '');
            if (G.parseGrid(body)) {
                if (!who) { errors.push({ line, msg: 'whose position is this? Start the line with a name' }); return; }
                gridFact(who, body, line);
                return;
            }

            m = /^(.*?)\b(?:from|of)\s+(.+)$/i.exec(body);
            if (!m) { errors.push({ line, msg: `can't read "${s}"` }); return; }
            if (!who) { errors.push({ line, msg: 'whose report is this? Start the line with a name, or put "Name:" on the line above' }); return; }

            // The anchor may carry its own position: "from Spotter#1 = G6 9:1".
            let anchorText = m[2].replace(/\s*(?:our position|position)\s*$/i, '');
            const anchorGrid = new RegExp(`^(.+?)\\s*(?:=|\\s-|,|\\bat\\b)\\s*(${G.GRID_BODY})$`, 'i').exec(anchorText);
            if (anchorGrid) anchorText = anchorGrid[1];
            const from = name(anchorText, line);
            if (!from) return;
            if (from === who) { errors.push({ line, msg: 'a report needs two different points' }); return; }
            if (anchorGrid) gridFact(from, anchorGrid[2], line);

            const parts = m[1].split(/\s*(?:&|,|;|\band\b)\s*/i).filter(Boolean);
            if (!parts.length) { errors.push({ line, msg: 'missing bearing, distance or direction before "from"' }); return; }
            for (const part of parts) {
                const r = measurement(part);
                if (r.error) errors.push({ line, msg: r.error });
                else facts.push({ ...r, who, from, line });
            }
        });

        return { facts, names, errors };
    }

    return { parse, keyOf, TURRET };
})();
