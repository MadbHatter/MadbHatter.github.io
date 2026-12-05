// Live map feed: reads live.json, which the Auto9Live UE4SS mod writes about four times a second
// while the game runs (see the mod for the format), from a folder the user picks once. Uses the
// File System Access API (Chrome, Edge); the folder handle is kept in IndexedDB, so a later visit
// needs at most one click to allow access again. Nothing leaves the computer.

const Auto9Live = (() => {
    const supported = typeof window !== 'undefined' && 'showDirectoryPicker' in window;
    const FRESH_MS = 3000; // a file older than this means the game isn't running (or is stuck)

    // The one stored folder handle, in IndexedDB (handles can't go into localStorage).
    function stored(write) {
        return new Promise((resolve, reject) => {
            const open = indexedDB.open('auto9-live', 1);
            open.onupgradeneeded = () => open.result.createObjectStore('handles');
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
                try {
                    const tx = open.result.transaction('handles', write === undefined ? 'readonly' : 'readwrite');
                    const store = tx.objectStore('handles');
                    const req = write === undefined ? store.get('folder') : store.put(write, 'folder');
                    req.onsuccess = () => resolve(req.result);
                    req.onerror = () => reject(req.error);
                } catch (err) {
                    reject(err); // e.g. a handle the browser can't store
                }
            };
        });
    }

    let folder = null, timer = null, lastModified = 0;
    let onData = () => {}, onStatus = () => {};

    async function poll() {
        try {
            const file = await (await folder.getFileHandle('live.json')).getFile();
            const fresh = Date.now() - file.lastModified < FRESH_MS;
            if (fresh && file.lastModified !== lastModified) {
                lastModified = file.lastModified;
                onData(JSON.parse(await file.text()));
            }
            onStatus(fresh ? 'live' : 'waiting', folder.name);
        } catch (err) {
            // Missing (game not started yet, or mid-replace) or half written: try again next time.
            if (err.name === 'NotFoundError' || err instanceof SyntaxError) onStatus('waiting', folder.name);
            else { stop(); onStatus('error', err.message); }
        }
    }

    function start(handle) {
        stop();
        folder = handle;
        lastModified = 0;
        timer = setInterval(poll, 500);
        poll();
    }

    function stop() {
        clearInterval(timer);
        timer = null;
    }

    return {
        supported,
        // Callbacks: data(live.json contents) on every new write; status('live' | 'waiting' | 'error' | 'off', detail).
        init(data, status) { onData = data; onStatus = status; },
        // Starts without asking if a folder was picked before and the browser still allows it.
        // Returns 'started', 'ask' (a folder is stored but needs a click to allow it) or 'none'.
        async restore() {
            if (!supported) return 'none';
            const handle = await stored().catch(() => null);
            if (!handle) return 'none';
            if (await handle.queryPermission({ mode: 'read' }) !== 'granted') return 'ask';
            start(handle);
            return 'started';
        },
        // From a click: asks again for the stored folder, else lets the user pick one. Remembering
        // the folder is best effort (some private windows refuse IndexedDB).
        async connect(pickNew = false) {
            let handle = pickNew ? null : await stored().catch(() => null);
            if (handle && await handle.requestPermission({ mode: 'read' }) !== 'granted') handle = null;
            if (!handle) {
                handle = await window.showDirectoryPicker({ id: 'auto9-live', mode: 'read' });
                await stored(handle).catch(() => {});
            }
            start(handle);
        },
        disconnect() {
            stop();
            onStatus('off');
        },
        get running() { return timer !== null; },
    };
})();
