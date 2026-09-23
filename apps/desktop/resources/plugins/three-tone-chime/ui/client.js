var ac = null;
var lastRunId = null;

function audioCtor() {
  var g = (typeof globalThis !== 'undefined' ? globalThis : window);
  return g.AudioContext || g.webkitAudioContext;
}

function playNow() {
  if (!ac || ac.state !== 'running') return;
  try {
    var t0 = ac.currentTime + 0.02;
    [523.25, 659.25, 783.99].forEach(function (freq, i) { // C5 E5 G5
      var t = t0 + i * 0.15;
      var osc = ac.createOscillator();
      var gain = ac.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.35, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
      osc.connect(gain);
      gain.connect(ac.destination);
      osc.start(t);
      osc.stop(t + 0.32);
    });
  } catch (e) {}
}

function ensureContext() {
  if (ac) return ac;
  var AC = audioCtor();
  if (!AC) return null;
  try {
    ac = new AC();
  } catch (e) { return null; }
  return ac;
}

function playChime() {
  var ctx = ensureContext();
  if (!ctx) return;
  if (ctx.state === 'running') { playNow(); return; }
  ctx.resume().then(function () {
    if (ctx.state === 'running') playNow();
  }).catch(function () {});
}

return {
  inject: ['slots'],
  apply: function (ctx) {
    var unsub = null;
    var g = (typeof globalThis !== 'undefined' ? globalThis : window);
    var api = (g && g.api) || {};
    if (typeof api.onAgentLog === 'function') {
      unsub = api.onAgentLog(function (event) {
        if (!event) return;
        if (event.kind === 'done' && event.runId && event.runId !== lastRunId) {
          lastRunId = event.runId;
          playChime();
        }
      });
    }
    ctx.slots.register({
      name: 'conversation.session.header',
      id: 'three-tone-chime',
      order: 100
    }, function Chime() { return null; });
    return function () {
      if (typeof unsub === 'function') { try { unsub(); } catch (e) {} }
    };
  }
};