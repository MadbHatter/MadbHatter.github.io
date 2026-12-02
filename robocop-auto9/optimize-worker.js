// Runs the optimizer off the page's main thread and reports every better layout it finds.
importScripts('sim.js', 'optimize.js');

onmessage = (e) => {
    const { board, chips, options } = e.data;
    const result = Auto9Optimize.optimize(board, chips, {
        ...options,
        onImprove: (r) => postMessage({ type: 'progress', result: r }),
    });
    postMessage({ type: 'done', result });
};
