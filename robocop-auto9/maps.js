// Map viewer for the missions page: one floor image of a level with item and quest markers,
// zoom (wheel, buttons, pinch, double click) and pan (drag). Knows nothing about the app; app.js
// says what to show. Marker positions are fractions of the image (u right, v down), see
// publish_site.py in the planner repo.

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
        ['weapon', 'weapons', false],
        ['evidence', 'evidence', false],
        ['battery', 'batteries', false],
        ['ammo', 'ammo', false],
        ['other', 'other loot', false],
    ];
    const MAX_ZOOM = 8; // times the fitted size

    // view: the clipping element; it gets the image, marker layer, zoom buttons and tooltip.
    // describe(marker) -> { title, lines[] } for the tooltip.
    function create(view, describe) {
        const inner = document.createElement('div');
        inner.className = 'map-inner';
        const img = document.createElement('img');
        img.alt = '';
        img.draggable = false;
        const layer = document.createElement('div');
        layer.className = 'map-markers';
        inner.append(img, layer);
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
        view.append(inner, zoom, tip);

        let floor = null; // { image, w, h, markers }
        let shown = [];   // markers on screen
        let scale = 1, x = 0, y = 0, minScale = 1;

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

        // Zooms by `factor` keeping the point (px, py) of the view in place.
        function zoomBy(factor, px = view.clientWidth / 2, py = view.clientHeight / 2) {
            if (!floor) return;
            const next = Math.min(minScale * MAX_ZOOM, Math.max(minScale, scale * factor));
            x = px - (px - x) * (next / scale);
            y = py - (py - y) * (next / scale);
            scale = next;
            clamp();
            apply();
        }

        // Shows `f` with the markers whose kind is in `kinds`; keeps the zoom when only the
        // filter changes (same floor).
        function show(f, kinds) {
            const same = f === floor;
            floor = f;
            hideTip();
            if (!same) {
                img.src = f.image;
                img.width = f.w;
                img.height = f.h;
                inner.style.width = `${f.w}px`;
                inner.style.height = `${f.h}px`;
            }
            shown = f.markers.filter(m => kinds.has(m.k));
            layer.replaceChildren(...shown.map((m, i) => {
                const b = document.createElement('button');
                b.type = 'button';
                b.className = `mk mk-${m.k}${m.h ? ' later' : ''}`;
                b.style.left = `${m.u * 100}%`;
                b.style.top = `${m.v * 100}%`;
                b.dataset.i = i;
                b.setAttribute('aria-label', describe(m).title);
                return b;
            }));
            if (!same) fit();
        }

        function showTip(button) {
            const m = shown[button.dataset.i];
            const { title, lines } = describe(m);
            const t = document.createElement('strong');
            t.textContent = title;
            tip.replaceChildren(t, ...lines.map(line => Object.assign(document.createElement('div'), { textContent: line })));
            tip.hidden = false;
            const v = view.getBoundingClientRect(), r = button.getBoundingClientRect();
            const left = Math.min(r.left - v.left + r.width / 2 + 10, v.width - tip.offsetWidth - 6);
            const top = r.top - v.top + r.height / 2 + 10;
            tip.style.left = `${Math.max(6, left)}px`;
            tip.style.top = `${top + tip.offsetHeight > v.height - 6 ? top - tip.offsetHeight - 20 : top}px`;
        }
        function hideTip() { tip.hidden = true; }

        layer.addEventListener('pointerover', (e) => { if (e.target.dataset.i !== undefined && e.pointerType === 'mouse') showTip(e.target); });
        layer.addEventListener('pointerout', (e) => { if (e.target.dataset.i !== undefined && e.pointerType === 'mouse') hideTip(); });
        layer.addEventListener('focusin', (e) => { if (e.target.dataset.i !== undefined) showTip(e.target); });
        layer.addEventListener('focusout', hideTip);
        layer.addEventListener('click', (e) => { if (e.target.dataset.i !== undefined) showTip(e.target); });

        // Drag to pan, two fingers to pinch. A press that moves less than 4 px stays a click.
        const pointers = new Map();
        let pinch = null, moved = false;
        view.addEventListener('pointerdown', (e) => {
            if (e.target.closest('.map-zoom') || !floor) return;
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
            if (!floor) return;
            e.preventDefault();
            const r = view.getBoundingClientRect();
            zoomBy(Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top);
        }, { passive: false });
        view.addEventListener('dblclick', (e) => {
            if (e.target.dataset.i !== undefined) return;
            const r = view.getBoundingClientRect();
            zoomBy(2, e.clientX - r.left, e.clientY - r.top);
        });
        view.addEventListener('keydown', (e) => {
            if (e.key === '+' || e.key === '=') zoomBy(1.6);
            else if (e.key === '-') zoomBy(1 / 1.6);
            else if (e.key === 'Escape') hideTip();
            else return;
            e.preventDefault();
        });
        new ResizeObserver(() => { if (floor) { minScale = Math.min(view.clientWidth / floor.w, view.clientHeight / floor.h); zoomBy(1); } }).observe(view);

        return { show, fit };
    }

    return { KINDS, create };
})();
