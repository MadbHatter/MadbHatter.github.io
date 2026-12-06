// OCP Tactical Intelligence System: Auto-9 board planner, mission maps and live game for
// RoboCop: Rogue City and Unfinished Business.
// Board data: data.js. Rules: sim.js. Save reading: save.js. Drawing: render.js. Maps: maps.js.
// Live game: live.js. Optimizer: optimize.js (integer program solved by HiGHS in vendor/), run in
// optimize-worker.js.

// Kept from when the app lived in robocop-auto9/, so saved boards, chips and marks carry over.
const STORAGE_KEY = 'robocop-auto9';
const STAT_NAMES = {
    MagazineCapacity: 'Magazine capacity',
    WeaponSpread: 'Weapons spread',
    ReloadSpeed: 'Reload speed',
    WeaponDamage: 'Weapon damage',
    ArmorPiercing: 'Armor piercing',
};
const SHAPE_NAMES = { Omni: 'Omni', TShape: 'T', LShape: 'L', PassThrough: 'straight', DeadEnd: 'dead-end' };

const $ = (id) => document.getElementById(id);
const canvas = $('canvas');
const perks = new Map(auto9Data.perks.map(p => [p.id, p]));
const GAMES = Object.keys(auto9Data.games);
const gameData = () => auto9Data.games[state.game];
const boardsOf = (game) => new Map(auto9Data.games[game].boards.map(b => [b.id, b]));
let boards = boardsOf(GAMES[0]); // the current game's boards; switchGame replaces it

function el(type, props = {}, ...children) {
    const node = Object.assign(document.createElement(type), props);
    node.append(...children);
    return node;
}

function toast(message, isError = false) {
    const t = $('toast');
    t.textContent = message;
    t.classList.toggle('error', isError);
    t.classList.add('show');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => t.classList.remove('show'), isError ? 6000 : 3000);
}

const boardLabel = (b) => b.name.replace(/^Omni Board - /, '');
// "?v=N" from index.html's script tag, passed on to the optimizer worker (see index.html).
const VERSION_QUERY = new URL(document.currentScript.src).search;

// ---- state (saved in this browser, best effort) ----

// chips: { id, shape, rotation, boost, tier, custom? }. A chip's rotation is fixed when it
//   drops; the game never turns it, so neither does this planner.
// placements: boardId -> [{ slot, chipId }]
// planned: boardId -> true for boards with your own layout (edited, optimized): live sync leaves
//   their placements alone until the game has the same layout or you go back to the game's.
// save: what the last loaded save (or the running game) said, for "back to save"
// required: boardId -> perks the optimizer must power
// These GAME_FIELDS belong to the game shown (state.game); the other game's wait in `stashed`.
// gameChosen: the game was picked by hand, so a save of the other game asks before switching.
// optimize: stat weights (0-5) and the no-penalty switch, shared by both games.
// mapKinds: marker kinds shown on mission maps, shared by both games.
// mapKindsSeen: every kind the legend offered, so kinds added later start at their default.
// collected: ids ("i") of map markers marked as collected, per game.
// quests: how far each started quest got, from the last save or the live game, per game (see
//   Auto9Save's questsOf); marks quest targets done or current.
// hideCollected: leave collected markers off the maps, shared by both games.
// liveFollow: with live game on, switch the map to where the player is and keep them in view.
// liveCenter: the map's "keep me centered" button, on.
// liveLoadout: with live game on, take the boards and chips from the running game.
// helpOpen: the help box at the top ("where is my save?", live game) is open.
const GAME_FIELDS = ['boardId', 'technology', 'chips', 'placements', 'planned', 'save', 'required', 'collected', 'quests'];
const freshGame = (game) => ({
    boardId: (auto9Data.games[game].boards.find(b => b.initial) || auto9Data.games[game].boards[0]).id,
    technology: 10,
    chips: [],
    placements: {},
    planned: {},
    save: null,
    required: {},
    collected: [],
    quests: {},
});
const state = {
    game: GAMES[0],
    gameChosen: false,
    ...freshGame(GAMES[0]),
    stashed: {},
    optimize: { weights: Object.fromEntries(Auto9Sim.STATS.map(s => [s, 1])), noPenalty: false },
    mapKinds: Auto9Map.KINDS.filter(([, , on]) => on).map(([id]) => id),
    mapKindsSeen: Auto9Map.KINDS.map(([id]) => id),
    hideCollected: false,
    liveFollow: true,
    liveCenter: false,
    liveLoadout: true,
    helpOpen: true,
};
// openMissions: missions expanded on the missions tab
// scrollToSave: the missions page still has to scroll to the save's mission
// map: the mission, area (level row) and floor index the missions page's map shows
// live: the last live.json from the Auto9Live mod (see live.js), or null
// command: the command sent to the mod that still waits for its answer ({ id, what }), or null
// screen: the game's screen in the last live.json ("auto9" or "world"), or null
const ui = { picked: null, selected: null, hover: null, openMissions: new Set(), scrollToSave: true, map: { mission: null, row: null, floor: 0 }, live: null, command: null, screen: null };

// One game's fields from storage, checked against that game's boards.
function readGame(saved, game) {
    const out = freshGame(game);
    const known = boardsOf(game);
    if (known.has(saved.boardId)) out.boardId = saved.boardId;
    if (Number.isInteger(saved.technology)) out.technology = saved.technology;
    if (Array.isArray(saved.chips)) out.chips = saved.chips.filter(c => c && typeof c.id === 'string' && Auto9Sim.SHAPES[c.shape] && Number.isInteger(c.rotation) && Number.isFinite(c.boost));
    if (saved.placements && typeof saved.placements === 'object') out.placements = saved.placements;
    if (saved.planned && typeof saved.planned === 'object') out.planned = saved.planned;
    if (saved.save && typeof saved.save === 'object') out.save = saved.save;
    if (saved.required && typeof saved.required === 'object') out.required = saved.required;
    if (Array.isArray(saved.collected)) out.collected = saved.collected.filter(id => typeof id === 'string');
    if (saved.quests && typeof saved.quests === 'object') out.quests = saved.quests;
    return out;
}

function load() {
    try {
        const saved = JSON.parse(localStorage.getItem(STORAGE_KEY)) || {};
        // Storage from before game mode has no `game`: it all belonged to Rogue City, with the
        // required perks under optimize.
        if (GAMES.includes(saved.game)) state.game = saved.game;
        state.gameChosen = saved.gameChosen === true;
        boards = boardsOf(state.game);
        Object.assign(state, readGame({ required: saved.optimize?.required, ...saved }, state.game));
        for (const game of GAMES) {
            if (game !== state.game && saved.stashed?.[game]) state.stashed[game] = readGame(saved.stashed[game], game);
        }
        const o = saved.optimize;
        if (o && typeof o === 'object') {
            for (const s of Auto9Sim.STATS) if (Number.isInteger(o.weights?.[s]) && o.weights[s] >= 0 && o.weights[s] <= 5) state.optimize.weights[s] = o.weights[s];
            state.optimize.noPenalty = o.noPenalty === true;
        }
        if (Array.isArray(saved.mapKinds)) {
            // Kinds added since (notes came after the rest) start as they would by default.
            const seen = new Set(Array.isArray(saved.mapKindsSeen) ? saved.mapKindsSeen : Auto9Map.KINDS.map(([id]) => id).filter(id => id !== 'note'));
            state.mapKinds = Auto9Map.KINDS.filter(([id, , on]) => (seen.has(id) ? saved.mapKinds.includes(id) : on)).map(([id]) => id);
        }
        state.hideCollected = saved.hideCollected === true;
        state.liveFollow = saved.liveFollow !== false;
        state.liveCenter = saved.liveCenter === true;
        state.liveLoadout = saved.liveLoadout !== false;
        state.helpOpen = saved.helpOpen !== false;
    } catch { /* corrupt or blocked storage: start fresh */ }
}

function persist() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch { /* private mode */ }
}

const board = () => boards.get(state.boardId);
const chipById = (id) => state.chips.find(c => c.id === id);
const placements = () => state.placements[state.boardId] || [];

// slot -> chip, for chips you still own.
function placedChips() {
    const map = new Map();
    for (const p of placements()) {
        const chip = chipById(p.chipId);
        if (chip) map.set(p.slot, chip);
    }
    return map;
}

// Your edits make a board's layout your plan (see state.planned).
function setPlacements(list) {
    state.placements[state.boardId] = list;
    state.planned[state.boardId] = true;
    persist();
}

// Two layouts with the same chips in the same slots.
const layoutKey = (list) => (list || []).map(p => `${p.slot}:${p.chipId}`).sort().join(',');

// Slots where `a` and `b` hold different chips (or one of them none).
function changedSlots(a, b) {
    const chips = (list) => new Map((list || []).map(p => [p.slot, p.chipId]));
    const x = chips(a), y = chips(b);
    return new Set([...x.keys(), ...y.keys()].filter(slot => x.get(slot) !== y.get(slot)));
}

// The layout the game (or the last save) has on the board shown, or null.
const gameLayout = () => (state.save && state.save.boards[state.boardId]) || null;
const sourceName = () => (state.save && state.save.name === 'the running game' ? 'game' : 'save');

// Slots of a planned board to change in the game, outlined on the board.
const toChange = () => (state.planned[state.boardId] && gameLayout() ? changedSlots(placements(), gameLayout()) : new Set());

// ---- board drawing ----

let geo = null;
let result = null;

function drawBoard() {
    const b = board();
    const dragging = drag && drag.active;
    const chips = dragging ? dragPreview(placedChips()) : placedChips();
    result = Auto9Sim.simulate(b, chips);
    const cols = Math.max(...b.nodes.map(n => n.col)) + 1;
    const cell = Math.max(44, Math.min(104, Math.floor($('canvas-wrap').clientWidth / (cols + 0.8))));
    geo = Auto9Render.layout(b, cell);
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(geo.width * dpr);
    canvas.height = Math.round(geo.height * dpr);
    canvas.style.width = `${geo.width}px`;
    canvas.style.height = `${geo.height}px`;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const node = (i) => (i === null ? null : b.nodes[i]);
    const over = dragging && drag.over && drag.over.node;
    Auto9Render.drawBoard(ctx, b, geo, chips, result, {
        technology: state.technology,
        selected: dragging ? null : node(ui.selected),
        hover: dragging ? null : node(ui.hover),
        target: over ? { node: over, ok: over.type === 'Stat' } : null,
        changed: [...toChange()].map(node),
    });
}

// ---- panels ----

function renderStats() {
    const values = Auto9Sim.stats(result, state.technology);
    $('stats').replaceChildren(...Auto9Sim.STATS.map(stat => {
        const pct = values[stat];
        const bar = el('span');
        bar.style.width = `${Math.max(0, Math.min(100, pct / 1.5))}%`;
        const icon = el('span', { className: 'stat-icon' });
        icon.style.setProperty('--icon', `url(img/stat_${stat}.png)`);
        return el('li', {}, icon, el('span', { textContent: STAT_NAMES[stat] }), el('span', { className: 'stat-value', textContent: `${pct}.0%` }), el('span', { className: 'stat-bar' }, bar));
    }));

    const onBoard = [...new Set(board().nodes.filter(n => n.type === 'Perk').map(n => n.perk))];
    const powered = new Set(result.perks);
    onBoard.sort((a, b) => powered.has(b) - powered.has(a));
    $('perks').replaceChildren(...onBoard.map(id => {
        const p = perks.get(id);
        const icon = el('span', { className: 'perk-icon' });
        icon.style.setProperty('--icon', `url(img/perk_${id}.png)`);
        return el('li', { className: powered.has(id) ? '' : 'off' }, icon, el('span', { textContent: p.name + (powered.has(id) ? '' : ' (not powered)') }), el('span', { className: 'desc', textContent: p.description }));
    }));

    const pen = Auto9Sim.penaltyPoints(result);
    $('penalties').textContent = pen
        ? `Powered: ${result.penalties.map(x => `−${Math.round(x * 100)}%`).join(', ')}. That's −${pen}% on every stat (included above).`
        : 'None powered.';
}

function chipCanvas(chip, size = 60) {
    const c = el('canvas');
    const dpr = window.devicePixelRatio || 1;
    c.width = c.height = Math.round(size * dpr);
    const ctx = c.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    Auto9Render.drawChip(ctx, size / 2, size / 2, size * 0.62, chip, { technology: state.technology });
    return c;
}

function renderInventory() {
    const used = new Set(placements().map(p => p.chipId));
    const free = state.chips.filter(c => !used.has(c.id)).sort((a, b) => b.boost - a.boost);
    if (ui.picked && !free.some(c => c.id === ui.picked)) ui.picked = null;
    $('chips').replaceChildren(...free.map(chip => {
        const pct = Auto9Sim.percent(chip.boost, state.technology);
        const btn = el('button', {
            type: 'button',
            className: 'chip-btn',
            title: `${SHAPE_NAMES[chip.shape]} chip, ${pct}%${chip.custom ? ' (added by hand, right-click to delete)' : ''}`,
        }, chipCanvas(chip));
        btn.setAttribute('role', 'option');
        btn.setAttribute('aria-selected', String(ui.picked === chip.id));
        btn.addEventListener('pointerdown', (e) => startPress(e, chip.id, null, btn));
        btn.addEventListener('click', () => {
            if (suppressClick) return;
            ui.picked = ui.picked === chip.id ? null : chip.id;
            render();
        });
        btn.addEventListener('contextmenu', (e) => {
            if (!chip.custom) return;
            e.preventDefault();
            state.chips = state.chips.filter(c => c.id !== chip.id);
            persist();
            render();
        });
        return btn;
    }));

    const missing = placements().filter(p => !chipById(p.chipId)).length;
    $('inventory-hint').textContent = !state.chips.length
        ? 'Load your save, or add chips by hand below.'
        : !free.length
            ? 'Every chip is on this board.'
            : ui.picked ? 'Now click a slot on the board.' : 'Drag a chip onto a slot, or pick it and click a slot.';
    if (missing) $('inventory-hint').textContent += ` ${missing} chip${missing > 1 ? 's' : ''} saved on this board ${missing > 1 ? 'are' : 'is'} no longer in your inventory.`;
}

function describe(n) {
    if (!n) return '';
    const on = result.powered.has(n.index) ? 'powered' : 'not powered';
    switch (n.type) {
        case 'Stat': {
            const chip = placedChips().get(n.index);
            const here = chip ? `${STAT_NAMES[n.stat]}: ${SHAPE_NAMES[chip.shape]} chip, +${Auto9Sim.percent(chip.boost, state.technology)}%, ${on}.` : `Empty ${STAT_NAMES[n.stat].toLowerCase()} slot.`;
            if (!toChange().has(n.index)) return here;
            const id = (gameLayout().find(p => p.slot === n.index) || {}).chipId;
            const was = id && chipById(id);
            return `${here} In the ${sourceName()}: ${!id ? 'empty' : was ? `${SHAPE_NAMES[was.shape]} chip, +${Auto9Sim.percent(was.boost, state.technology)}%` : 'a chip you no longer have'}.`;
        }
        case 'Perk': return `${perks.get(n.perk).name} (${on}): ${perks.get(n.perk).description}`;
        case 'Penalty': return `Penalty −${Math.round(n.penalty * 100)}%, ${on}.`;
        case 'Start': return 'Power supply.';
        default: return '';
    }
}

function renderBoardSelect() {
    const owned = new Set(state.save ? state.save.owned : []);
    $('board').replaceChildren(...gameData().boards.map(b => el('option', { value: b.id, textContent: boardLabel(b) + (owned.has(b.id) ? '  ✓' : ''), selected: b.id === state.boardId })));
}

// Where the board comes from: owned from the start, or mission and area from the game files,
// plus a hint from guides.
function renderWhere() {
    const b = board();
    const places = (b.found || []).map(f => (f.place === f.mission.slice(5) ? `mission ${f.mission}` : `${f.place} (mission ${f.mission})`));
    const parts = [];
    if (b.initial) parts.push('You have this board from the start of the game.');
    if (places.length) parts.push(`Found in ${places.join(' or ')}.${b.hint ? ` ${b.hint}` : ''}`);
    if (!parts.length) parts.push('Not placed in any level of this game.');
    $('board-where').textContent = parts.join(' ');
}

// The mission a save resumes in, from the level it names (interiors included).
const saveMission = () => state.save && gameData().missions.find(m => m.levels.includes(state.save.level));

// Missions tab: boards, chip containers and quests per mission. Rebuilt on start, on a save
// import and on Technology changes; which missions are expanded lives in ui.openMissions.
function renderMissions() {
    const owned = new Set(state.save ? state.save.owned : []);
    const here = saveMission();
    const number = (m) => Number(m.mission.slice(0, 2));
    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
    $('mission-list').replaceChildren(...gameData().missions.map(m => {
        const found = gameData().boards.filter(b => b.found.some(f => f.mission === m.mission));
        const containers = Object.entries(m.containers);
        const count = containers.reduce((a, [, n]) => a + n, 0);
        const main = m.quests.filter(q => q.category === 'Primary');
        const side = m.quests.filter(q => q.category === 'Secondary');
        const other = m.quests.filter(q => q.category !== 'Primary' && q.category !== 'Secondary');
        const tags = [
            found.length && plural(found.length, 'board'),
            count && plural(count, 'chip container'),
            side.length && plural(side.length, 'side quest'),
        ].filter(Boolean);

        const body = el('div', { className: 'mission-body' });
        // ✓ completed, ✗ failed, from the last save or the live game.
        const questMark = (q) => ({ Completed: ' ✓', Failed: ' ✗' })[state.quests[q.id]?.state] || '';
        if (main.length) body.append(el('p', { className: 'muted', title: main.map(q => q.brief).join('\n\n'), textContent: `Story: ${main.map(q => q.name + questMark(q)).join(', ')}` }));
        if (found.length) {
            body.append(el('ul', { className: 'mission-items' }, ...found.map(b => el('li', {},
                el('button', { type: 'button', className: 'board-link', textContent: boardLabel(b) + (owned.has(b.id) ? ' ✓' : ''), onclick: () => openBoard(b.id) }),
                ` ${b.found.filter(f => f.mission === m.mission).map(f => f.place).join(', ')}.${b.hint ? ` ${b.hint}` : ''}`))));
        }
        if (count) {
            const [lo, hi] = Auto9Sim.chipBoostRange(gameData().chipSteps, number(m));
            const where = containers.map(([place, n]) => (n > 1 ? `${place} ×${n}` : place)).join(', ');
            body.append(el('p', { textContent: `${plural(count, 'OCP container')}: ${where}. Chips here: ${Auto9Sim.percent(lo, state.technology)}–${Auto9Sim.percent(hi, state.technology)}% at Technology ${state.technology}.` }));
        }
        if (side.length) body.append(el('ul', { className: 'mission-items' }, ...side.map(q => el('li', { title: q.brief || '', textContent: `Side quest: ${q.name}${questMark(q)}` }))));
        if (other.length) body.append(el('p', { className: 'muted', textContent: `Also: ${other.map(q => q.name).join(', ')}.` }));
        if (!found.length && !count && !side.length) body.append(el('p', { className: 'muted', textContent: 'No boards, chips or side quests.' }));

        const head = el('summary', { onclick: () => { if (!details.open) selectMapMission(m); } },
            el('span', { className: 'num', textContent: String(number(m)) }),
            el('span', { className: 'title', textContent: m.mission.slice(5) }),
            ...(m === here ? [el('span', { className: 'here', textContent: 'your save' })] : []),
            ...(tags.length ? [el('span', { className: 'tags', textContent: tags.join(' · ') })] : []));
        const past = here && number(m) < number(here);
        const details = el('details', { className: `mission fold${m === here ? ' current' : ''}${past ? ' past' : ''}`, open: ui.openMissions.has(m.mission) }, head, body);
        details.addEventListener('toggle', () => { if (details.open) ui.openMissions.add(m.mission); else ui.openMissions.delete(m.mission); });
        return el('li', {}, details);
    }));
}

// Scrolls the missions page to the save's mission, once per start or save import, the first
// time the page is shown (a hidden page has no layout to scroll to) and the list is built.
function scrollToSaveMission() {
    const current = $('mission-list').querySelector('.mission.current');
    if (!ui.scrollToSave || $('missions').hidden || !current) return;
    ui.scrollToSave = false;
    current.scrollIntoView({ block: 'center' });
}

// ---- mission maps ----

const KIND_NAMES = Object.fromEntries(Auto9Map.KINDS.map(([id, label]) => [id, label]));

// Tooltip of a map marker: what it is, the quest steps it marks, how high it is.
function describeMarker(m) {
    const lines = [];
    let title = m.t || KIND_NAMES[m.k];
    if (m.k === 'objective') {
        const quests = m.q.map(([id, stages]) => [gameData().quests[id], stages]).filter(([q]) => q);
        title = quests.map(([q]) => q.name).join(' / ') || 'Quest target';
        for (const [q, stages] of quests) {
            const steps = stages.map(s => q.steps[s]).filter(Boolean);
            const prefix = quests.length > 1 ? `${q.name}: ` : '';
            lines.push(`${prefix}${steps.length ? steps.join('; ') : 'a step the level script doesn\'t name'}`);
        }
    }
    if (m.h) lines.push('Appears later in the mission.');
    lines.push(`Height ${m.z} m`);
    return { title, lines };
}

// state.collected as a Set, rebuilt when the array changes (marks, game switch, storage).
let collectedCache = { list: null, set: new Set() };
function collectedSet() {
    if (collectedCache.list !== state.collected) collectedCache = { list: state.collected, set: new Set(state.collected) };
    return collectedCache.set;
}

// A quest target's progress ('done', 'current' or null; see Auto9Map.targetProgress).
const questProgress = (m) => (m.k === 'objective' && m.q ? Auto9Map.targetProgress(m.q, state.quests) : null);
// Collected, or for a quest target done. A quest target can be the same actor as an item; it
// goes by its quest, the item by its mark.
const markerDone = (m) => (m.k === 'objective' ? questProgress(m) === 'done' : collectedSet().has(m.i));

const mapViewer = Auto9Map.create($('map-view'), {
    describe: describeMarker,
    collectable: (m) => m.k !== 'objective',
    collected: markerDone,
    current: (m) => questProgress(m) === 'current',
    onCollect: (m, on) => {
        state.collected = on ? [...state.collected, m.i] : state.collected.filter(i => i !== m.i);
        persist();
        renderMap();
    },
    onLock: (on) => {
        state.liveCenter = on;
        persist();
    },
    actions: (m) => liveActions(m),
});

// The levels of a mission that have a map: its own level first, then its interiors.
const missionMaps = (m) => m.levels.filter(row => gameData().maps[row]);

function selectMapMission(m) {
    const row = m ? missionMaps(m)[0] : null;
    ui.map = { mission: m || null, row: row || null, floor: row ? gameData().maps[row].start : 0 };
    renderMap();
}

// keepView: another floor of the same level, shown on the same spot at the same zoom.
function renderMap(keepView = false) {
    const { mission, row } = ui.map;
    const map = row && gameData().maps[row];
    const kinds = new Set(state.mapKinds);
    const choice = (label, pressed, onclick) => {
        const b = el('button', { type: 'button', className: 'btn small choice', textContent: label, onclick });
        b.setAttribute('aria-pressed', String(pressed));
        return b;
    };
    $('map-title').textContent = mission ? `map · ${mission.mission.slice(5).toLowerCase()}` : 'map';
    const areas = mission ? missionMaps(mission) : [];
    $('map-areas').replaceChildren(...(areas.length > 1 ? areas : []).map(r => choice(gameData().maps[r].name, r === row, () => {
        ui.map.row = r;
        ui.map.floor = gameData().maps[r].start;
        renderMap();
    })));
    $('map-view').hidden = !map;
    if (!map) {
        $('map-floors').replaceChildren();
        $('map-legend').replaceChildren();
        return;
    }
    const onMap = (mk) => kinds.has(mk.k) && !(state.hideCollected && markerDone(mk));
    const visible = (f) => f.markers.filter(onMap).length;
    $('map-floors').replaceChildren(...(map.floors.length > 1 ? map.floors : []).map((f, i) => {
        const b = choice(`floor ${i + 1}${visible(f) ? ` · ${visible(f)}` : ''}`, i === ui.map.floor, () => { ui.map.floor = i; renderMap(true); });
        b.title = i === map.start ? 'the map the game shows first here' : '';
        return b;
    }));
    // Per kind: on this floor / on the whole map (all floors of this area), and how many of those are collected.
    const floor = map.floors[ui.map.floor];
    const all = map.floors.flatMap(f => f.markers);
    const legend = Auto9Map.KINDS.map(([id, label]) => {
        const here = floor.markers.filter(mk => mk.k === id).length;
        const total = all.filter(mk => mk.k === id);
        const got = total.filter(markerDone).length;
        const box = el('input', { type: 'checkbox', checked: kinds.has(id) });
        box.addEventListener('change', () => {
            state.mapKinds = Auto9Map.KINDS.map(([k]) => k).filter(k => (k === id ? box.checked : kinds.has(k)));
            persist();
            renderMap();
        });
        const counts = map.floors.length > 1 ? `${here} / ${total.length}` : String(total.length);
        const item = el('label', { className: `check${total.length ? '' : ' none'}` }, box, el('span', { className: `mk mk-${id}` }),
            el('span', { textContent: label }), el('span', { className: 'count', textContent: counts + (got ? ` · ${got} ✓` : '') }));
        item.title = `${map.floors.length > 1 ? `${here} on this floor, ` : ''}${total.length} on this map${got ? `, ${got} ${id === 'objective' ? 'done' : 'collected'}` : ''}`;
        return item;
    });
    const marked = all.filter(markerDone).length;
    const hide = el('input', { type: 'checkbox', checked: state.hideCollected });
    hide.addEventListener('change', () => {
        state.hideCollected = hide.checked;
        persist();
        renderMap();
    });
    $('map-legend').replaceChildren(
        ...(map.floors.length > 1 ? [el('p', { className: 'legend-head', textContent: 'this floor / whole map' })] : []),
        ...legend,
        el('label', { className: 'check hide-collected' }, hide, el('span', { textContent: `hide collected & done (${marked} here)` })));
    mapViewer.show(floor, kinds, keepView, state.hideCollected);
    showPlayer();
}

// ---- live game (the Auto9Live mod, see live.js) ----

// Marker ids of the mod's actor ids, hashed once each.
const liveIds = new Map();
function liveId(actor) {
    let id = liveIds.get(actor);
    if (id === undefined) liveIds.set(actor, id = Auto9Save.markerId(actor));
    return id;
}

function onLive(data) {
    const follow = state.liveFollow;
    // Menus and loading levels have no map; only a mapped level of the other game switches.
    if (follow && data.game !== state.game && auto9Data.games[data.game]?.maps[data.level]) switchGame(data.game);
    ui.live = data;
    // The game's screen: the Auto-9 upgrade screen shows the planner, playing shows the map.
    // Only a change switches, so the other tab stays reachable meanwhile; the first report
    // switches only to the planner.
    if (follow && data.screen && data.screen !== ui.screen && (ui.screen || data.screen === 'auto9')) {
        showPage(data.screen === 'auto9' ? '#planner' : '#missions');
    }
    ui.screen = data.screen;
    if (ui.command && data.command?.id === ui.command.id) {
        const { ok, message } = data.command;
        toast(ok ? `${ui.command.what}: ${message}.` : `Couldn't collect ${ui.command.what}: ${message}.`, !ok);
        ui.command = null;
    }
    if (data.game !== state.game) return;
    applyLiveLoadout(data);
    // The running game is the truth for the items of its loaded levels and the owned boards, so
    // reloading an older save also clears marks.
    const loot = {};
    for (const actor of data.taken) loot[liveId(actor)] = true;
    for (const actor of data.left || []) loot[liveId(actor)] = false;
    const marks = applyCollected(loot, Array.isArray(data.boards) ? new Set(data.boards) : null, Array.isArray(data.notes) ? new Set(data.notes) : null).changed;
    // How far each quest got: [[id, state, stage, history]].
    let questsChanged = false;
    if (Array.isArray(data.quests)) {
        const quests = Object.fromEntries(data.quests.map(([id, st, stage, history]) => [id, { state: st, stage, history }]));
        if (JSON.stringify(quests) !== JSON.stringify(state.quests)) {
            state.quests = quests;
            questsChanged = true;
            renderMissions();
        }
    }
    const changed = marks || questsChanged;
    if (changed) persist();
    const map = gameData().maps[data.level];
    if (follow && map && data.player) {
        const floor = Auto9Map.floorAt(map, data.player.x, data.player.y, data.player.z);
        if (ui.map.row !== data.level || ui.map.floor !== floor) {
            const keep = ui.map.row === data.level; // same level: keep the zoom on another floor
            ui.map = { mission: gameData().missions.find(m => m.levels.includes(data.level)) || null, row: data.level, floor };
            renderMap(keep);
            return;
        }
    }
    if (changed) renderMap();
    else showPlayer();
}

// Map items the mod may collect in the game: loot and containers. Quest items, boards and safes
// stay out, so a quest never misses a pickup it waits for.
const COLLECT_KINDS = new Set(['evidence', 'weapon', 'battery', 'ammo', 'other', 'chips', 'stash', 'skill']);

// "collect in game" for uncollected items of the level the player is in, while the page may
// write commands to the mod (Chrome, Edge).
function liveActions(m) {
    const live = ui.live;
    if (!Auto9Live.canSend || !live || live.game !== state.game || live.level !== ui.map.row) return [];
    if (!COLLECT_KINDS.has(m.k) || collectedSet().has(m.i)) return [];
    return [{ label: 'collect in game', confirm: 'are you sure? collect', run: () => collectInGame(m) }];
}

async function collectInGame(m) {
    const what = m.t || KIND_NAMES[m.k];
    try {
        if (!await Auto9Live.allowWrite()) {
            toast('The browser didn\'t allow writing to the Auto9Live folder.', true);
            return;
        }
        ui.command = { id: await Auto9Live.send({ action: 'collect', target: m.i }), what };
        toast(`Asked the game to collect ${what}…`);
    } catch (err) {
        toast(`Couldn't send the command: ${err.message}`, true);
    }
}

// The live player's arrow, when they are in the level the map shows; faded on another floor.
function showPlayer() {
    const live = ui.live, map = ui.map.row && gameData().maps[ui.map.row];
    if (!live?.player || !map || live.game !== state.game || live.level !== ui.map.row) {
        mapViewer.setPlayer(null);
        return;
    }
    const p = live.player;
    const { u, v } = Auto9Map.toFloor(map.floors[ui.map.floor], p.x, p.y);
    const elsewhere = Auto9Map.floorAt(map, p.x, p.y, p.z) !== ui.map.floor;
    mapViewer.setPlayer({ u, v, yaw: p.yaw, elsewhere });
    if (state.liveFollow && !elsewhere) mapViewer.follow(u, v);
}

// The header's live status: hidden while off; the detail (folder, reason) as its tooltip.
function liveStatus(status, detail) {
    const level = ui.live && (gameData().maps[ui.live.level]?.name || 'no map here');
    const label = $('live-status');
    label.hidden = status === 'off';
    label.textContent = {
        off: '',
        ask: 'click live game to continue',
        waiting: 'waiting for the game',
        live: `live${level ? ` · ${level}` : ''}`,
        error: 'stopped',
    }[status];
    label.title = { waiting: `reading ${detail}: start the game with the Auto9Live mod`, error: detail }[status] || '';
    label.dataset.status = status;
    const on = status === 'live' || status === 'waiting';
    $('live-button').textContent = on ? 'stop live' : 'live game';
    $('live-folder').hidden = !on;
    if (status !== 'live') {
        ui.live = null;
        ui.screen = null;
        mapViewer.setPlayer(null);
    }
    renderSaveLoading();
}

// While the running game feeds the planner (live, with "sync boards & chips"), a save would only
// be overwritten again: loading one is off until live stops or the sync is turned off.
const liveSyncing = () => ui.live !== null && state.liveLoadout;

function renderSaveLoading() {
    const blocked = liveSyncing();
    $('load-save').disabled = blocked;
    $('load-save').title = blocked ? 'live game is syncing your boards and chips: stop live (or turn off "sync boards & chips") to load a save' : '';
}

// Folder mode (Chrome, Edge) opens the Auto9Live folder; file mode (Firefox) picks live.json.
async function startLive(pickNew) {
    if (Auto9Live.mode === 'file') {
        $('live-file').click();
        return;
    }
    try {
        await Auto9Live.connect(pickNew);
    } catch (err) {
        if (err.name !== 'AbortError') toast(`Couldn't open the folder: ${err.message}`, true);
    }
}

Auto9Live.init(onLive, liveStatus);
$('live-button').addEventListener('click', () => (Auto9Live.running ? Auto9Live.disconnect() : startLive(false)));
$('live-folder').addEventListener('click', () => startLive(true));
$('live-folder').textContent = Auto9Live.mode === 'file' ? 'pick the file again' : 'pick another folder';
$('live-file').addEventListener('change', (e) => {
    if (e.target.files[0]) Auto9Live.connectFile(e.target.files[0]);
    e.target.value = '';
});
$('live-follow').addEventListener('change', () => {
    state.liveFollow = $('live-follow').checked;
    persist();
    if (state.liveFollow && ui.live) onLive(ui.live);
});
$('live-loadout').addEventListener('change', () => {
    state.liveLoadout = $('live-loadout').checked;
    persist();
    lastLiveLoadout = null; // take the game's boards and chips right away
    if (state.liveLoadout && ui.live) applyLiveLoadout(ui.live);
    renderSaveLoading();
});

// The running game's boards and chips (the mod's "loadout"), applied like a save load whenever
// they change there, except on boards you're planning (see applyLoadout).
let lastLiveLoadout = null;
function applyLiveLoadout(data) {
    const l = data.loadout;
    if (!state.liveLoadout || !l) return;
    const key = JSON.stringify(l);
    if (key === lastLiveLoadout) return;
    const previous = lastLiveLoadout && JSON.parse(lastLiveLoadout);
    lastLiveLoadout = key;
    applyLoadout({
        level: data.level,
        boards: Object.fromEntries(Object.entries(l.boards).map(([id, slots]) => [id, slots.map(([slot, chipId]) => ({ slot, chipId }))])),
        chips: l.chips.filter(([, shape]) => Auto9Sim.SHAPES[shape]).map(([id, shape, rotation, boost, tier]) => ({ id, shape, rotation, boost, tier })),
        technology: l.technology,
        activeBoard: l.active,
        // Only a switch in the game moves the planner to that board, not every pickup.
        showActive: !previous || previous.active !== l.active,
    }, 'the running game', true);
    persist();
    renderBoardSelect();
    $('technology').value = state.technology;
    render();
    renderMissions();
}

function render() {
    $('board-title').textContent = boardLabel(board()).toLowerCase();
    renderWhere();
    drawBoard();
    renderStats();
    renderOptimize();
    renderInventory();
    const sel = ui.selected === null ? null : board().nodes[ui.selected];
    const hasChip = sel && placedChips().has(sel.index);
    $('selection').textContent = describe(sel);
    $('remove').disabled = !hasChip;
    const game = gameLayout();
    const source = sourceName();
    $('revert').hidden = !game;
    $('revert').textContent = `back to ${source}`;
    $('plan-status').hidden = !game;
    if (game) {
        const changes = toChange().size;
        $('plan-status').textContent = !state.planned[state.boardId] ? `as in the ${source}`
            : changes ? `your plan · ${changes === 1 ? '1 slot differs' : `${changes} slots differ`} from the ${source} (outlined)` : `your plan · same as the ${source}`;
    }
}

// ---- editing ----

function placeChip(slot, chipId) {
    setPlacements([...placements().filter(p => p.slot !== slot), { slot, chipId }]);
}

function removeChip(slot) {
    setPlacements(placements().filter(p => p.slot !== slot));
}

function canvasNode(e) {
    const rect = canvas.getBoundingClientRect();
    return geo && Auto9Render.nodeAt(board(), geo, e.clientX - rect.left, e.clientY - rect.top);
}

canvas.addEventListener('click', (e) => {
    if (suppressClick) return;
    const n = canvasNode(e);
    if (n && n.type === 'Stat' && ui.picked) {
        placeChip(n.index, ui.picked);
        ui.picked = null;
    }
    ui.selected = n ? n.index : null;
    render();
});

canvas.addEventListener('mousemove', (e) => {
    if (drag && drag.active) return;
    const n = canvasNode(e);
    const index = n ? n.index : null;
    if (index !== ui.hover) { ui.hover = index; drawBoard(); }
});

canvas.addEventListener('mouseleave', () => { if (!drag) { ui.hover = null; drawBoard(); } });

// ---- drag & drop (pointer events, so mouse, touch and pen work the same) ----
// Drag a chip from the list onto a slot, or a placed chip to another slot (it swaps with the
// chip there) or off the board (it goes back to the list). A press only turns into a drag
// after it moves DRAG_START px, so clicking to pick and place works as before.

const DRAG_START = 6;
// { chipId, from: slot or null (from the list), x0, y0, pointerId, active, ghost, over }
// over: { node } while the pointer is over the board (node null between cells), null off it.
let drag = null;
let suppressClick = false; // the click that ends a drag must not also pick or select

canvas.addEventListener('pointerdown', (e) => {
    const n = canvasNode(e);
    const p = n && placements().find(x => x.slot === n.index && chipById(x.chipId));
    if (p) startPress(e, p.chipId, n.index, canvas);
});

function startPress(e, chipId, from, element) {
    if (e.button !== 0 || drag) return;
    drag = { chipId, from, x0: e.clientX, y0: e.clientY, pointerId: e.pointerId, active: false, ghost: null, over: null };
    element.setPointerCapture(e.pointerId);
}

function overBoard(e) {
    const r = canvas.getBoundingClientRect();
    const inside = e.clientX >= r.left && e.clientX < r.right && e.clientY >= r.top && e.clientY < r.bottom;
    return inside ? { node: canvasNode(e) } : null;
}

// The placed chips as they'd be if the dragged chip were dropped where the pointer is.
function dragPreview(chips) {
    const next = new Map(chips);
    if (drag.from !== null) next.delete(drag.from);
    const n = drag.over && drag.over.node;
    if (n && n.type === 'Stat') {
        const there = next.get(n.index);
        next.set(n.index, chipById(drag.chipId));
        if (there && drag.from !== null) next.set(drag.from, there);
    }
    return next;
}

window.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (!drag.active) {
        if (Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < DRAG_START) return;
        drag.active = true;
        ui.picked = null;
        const size = Math.round(geo.cell * 0.72 / 0.62); // same chip size as on the board
        drag.ghost = chipCanvas(chipById(drag.chipId), size);
        drag.ghost.className = 'drag-ghost';
        drag.ghost.style.width = drag.ghost.style.height = `${size}px`;
        document.body.append(drag.ghost);
        document.body.classList.add('dragging');
        renderInventory();
    }
    const half = drag.ghost.offsetWidth / 2;
    drag.ghost.style.transform = `translate(${e.clientX - half}px, ${e.clientY - half}px)`;
    const over = overBoard(e);
    const changed = (over === null) !== (drag.over === null) || (over && over.node) !== (drag.over && drag.over.node);
    drag.over = over;
    if (changed) drawBoard();
});

window.addEventListener('pointerup', (e) => { if (drag && e.pointerId === drag.pointerId) endDrag(true); });
window.addEventListener('pointercancel', (e) => { if (drag && e.pointerId === drag.pointerId) endDrag(false); });

function endDrag(drop) {
    const d = drag;
    drag = null;
    if (!d.active) return; // just a click; the click handlers take it from here
    d.ghost.remove();
    document.body.classList.remove('dragging');
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 0);
    if (drop) dropChip(d);
    render();
}

function dropChip(d) {
    if (!d.over) { // off the board: a placed chip goes back to the list
        if (d.from !== null) { removeChip(d.from); ui.selected = null; }
        return;
    }
    const n = d.over.node;
    if (!n || n.type !== 'Stat' || n.index === d.from) return; // not a slot: nothing changes
    const there = placements().find(p => p.slot === n.index);
    const list = placements().filter(p => p.slot !== n.index && p.slot !== d.from);
    list.push({ slot: n.index, chipId: d.chipId });
    if (there && d.from !== null) list.push({ slot: d.from, chipId: there.chipId }); // swap
    setPlacements(list);
    ui.selected = n.index;
}

document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.target.closest('input, select, textarea')) return;
    if ($('game-dialog').open) return; // its own keys: Escape cancels
    if (e.key === '1' || e.key === '2') { tabs[+e.key - 1].click(); return; }
    if ($('planner').hidden) return; // the keys below act on the board
    const slot = ui.selected;
    const hasChip = slot !== null && placedChips().has(slot);
    if ((e.key === 'Delete' || e.key === 'Backspace') && hasChip) removeChip(slot);
    else if (e.key === 'Escape' && drag && drag.active) endDrag(false);
    else if (e.key === 'Escape') { ui.picked = null; ui.selected = null; }
    else return;
    e.preventDefault();
    render();
});

$('remove').addEventListener('click', () => { removeChip(ui.selected); render(); });
$('clear').addEventListener('click', () => { setPlacements([]); ui.selected = null; render(); });
$('revert').addEventListener('click', () => {
    state.placements[state.boardId] = state.save.boards[state.boardId].map(p => ({ ...p }));
    delete state.planned[state.boardId];
    persist();
    ui.selected = null;
    render();
});

function selectBoard(id) {
    stopOptimize();
    state.boardId = id;
    $('board').value = id;
    ui.selected = ui.hover = null;
    persist();
    render();
}

$('board').addEventListener('change', (e) => selectBoard(e.target.value));

// ---- optimizer ----

const TIME_LIMIT_MS = 20000;
// The worker loads HiGHS (~1.4 MB) on first use and is kept for later runs.
const opt = { worker: null, busy: false, before: null };

function buildWeights() {
    $('weights').replaceChildren(...Auto9Sim.STATS.map(stat => {
        const value = el('output', { textContent: state.optimize.weights[stat] });
        const range = el('input', { type: 'range', min: 0, max: 5, step: 1, value: state.optimize.weights[stat] });
        range.setAttribute('aria-label', `${STAT_NAMES[stat]} importance`);
        range.addEventListener('input', () => {
            state.optimize.weights[stat] = Number(range.value);
            value.textContent = range.value;
            persist();
        });
        return el('label', { className: 'weight' }, el('span', { textContent: STAT_NAMES[stat] }), range, value);
    }));
    $('no-penalty').checked = state.optimize.noPenalty;
}

const requiredPerks = () => (state.required[state.boardId] || []).filter(id => board().nodes.some(n => n.perk === id));

function renderOptimize() {
    const onBoard = [...new Set(board().nodes.filter(n => n.type === 'Perk').map(n => n.perk))];
    const required = new Set(requiredPerks());
    $('required-perks').replaceChildren(...onBoard.map(id => {
        const box = el('input', { type: 'checkbox', checked: required.has(id) });
        box.addEventListener('change', () => {
            const set = new Set(requiredPerks());
            if (box.checked) set.add(id); else set.delete(id);
            state.required[state.boardId] = [...set];
            persist();
        });
        return el('label', { className: 'check' }, box, el('span', { textContent: perks.get(id).name }));
    }));
    $('optimize').textContent = opt.busy ? 'stop' : 'optimize';
    $('undo-optimize').hidden = !(opt.before && opt.before.boardId === state.boardId) || opt.busy;
    renderMerges();
}

// The highest boost a merge can roll now (see Auto9Sim.mergeOutcomes) and whether the story
// progress behind it is known. Unfinished Business's merge board checks Rogue City's police
// station objectives, which that game doesn't have, so its merges keep the first cap.
function mergeCap() {
    if (state.game === 'unfinishedBusiness') return { cap: 15, known: true };
    const m = saveMission();
    if (!m) return { cap: 25, known: false };
    return { cap: Auto9Sim.chipBoostRange(gameData().chipSteps, Number(m.mission.slice(0, 2)))[1], known: true };
}

// Spare chips worth merging, as planned by Auto9Sim.planMerges; the rest are better kept. Only
// the active board powers the gun, so spare means on neither it (the game's, else the board
// shown) nor a board you're planning; chips that only sit on other boards count, marked.
let lastMerges = null;
function renderMerges() {
    const active = (state.save && state.save.active) || state.boardId;
    const used = new Set();
    const elsewhere = new Map(); // chip id -> the other boards it sits on
    for (const [id, list] of Object.entries(state.placements)) {
        for (const p of list) {
            if (id === active || state.planned[id]) used.add(p.chipId);
            else elsewhere.set(p.chipId, [...(elsewhere.get(p.chipId) || []), id]);
        }
    }
    const spare = state.chips.filter(c => !c.custom && !used.has(c.id));
    const { cap, known } = mergeCap();
    const key = JSON.stringify([spare.map(c => [c.id, c.boost, c.shape, c.rotation, elsewhere.get(c.id)]), cap, known, state.technology]);
    if (key === lastMerges) return;
    lastMerges = key;
    const pct = (boost) => Auto9Sim.percent(boost, state.technology);
    const groups = Auto9Sim.planMerges(spare.map(c => c.boost), cap).map(three => three.map(i => spare[i]).sort((a, b) => b.boost - a.boost));
    const merged = new Set(groups.flat());
    const kept = spare.filter(c => !merged.has(c)).sort((a, b) => b.boost - a.boost);
    const rule = `A merge turns three chips into one with a random shape; its % follows the three's average, up to the story's cap of ${pct(cap)}%${known ? '' : ' (late game assumed: load a save or go live for yours)'}, so it's only suggested when it should beat the best of the three.`;
    const keptNote = kept.length ? ` Better kept: ${kept.map(c => `${pct(c.boost)}%`).join(', ')}.` : '';
    const what = `not on your active board (${boardLabel(boards.get(active) || board()).toLowerCase()}) or a board you're planning; chips on other boards count`;
    $('merge-note').textContent = spare.length < 3
        ? `Merging takes three spare chips (${what}); you have ${spare.length}.`
        : `${spare.length} spare chips (${what}): ${groups.length ? `${groups.length} merge${groups.length === 1 ? '' : 's'} worth it` : 'no merge is worth it'}. ${rule}${keptNote}`;
    $('merges').replaceChildren(...groups.map(three => {
        const outcomes = Auto9Sim.mergeOutcomes(three.map(c => c.boost), cap);
        const best = three[0].boost;
        const mean = outcomes.reduce((a, [b, p]) => a + p * pct(b), 0);
        const better = outcomes.reduce((a, [b, p]) => a + (b > best ? p : 0), 0);
        const lo = pct(outcomes[0][0]), hi = pct(outcomes.at(-1)[0]);
        const verdict = better > 0.999 ? 'always beats the best of the three' : `beats the best of the three ${Math.round(better * 100)}% of the time`;
        const from = three.filter(c => elsewhere.has(c.id)).map(c => `${pct(c.boost)}% off ${elsewhere.get(c.id).map(id => boardLabel(boards.get(id)).toLowerCase()).join(', ')}`);
        return el('li', { title: three.map(c => `${SHAPE_NAMES[c.shape]} chip, ${pct(c.boost)}%`).join('\n') },
            ...three.map(c => chipCanvas(c, 56)),
            el('span', { className: 'merge-result' },
                el('strong', { textContent: `→ ${lo === hi ? lo : `${lo}–${hi}`}%` }),
                el('span', { textContent: `average ${mean.toFixed(1)}%` }),
                el('span', { className: better > 0.999 ? 'merge-verdict good' : 'merge-verdict', textContent: verdict }),
                ...(from.length ? [el('span', { className: 'merge-verdict', textContent: `takes the ${from.join('; ')}` })] : [])));
    }));
}

function optimizeStatus(text) {
    $('opt-status').textContent = text;
}

function finishOptimize(result) {
    opt.busy = false;
    if (!result.feasible) {
        const needs = [...requiredPerks().map(id => perks.get(id).name), ...(state.optimize.noPenalty ? ['no penalties'] : [])];
        optimizeStatus(result.complete
            ? `No layout with your chips gets ${needs.join(' + ') || 'any chip powered'}. Your layout was kept.`
            : `No layout found in ${TIME_LIMIT_MS / 1000} s. Your layout was kept.`);
        opt.before = null;
    } else {
        setPlacements(result.placements);
        ui.selected = null;
        optimizeStatus(result.complete
            ? 'Best possible layout for these settings.'
            : `Best layout found in ${TIME_LIMIT_MS / 1000} s; a slightly better one may exist.`);
    }
    render();
}

function stopOptimize() {
    if (!opt.busy) return;
    // A running solve can't be interrupted, so drop the worker; the next run starts a new one.
    opt.worker.terminate();
    opt.worker = null;
    opt.busy = false;
    opt.before = null;
    optimizeStatus('Stopped. Your layout is unchanged.');
    render();
}

function startOptimize() {
    if (!state.chips.length) { toast('Load your save or add some chips first.', true); return; }
    if (!opt.worker) {
        opt.worker = new Worker(`optimize-worker.js${VERSION_QUERY}`);
        opt.worker.onmessage = (e) => {
            if (e.data.error) {
                opt.busy = false;
                opt.before = null;
                optimizeStatus(`The optimizer failed: ${e.data.error}`);
                render();
            } else finishOptimize(e.data.result);
        };
    }
    opt.before = { boardId: state.boardId, placements: placements().map(p => ({ ...p })) };
    opt.busy = true;
    opt.worker.postMessage({
        board: board(),
        chips: state.chips.map(({ id, shape, rotation, boost }) => ({ id, shape, rotation, boost })),
        options: {
            weights: state.optimize.weights,
            technology: state.technology,
            noPenalty: state.optimize.noPenalty,
            requiredPerks: requiredPerks(),
            current: placements(),
            timeLimitMs: TIME_LIMIT_MS,
        },
    });
    optimizeStatus('Searching…');
    renderOptimize();
}

$('optimize').addEventListener('click', () => (opt.busy ? stopOptimize() : startOptimize()));
$('no-penalty').addEventListener('change', (e) => { state.optimize.noPenalty = e.target.checked; persist(); });
$('undo-optimize').addEventListener('click', () => {
    setPlacements(opt.before.placements);
    opt.before = null;
    optimizeStatus('');
    render();
});

$('technology').addEventListener('input', (e) => {
    const v = Math.round(Number(e.target.value));
    if (!Number.isFinite(v) || v < 0 || v > 10) return;
    state.technology = v;
    persist();
    render();
    renderMissions();
});

// Orientations that differ for the picked shape, labeled by the sides the chip connects.
const ARROWS = { Top: '↑', Right: '→', Down: '↓', Left: '←' };
function fillOrientations() {
    const seen = new Set();
    const options = [];
    for (let rotation = 0; rotation < 4; rotation++) {
        const sides = Auto9Sim.DIRS.filter(d => Auto9Sim.connectors($('add-shape').value, rotation).includes(d));
        const key = sides.join();
        if (seen.has(key)) continue;
        seen.add(key);
        options.push(el('option', { value: rotation, textContent: sides.map(d => ARROWS[d]).join(' ') }));
    }
    $('add-orientation').replaceChildren(...options);
}
$('add-shape').addEventListener('change', fillOrientations);
fillOrientations();

$('add-chip-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const boost = Math.round(Number($('add-boost').value));
    if (!(boost >= 1 && boost <= 99)) { toast('Boost must be between 1 and 99.', true); return; }
    const chip = {
        id: `custom-${Date.now().toString(36)}`,
        shape: $('add-shape').value,
        rotation: Number($('add-orientation').value),
        boost,
        tier: 0,
        custom: true,
    };
    state.chips.push(chip);
    ui.picked = chip.id;
    persist();
    render();
});

// ---- games ----

const gameName = (game) => auto9Data.games[game].name;

// Shows `game`, keeping the shown game's chips, boards and save for when it comes back.
function switchGame(game) {
    if (game === state.game) return;
    stopOptimize();
    opt.before = null;
    state.stashed[state.game] = Object.fromEntries(GAME_FIELDS.map(f => [f, state[f]]));
    Object.assign(state, state.stashed[game] || freshGame(game));
    delete state.stashed[game];
    state.game = game;
    boards = boardsOf(game);
    Object.assign(ui, { picked: null, selected: null, hover: null, scrollToSave: true });
    ui.openMissions.clear();
    if (saveMission()) ui.openMissions.add(saveMission().mission);
    persist();
    renderGameSelect();
    renderBoardSelect();
    $('technology').value = state.technology;
    optimizeStatus('');
    render();
    renderMissions();
    scrollToSaveMission();
    selectMapMission(saveMission() || gameData().missions[0]);
}

function renderGameSelect() {
    $('game').replaceChildren(...GAMES.map(g => el('option', { value: g, textContent: gameName(g), selected: g === state.game })));
}

$('game').addEventListener('change', (e) => {
    state.gameChosen = true;
    switchGame(e.target.value);
});

// Asks what to do with a save of the other game: 'switch', 'here' or 'cancel'.
function askGame(saveGame, fileName) {
    const dialog = $('game-dialog');
    $('game-dialog-text').textContent = `${fileName} is a ${gameName(saveGame)} save, but the planner shows ${gameName(state.game)}, which you picked. Loading it here puts its chips into your ${gameName(state.game)} boards.`;
    $('game-dialog-switch').textContent = `switch to ${gameName(saveGame)}`;
    $('game-dialog-here').textContent = `load into ${gameName(state.game)}`;
    dialog.returnValue = 'cancel';
    dialog.showModal();
    $('game-dialog-switch').focus();
    return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue), { once: true }));
}

// ---- save import ----

async function importSave(file) {
    if (liveSyncing()) {
        toast('Live game is syncing your boards and chips: stop live (or turn off "sync boards & chips") to load a save.', true);
        return;
    }
    stopOptimize();
    let s;
    try {
        s = await Auto9Save.load(new Uint8Array(await file.arrayBuffer()));
        if (!Object.keys(s.boards).length) throw new Error('this save has no Auto-9 boards yet');
    } catch (err) {
        toast(`Couldn't read ${file.name}: ${err.message}`, true);
        return;
    }
    let switched = false;
    if (s.game !== state.game) {
        // Until a game is picked by hand the planner follows the saves; after that it asks.
        const answer = state.gameChosen ? await askGame(s.game, file.name) : 'switch';
        if (answer === 'cancel') return;
        if (answer === 'switch') { switchGame(s.game); switched = true; }
    }
    const known = applyLoadout(s, file.name);
    state.quests = s.quests;
    const marked = importCollected(s);
    const here = saveMission();
    if (here) ui.openMissions.add(here.mission);
    ui.picked = ui.selected = null;
    persist();
    renderBoardSelect();
    $('technology').value = state.technology;
    render();
    renderMissions();
    ui.scrollToSave = true;
    scrollToSaveMission();
    if (here) selectMapMission(here);
    toast(`${switched ? `Switched to ${gameName(state.game)}. ` : ''}Loaded ${file.name}: ${s.chips.length} chips, ${known.length} boards, Technology ${state.technology}, ${marked} map items collected.`);
}

// A save's or the running game's boards, chips and Technology into the planner, as the game has
// them; custom chips stay. s: { level, boards: id -> [{ slot, chipId }], chips, technology,
// activeBoard, showActive (default true: show that board) }. A save replaces every board's
// layout; the running game (keepPlans) leaves your planned boards alone, unless the game now has
// the planned layout, which ends the plan. Returns the boards this planner knows.
function applyLoadout(s, name, keepPlans = false) {
    if (!keepPlans) stopOptimize();
    const known = Object.keys(s.boards).filter(id => boards.has(id));
    state.chips = [...state.chips.filter(c => c.custom), ...s.chips];
    for (const id of known) {
        if (keepPlans && state.planned[id] && layoutKey(state.placements[id]) !== layoutKey(s.boards[id])) continue;
        state.placements[id] = s.boards[id];
        delete state.planned[id];
    }
    if (s.technology !== null) state.technology = s.technology;
    if (s.showActive !== false && s.activeBoard && boards.has(s.activeBoard)) state.boardId = s.activeBoard;
    state.save = { name, level: s.level, owned: known, active: boards.has(s.activeBoard) ? s.activeBoard : null, boards: Object.fromEntries(known.map(id => [id, s.boards[id]])) };
    return known;
}

// The save's word on the map markers it knows (see applyCollected). Returns how many of this
// game's markers the save counts as collected.
function importCollected(s) {
    return applyCollected(s.loot, new Set(Object.keys(s.boards)), s.notes ? new Set(s.notes) : null).collected;
}

// A source's word (a save or the running game) on the map markers it knows: loot, containers,
// safes and training disks (loot: marker id -> taken), given the owned boards board pickups, and
// given the notes read (their DT_Indexes rows, which the game keeps for the whole story) every
// note. Marks on markers it says nothing about stay. Returns how many of this game's markers it
// counts as collected, and whether any mark changed.
function applyCollected(loot, owned, notes = null) {
    const says = new Map();
    for (const map of Object.values(gameData().maps)) {
        for (const f of map.floors) {
            for (const mk of f.markers) {
                if (mk.k === 'objective') continue;
                if (mk.k === 'board' && mk.b) { if (owned) says.set(mk.i, owned.has(mk.b)); }
                else if (mk.k === 'note' && mk.n) { if (notes) says.set(mk.i, notes.has(mk.n)); }
                else if (mk.i in loot) says.set(mk.i, loot[mk.i]);
            }
        }
    }
    const have = collectedSet();
    const changed = [...says].some(([i, taken]) => have.has(i) !== taken);
    if (changed) state.collected = [...state.collected.filter(i => !says.has(i)), ...[...says].filter(([, taken]) => taken).map(([i]) => i)];
    return { collected: [...says.values()].filter(Boolean).length, changed };
}

$('load-save').addEventListener('click', () => $('save-file').click());
$('save-file').addEventListener('change', (e) => {
    if (e.target.files[0]) importSave(e.target.files[0]);
    e.target.value = '';
});
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => {
    e.preventDefault();
    const file = e.dataTransfer.files[0];
    if (file) importSave(file);
});

// ---- tabs (driven by the URL hash so each tab is linkable, like the Stellaris page) ----

const tabs = [...document.querySelectorAll('.tab')];

function showTab() {
    const active = tabs.find(t => t.hash === location.hash) ?? tabs[0];
    for (const t of tabs) {
        const on = t === active;
        t.setAttribute('aria-selected', on);
        $(t.getAttribute('aria-controls')).hidden = !on;
    }
    scrollToSaveMission();
}

function showPage(hash) {
    if (location.hash === hash) return;
    history.replaceState(null, '', hash);
    showTab();
}

tabs.forEach(t => t.addEventListener('click', (e) => {
    e.preventDefault();
    history.replaceState(null, '', t.hash);
    showTab();
}));
window.addEventListener('hashchange', showTab);

// A board link on the missions page: show that board in the planner.
function openBoard(id) {
    selectBoard(id);
    tabs[0].click();
    document.querySelector('.board-pane').scrollIntoView({ block: 'start' });
}

// ---- start ----

load();
buildWeights();
renderGameSelect();
renderBoardSelect();
$('technology').value = state.technology;
showTab();
if (saveMission()) ui.openMissions.add(saveMission().mission);
renderMissions();
scrollToSaveMission();
selectMapMission(saveMission() || gameData().missions[0]);
$('live-follow').checked = state.liveFollow;
$('live-loadout').checked = state.liveLoadout;
$('help').open = state.helpOpen;
$('help').addEventListener('toggle', () => { state.helpOpen = $('help').open; persist(); });
mapViewer.setLocked(state.liveCenter);
Auto9Live.restore().then(r => { if (r === 'ask') liveStatus('ask'); });
new ResizeObserver(() => { if (geo) drawBoard(); }).observe($('canvas-wrap'));
Auto9Render.load(auto9Data.perks.map(p => p.id))
    .then(render)
    .catch((err) => {
        $('error').textContent = `Couldn't load the board graphics: ${err.message}`;
        $('error').hidden = false;
    });
