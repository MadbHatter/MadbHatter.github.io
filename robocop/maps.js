// Map viewer for the missions page: one floor image of a level with item and quest markers,
// zoom (wheel, buttons, pinch, double click) and pan (drag). Hovering or focusing a marker shows
// its tooltip; clicking pins it, with a button to mark the marker collected (C does the same for a
// focused marker). Knows nothing about the app; app.js says what to show and keeps the marks.
// Marker positions are fractions of the image (u right, v down), see publish_site.py in the
// planner repo.

const Auto9Map = (() => {
    // Marker kinds in legend order: [id, legend label, shown by default].
    const KINDS = [
        ['objective', 'quest targets', true],
        ['board', 'boards', true],
        ['chips', 'chip containers', true],
        ['skill', 'training disks', true],
        ['safe', 'safes', true],
        ['stash', 'stashes & crates', true],
        ['quest', 'quest items', true],
        ['note', 'notes', true],
        ['weapon', 'weapons', false],
        ['evidence', 'evidence', false],
        ['battery', 'batteries', false],
        ['ammo', 'ammo', false],
        ['other', 'other loot', false],
    ];
    // Bigger, glowing and drawn on top of the rest.
    const IMPORTANT = new Set(['board', 'chips', 'skill']);
    const MAX_ZOOM = 8; // times the fitted size
    // Draw order: unimportant kinds first, so the important ones end up on top.
    const rank = (k) => (IMPORTANT.has(k) ? 100 : 0) - KINDS.findIndex(([id]) => id === k);

    // view: the clipping element; it gets the image, marker layer, zoom buttons and tooltip.
    // describe(marker) -> { title, lines[] } for the tooltip; collectable(marker) and
    // collected(marker) -> bool (for a quest target: done); current(marker) -> bool, a quest
    // target of the step its quest is on; onCollect(marker, collected) when a mark changes;
    // onLock(locked) when the "keep me centered" button turns on or off; actions(marker) ->
    // [{ label, run }], more buttons for a pinned tooltip.
    function create(view, { describe, collectable, collected, current = () => false, onCollect, onLock, actions = () => [] }) {
        const inner = document.createElement('div');
        inner.className = 'map-inner';
        const img = document.createElement('img');
        img.alt = '';
        img.draggable = false;
        const layer = document.createElement('div');
        layer.className = 'map-markers';
        // The live player: an arrow pointing where they look (yaw 0 = world +X = right on the map).
        const player = document.createElement('div');
        player.className = 'map-player';
        player.hidden = true;
        player.innerHTML = '<svg viewBox="-12 -12 24 24" aria-hidden="true"><path d="M10 0 L-7 -7.5 L-3 0 L-7 7.5 Z"/></svg>';
        player.title = 'you';
        inner.append(img, layer, player);
        const tip = document.createElement('div');
        tip.className = 'map-tip';
        tip.hidden = true;
        tip.setAttribute('role', 'tooltip');
        const zoom = document.createElement('div');
        zoom.className = 'map-zoom';
        for (const [label, title, act] of [['+', 'zoom in', () => zoomBy(1.6)], ['−', 'zoom out', () => zoomBy(1 / 1.6)], ['⤢', 'fit', () => fit()]]) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'btn small';
            b.textContent = label;
            b.title = title;
            b.addEventListener('click', act);
            zoom.append(b);
        }
        // Keeps the live player in the middle at whatever zoom; only shown while they're on this floor.
        const lockButton = document.createElement('button');
        lockButton.type = 'button';
        lockButton.className = 'btn small choice';
        lockButton.textContent = '◎';
        lockButton.title = 'keep me centered (drag the map to stop)';
        lockButton.hidden = true;
        lockButton.setAttribute('aria-pressed', 'false');
        lockButton.addEventListener('click', () => setLocked(!locked, true));
        zoom.append(lockButton);
        view.append(inner, zoom, tip);

        let floor = null; // { image, w, h, markers }
        let shown = [];   // markers on screen
        let pinned = false; // the tooltip was opened by a click and stays until dismissed
        let scale = 1, x = 0, y = 0, minScale = 1;
        let touched = 0; // when the user last moved or zoomed the map; following waits a while after
        let playerAt = null; // the live player's { u, v, elsewhere } on this floor, or null
        let locked = false;  // keep the player in the middle (at any zoom) until the map is dragged

        function apply() {
            inner.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
            inner.style.setProperty('--inv', String(1 / scale));
        }

        // Keeps the image from leaving the view entirely.
        function clamp() {
            const w = floor.w * scale, h = floor.h * scale;
            const vw = view.clientWidth, vh = view.clientHeight;
            x = w <= vw ? (vw - w) / 2 : Math.min(0, Math.max(vw - w, x));
            y = h <= vh ? (vh - h) / 2 : Math.min(0, Math.max(vh - h, y));
        }

        function fit() {
            if (!floor) return;
            minScale = Math.min(view.clientWidth / floor.w, view.clientHeight / floor.h);
            scale = minScale;
            clamp();
            apply();
        }

        // Zooms by `factor` keeping the point (px, py) of the view in place; with the center lock on,
        // the player instead.
        function zoomBy(factor, px = view.clientWidth / 2, py = view.clientHeight / 2) {
            if (!floor) return;
            if (locked && playerAt && !playerAt.elsewhere) {
                px = x + playerAt.u * floor.w * scale;
                py = y + playerAt.v * floor.h * scale;
            }
            const next = Math.min(minScale * MAX_ZOOM, Math.max(minScale, scale * factor));
            x = px - (px - x) * (next / scale);
            y = py - (py - y) * (next / scale);
            scale = next;
            clamp();
            apply();
        }

        // Shows `f` with the markers whose kind is in `kinds`, without collected ones if
        // `hideCollected`. The zoom stays when only the filter changes (same floor); with `keepView`
        // (another floor of the same level) the view stays on the same world spot at the same world
        // scale; otherwise the map is fitted.
        function show(f, kinds, keepView = false, hideCollected = false) {
            const same = f === floor;
            // World point at the view's center and world units per screen pixel, before the switch.
            let spot = null;
            if (!same && keepView && floor) {
                const [x0, y0, across] = floor.world, perPx = across / floor.w;
                spot = {
                    x: x0 + (view.clientWidth / 2 - x) / scale * perPx,
                    y: y0 + (view.clientHeight / 2 - y) / scale * perPx,
                    perScreenPx: perPx / scale,
                };
            }
            floor = f;
            hideTip();
            if (!same) {
                img.src = f.image;
                img.width = f.w;
                img.height = f.h;
                inner.style.width = `${f.w}px`;
                inner.style.height = `${f.h}px`;
            }
            shown = f.markers.filter(m => kinds.has(m.k) && !(hideCollected && collected(m))).sort((a, b) => rank(a.k) - rank(b.k));
            layer.replaceChildren(...shown.map((m, i) => {
                const b = document.createElement('button');
                b.type = 'button';
                b.className = `mk mk-${m.k}${IMPORTANT.has(m.k) ? ' key' : ''}${m.h ? ' later' : ''}${collected(m) ? ' done' : current(m) ? ' now' : ''}`;
                b.style.left = `${m.u * 100}%`;
                b.style.top = `${m.v * 100}%`;
                b.dataset.i = i;
                b.setAttribute('aria-label', describe(m).title);
                return b;
            }));
            if (spot) {
                const [x0, y0, across] = f.world, perPx = across / f.w;
                minScale = Math.min(view.clientWidth / f.w, view.clientHeight / f.h);
                scale = Math.min(minScale * MAX_ZOOM, Math.max(minScale, perPx / spot.perScreenPx));
                x = view.clientWidth / 2 - (spot.x - x0) / perPx * scale;
                y = view.clientHeight / 2 - (spot.y - y0) / perPx * scale;
                clamp();
                apply();
            } else if (!same) fit();
        }

        // Markers this close (in screen pixels, centre to centre) to the one pointed at share its
        // tooltip, so items lying on top of each other can each be read and marked.
        const NEAR_PX = 14;
        function nearby(m) {
            const sx = floor.w * scale, sy = floor.h * scale;
            const out = shown.filter(o => Math.hypot((o.u - m.u) * sx, (o.v - m.v) * sy) <= NEAR_PX);
            return [m, ...out.filter(o => o !== m)];
        }

        // One marker's part of the tooltip; with `pin`, its buttons too.
        function entry(m, pin) {
            const { title, lines } = describe(m);
            const part = Object.assign(document.createElement('div'), { className: 'tip-item' });
            part.append(Object.assign(document.createElement('strong'), { textContent: title }),
                ...lines.map(line => Object.assign(document.createElement('div'), { textContent: line })));
            if (collected(m)) part.append(Object.assign(document.createElement('div'), { className: 'done', textContent: m.k === 'objective' ? 'Done.' : m.k === 'note' ? 'Read.' : 'Collected.' }));
            else if (current(m)) part.append(Object.assign(document.createElement('div'), { className: 'done', textContent: 'Your current step.' }));
            if (!pin) return part;
            // confirm: a label for a second click the action waits for (it disarms after 4 s).
            const button = (label, run, confirm) => {
                const b = document.createElement('button');
                b.type = 'button';
                b.className = 'btn small';
                b.textContent = label;
                let armed = null;
                b.addEventListener('click', () => {
                    if (confirm && !armed) {
                        b.textContent = confirm;
                        b.classList.add('armed');
                        armed = setTimeout(() => { armed = null; b.textContent = label; b.classList.remove('armed'); }, 4000);
                        return;
                    }
                    clearTimeout(armed);
                    hideTip();
                    run();
                });
                return b;
            };
            const buttons = [
                ...(collectable(m) ? [button(collected(m) ? 'not collected' : 'mark collected', () => onCollect(m, !collected(m)))] : []),
                ...actions(m).map(({ label, run, confirm }) => button(label, run, confirm)),
            ];
            if (buttons.length) {
                const row = Object.assign(document.createElement('div'), { className: 'tip-actions' });
                row.append(...buttons);
                part.append(row);
            }
            return part;
        }

        function showTip(button, pin) {
            const here = nearby(shown[button.dataset.i]);
            tip.replaceChildren(
                ...(here.length > 1 ? [Object.assign(document.createElement('div'), { className: 'tip-count', textContent: `${here.length} items here` })] : []),
                ...here.map(m => entry(m, pin)));
            pinned = pin;
            tip.classList.toggle('pinned', pin);
            tip.hidden = false;
            const v = view.getBoundingClientRect(), r = button.getBoundingClientRect();
            const left = Math.min(r.left - v.left + r.width / 2 + 10, v.width - tip.offsetWidth - 6);
            const top = r.top - v.top + r.height / 2 + 10;
            tip.style.left = `${Math.max(6, left)}px`;
            tip.style.top = `${Math.max(6, top + tip.offsetHeight > v.height - 6 ? top - tip.offsetHeight - 20 : top)}px`;
        }
        function hideTip() {
            tip.hidden = true;
            pinned = false;
        }
        const isMarker = (target) => target.dataset?.i !== undefined && target.parentNode === layer;

        layer.addEventListener('pointerover', (e) => { if (isMarker(e.target) && e.pointerType === 'mouse' && !pinned) showTip(e.target, false); });
        layer.addEventListener('pointerout', (e) => { if (isMarker(e.target) && e.pointerType === 'mouse' && !pinned) hideTip(); });
        layer.addEventListener('focusin', (e) => { if (isMarker(e.target) && !pinned) showTip(e.target, false); });
        layer.addEventListener('focusout', () => { if (!pinned) hideTip(); });
        layer.addEventListener('click', (e) => { if (isMarker(e.target)) showTip(e.target, true); });
        // A click on the map itself dismisses a pinned tooltip.
        view.addEventListener('click', (e) => { if (!isMarker(e.target) && !e.target.closest('.map-tip, .map-zoom')) hideTip(); });

        // Drag to pan, two fingers to pinch. A press that moves less than 4 px stays a click.
        const pointers = new Map();
        let pinch = null, moved = false;
        view.addEventListener('pointerdown', (e) => {
            touched = Date.now();
            if (e.target.closest('.map-zoom, .map-tip') || !floor) return;
            pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
            moved = false;
            if (pointers.size === 2) {
                const [a, b] = [...pointers.values()];
                pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) };
            }
        });
        view.addEventListener('pointermove', (e) => {
            const p = pointers.get(e.pointerId);
            if (!p) return;
            const dx = e.clientX - p.x, dy = e.clientY - p.y;
            if (!moved && Math.hypot(dx, dy) < 4) return;
            if (!moved) { moved = true; view.setPointerCapture(e.pointerId); hideTip(); }
            p.x = e.clientX;
            p.y = e.clientY;
            if (pointers.size === 2 && pinch) {
                const [a, b] = [...pointers.values()];
                const d = Math.hypot(a.x - b.x, a.y - b.y);
                const r = view.getBoundingClientRect();
                zoomBy(d / pinch.d, (a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top);
                pinch.d = d;
            } else if (pointers.size === 1) {
                if (locked) setLocked(false, true); // dragging means looking elsewhere
                x += dx;
                y += dy;
                clamp();
                apply();
            }
        });
        const release = (e) => {
            pointers.delete(e.pointerId);
            if (pointers.size < 2) pinch = null;
        };
        view.addEventListener('pointerup', release);
        view.addEventListener('pointercancel', release);
        // The click that ends a drag must not open a tooltip.
        view.addEventListener('click', (e) => { if (moved) { e.stopPropagation(); moved = false; } }, true);
        view.addEventListener('wheel', (e) => {
            if (!floor || e.target.closest('.map-tip')) return; // the wheel scrolls a long tooltip
            e.preventDefault();
            touched = Date.now();
            const r = view.getBoundingClientRect();
            zoomBy(Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top);
        }, { passive: false });
        view.addEventListener('dblclick', (e) => {
            if (isMarker(e.target)) return;
            const r = view.getBoundingClientRect();
            zoomBy(2, e.clientX - r.left, e.clientY - r.top);
        });
        view.addEventListener('keydown', (e) => {
            if (e.key === '+' || e.key === '=') { touched = Date.now(); zoomBy(1.6); }
            else if (e.key === '-') { touched = Date.now(); zoomBy(1 / 1.6); }
            else if (e.key === 'Escape') hideTip();
            else if ((e.key === 'c' || e.key === 'C') && isMarker(e.target) && collectable(shown[e.target.dataset.i])) {
                const m = shown[e.target.dataset.i];
                hideTip();
                onCollect(m, !collected(m));
            } else return;
            e.preventDefault();
        });
        // A hidden tab gives the view no size; refitting to that would lose the zoom.
        new ResizeObserver(() => {
            if (!floor || !view.clientWidth || !view.clientHeight) return;
            minScale = Math.min(view.clientWidth / floor.w, view.clientHeight / floor.h);
            zoomBy(1);
        }).observe(view);

        // p: { u, v, yaw, elsewhere } on the shown floor's image, or null to hide the arrow.
        // elsewhere: the player is on another floor than the one shown.
        function setPlayer(p) {
            playerAt = p;
            player.hidden = !p;
            lockButton.hidden = !p || !!p.elsewhere;
            if (!p) return;
            player.style.left = `${p.u * 100}%`;
            player.style.top = `${p.v * 100}%`;
            player.style.setProperty('--yaw', `${p.yaw}deg`);
            player.classList.toggle('elsewhere', !!p.elsewhere);
            if (locked && !p.elsewhere) centerOn(p.u, p.v);
        }

        function centerOn(u, v) {
            if (!floor) return;
            x = view.clientWidth / 2 - u * floor.w * scale;
            y = view.clientHeight / 2 - v * floor.h * scale;
            clamp();
            apply();
        }

        // Brings image point u, v back to the middle when it nears the edge of the view, unless the
        // user moved or zoomed the map in the last few seconds. The center lock does it always.
        function follow(u, v) {
            if (!floor || locked || Date.now() - touched < 4000) return;
            const px = x + u * floor.w * scale, py = y + v * floor.h * scale;
            const mx = view.clientWidth * 0.2, my = view.clientHeight * 0.2;
            if (px >= mx && px <= view.clientWidth - mx && py >= my && py <= view.clientHeight - my) return;
            centerOn(u, v);
        }

        // byUser: the button or a drag changed it, so the app hears about it.
        function setLocked(on, byUser = false) {
            locked = on;
            lockButton.setAttribute('aria-pressed', String(on));
            if (on && playerAt && !playerAt.elsewhere) centerOn(playerAt.u, playerAt.v);
            if (byUser && onLock) onLock(on);
        }

        return { show, fit, setPlayer, follow, setLocked };
    }

    // Where world point x, y lies on floor f's image, as fractions (u right, v down).
    function toFloor(f, x, y) {
        const [x0, y0, across] = f.world;
        return { u: (x - x0) / across, v: (y - y0) / (across * f.h / f.w) };
    }

    // The floor of `map` the game shows at world point x, y, z: of the floor boxes around it the
    // one with the highest bottom (as the map data places markers), else the level's own map.
    function floorAt(map, x, y, z) {
        let best = map.start, bottom = -Infinity;
        map.floors.forEach((f, i) => {
            for (const [x0, y0, z0, x1, y1, z1] of f.boxes) {
                if (x >= x0 && x <= x1 && y >= y0 && y <= y1 && z >= z0 && z <= z1 && z0 > bottom) {
                    best = i;
                    bottom = z0;
                }
            }
        });
        return best;
    }

    // A quest target's progress from the quests' state ({ id: { state, stage, history } }, as a
    // save or the live game has them): 'done' once every quest it belongs to is completed or
    // failed, or went through the target's stages and moved on; 'current' while one of them is
    // active on one of its stages; null otherwise, or when a quest's state is unknown (not
    // started). parts: the marker's q, [[quest id, stages]].
    function targetProgress(parts, quests) {
        let done = true, current = false;
        for (const [id, stages] of parts) {
            const q = quests[id];
            if (!q) return null;
            if (q.state === 'Active' && stages.includes(q.stage)) current = true;
            const finished = q.state === 'Completed' || q.state === 'Failed';
            const passed = stages.some(s => q.history.includes(s)) && !stages.includes(q.stage);
            if (!finished && !passed) done = false;
        }
        return done ? 'done' : current ? 'current' : null;
    }

    return { KINDS, create, toFloor, floorAt, targetProgress };
})();

if (typeof module !== 'undefined') module.exports = Auto9Map;
