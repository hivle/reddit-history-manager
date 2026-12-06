// Timers for app.js. Chrome slows down timers in background tabs (to about once a minute after
// a while), but not timers in a worker, so long jobs keep their pace when you switch tabs.
// Messages: { id, ms } starts a timer that answers with id; { clear: id } cancels it.
const timers = new Map();
self.onmessage = (e) => {
  const { id, ms, clear } = e.data;
  if (clear) { clearTimeout(timers.get(clear)); timers.delete(clear); return; }
  timers.set(id, setTimeout(() => { timers.delete(id); self.postMessage(id); }, ms));
};
