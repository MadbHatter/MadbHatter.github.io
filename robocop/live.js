// Live map feed: reads live.json, which the Auto9Live UE4SS mod writes about four times a second
// while the game runs (see the mod for the format). Two ways in, both reading the file again on
// every poll; nothing leaves the computer:
// - folder (Chrome, Edge): the File System Access API on the Auto9Live folder. The handle is kept
//   in IndexedDB, so a later visit needs at most one click to allow access again.
// - file (Firefox, and any browser without it): live.json picked with a file input. Firefox reads
//   a picked file's current contents on every read (only its size and date stay as picked), even
//   after the mod replaces it. The pick lasts until the page is closed.
// The game counts as running while the file's write counter (seq) keeps changing.
// In folder mode the page can also write command.json, which the mod runs in the game once
// (e.g. collecting an item) and answers in live.json.

const Auto9Live = (() => {
    const folderAccess = typeof window !== 'undefined' && 'showDirectoryPicker' in window;
    const FRESH_MS = 3000; // no new write for this long: the game isn't running (or is stuck)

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

    let read = null, label = '', timer = null;
    let folder = null; // folder mode's handle, for writing commands to the mod
    let lastSeq, lastChange = 0;
    let onData = () => {}, onStatus = () => {};

    async function poll() {
        // A read still running when the feed stops (or restarts) must not report afterwards.
        const run = timer;
        let data;
        try {
            data = JSON.parse(await read());
        } catch (err) {
            if (timer !== run) return;
            // Only a withdrawn permission ends the feed. Anything else is the file being replaced
            // by the mod right then (missing; locked: Chrome aborts the read, or calls it a
            // SecurityError, "certain files are unsafe..."; half written) or not there yet: try
            // again next time.
            if (err.name === 'NotAllowedError') {
                stop();
                onStatus('error', err.message);
                return;
            }
        }
        if (timer !== run) return;
        // The first read only learns the counter: a file left from an earlier session isn't live.
        if (data && lastSeq !== undefined && data.seq !== lastSeq) {
            lastChange = Date.now();
            onData(data);
        }
        if (data) lastSeq = data.seq;
        onStatus(Date.now() - lastChange < FRESH_MS ? 'live' : 'waiting', label);
    }

    function start(reader, name, handle = null) {
        stop();
        read = reader;
        folder = handle;
        label = name;
        lastSeq = undefined;
        lastChange = 0;
        timer = setInterval(poll, 500);
        poll();
    }

    function stop() {
        clearInterval(timer);
        timer = null;
    }

    const folderReader = (handle) => async () => (await (await handle.getFileHandle('live.json')).getFile()).text();

    return {
        // 'folder' or 'file': how this browser connects (see above).
        mode: folderAccess ? 'folder' : 'file',
        // Callbacks: data(live.json contents) on every new write; status('live' | 'waiting' | 'error' | 'off', detail).
        init(data, status) { onData = data; onStatus = status; },
        // Starts without asking if a folder was picked before and the browser still allows it.
        // Returns 'started', 'ask' (a folder is stored but needs a click to allow it) or 'none'.
        async restore() {
            if (!folderAccess) return 'none';
            const handle = await stored().catch(() => null);
            if (!handle) return 'none';
            if (await handle.queryPermission({ mode: 'read' }) !== 'granted') return 'ask';
            start(folderReader(handle), handle.name, handle);
            return 'started';
        },
        // Folder mode, from a click: asks again for the stored folder, else lets the user pick one.
        // Remembering the folder is best effort (some private windows refuse IndexedDB).
        async connect(pickNew = false) {
            let handle = pickNew ? null : await stored().catch(() => null);
            if (handle && await handle.requestPermission({ mode: 'read' }) !== 'granted') handle = null;
            if (!handle) {
                handle = await window.showDirectoryPicker({ id: 'auto9-live', mode: 'read' });
                await stored(handle).catch(() => {});
            }
            start(folderReader(handle), handle.name, handle);
        },
        // File mode: live.json as picked with a file input.
        connectFile(file) {
            start(() => file.text(), file.name);
        },
        disconnect() {
            stop();
            onStatus('off');
        },
        // Commands to the mod (folder mode only: Firefox can't write to a picked file).
        get canSend() { return timer !== null && folder !== null; },
        // From a click: lets the page write to the folder (the browser asks once).
        async allowWrite() {
            if (await folder.queryPermission({ mode: 'readwrite' }) === 'granted') return true;
            return await folder.requestPermission({ mode: 'readwrite' }) === 'granted';
        },
        // Writes command.json for the mod, which runs it once and answers in live.json's
        // "command" with the same id. Returns that id. A write that collides with the mod's own
        // file work (Chrome: SecurityError and the like) is tried again a few times.
        async send(command) {
            const id = Date.now();
            for (let attempt = 1; ; attempt++) {
                try {
                    const writable = await (await folder.getFileHandle('command.json', { create: true })).createWritable();
                    await writable.write(JSON.stringify({ id, ...command }));
                    await writable.close();
                    return id;
                } catch (err) {
                    if (err.name === 'NotAllowedError' || attempt === 5) throw err;
                    await new Promise(resolve => setTimeout(resolve, 150));
                }
            }
        },
        get running() { return timer !== null; },
    };
})();
