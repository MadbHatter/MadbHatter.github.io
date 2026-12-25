// Runs the solver off the page's main thread, so typing stays smooth while clouds are drawn.
// The page's "?v=" version (see index.html) is passed on, so updates aren't mixed with cached files.
importScripts(`geo.js${self.location.search}`, `solver.js${self.location.search}`);

onmessage = (e) => {
    const { id, model, options } = e.data;
    try {
        postMessage({ id, result: IronSolver.solve(model, options) });
    } catch (err) {
        postMessage({ id, error: err && err.message ? err.message : String(err) });
    }
};
