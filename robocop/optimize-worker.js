// Runs the optimizer off the page's main thread. HiGHS (highs.js 1.16.0, MIT, see
// vendor/HIGHS-LICENSE) is loaded once per worker on the first job.
// The page's "?v=" version (see index.html) is passed on, so updates aren't mixed with cached files.
importScripts(`sim.js${self.location.search}`, `optimize.js${self.location.search}`, 'vendor/highs.js');

const highsReady = Module({ locateFile: (file) => `vendor/${file}` });

onmessage = async (e) => {
    const { board, chips, options } = e.data;
    try {
        const highs = await highsReady;
        postMessage({ result: Auto9Optimize.optimize(highs, board, chips, options) });
    } catch (err) {
        postMessage({ error: err && err.message ? err.message : String(err) });
    }
};
