'use strict';

// Shalba's own songs. Each one is a short original loop played by the browser.
// notes: semitones from A3, one per beat; null is a rest.
const Music = (() => {
  const SONGS = {
    sunrise: { title: 'Sunrise Drive', beat: .26, wave: 'triangle', notes: [3, 7, 10, 15, 14, 10, 7, 10, 5, 8, 12, 17, 15, 12, 8, 12] },
    midnight: { title: 'Midnight Chill', beat: .48, wave: 'sine', notes: [0, 7, 12, 10, null, 7, 3, 5, -4, 3, 8, 7, null, 3, 0, null] },
    accra: { title: 'Accra Bounce', beat: .2, wave: 'square', notes: [3, null, 3, 10, null, 7, 8, null, 5, null, 5, 12, 10, null, 7, 5] },
    ocean: { title: 'Blue Ocean', beat: .6, wave: 'sine', notes: [-5, 2, 7, 11, 9, 7, 2, 4] },
    party: { title: 'Party Lights', beat: .17, wave: 'sawtooth', notes: [0, 12, 7, 12, 3, 15, 10, 15, 5, 17, 12, 17, 7, 19, 14, 10] },
    lullaby: { title: 'Silver Lullaby', beat: .55, wave: 'triangle', notes: [7, 7, 10, null, 7, 7, 10, null, 7, 10, 15, 14, 12, 12, 10, null] },
  };
  let context = null;
  let timer = null;

  function stop() {
    clearInterval(timer);
    timer = null;
    context?.close().catch(() => {});
    context = null;
  }

  function play(id, volume = .12) {
    stop();
    const song = SONGS[id];
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!song || !Context) return;
    context = new Context();
    context.resume().catch(() => {});
    let step = 0;
    let next = context.currentTime + .05;
    const tone = (semitones, at, length, wave, level) => {
      const osc = context.createOscillator();
      const gain = context.createGain();
      osc.type = wave;
      osc.frequency.value = 220 * 2 ** (semitones / 12);
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(level, at + .02);
      gain.gain.exponentialRampToValueAtTime(.001, at + length);
      osc.connect(gain).connect(context.destination);
      osc.start(at);
      osc.stop(at + length);
    };
    const harsh = song.wave === 'square' || song.wave === 'sawtooth';
    const schedule = () => {
      while (next < context.currentTime + .3) {
        const note = song.notes[step % song.notes.length];
        if (note !== null) tone(note, next, song.beat * 1.6, song.wave, harsh ? volume * .4 : volume);
        if (step % 4 === 0) tone((song.notes[step % song.notes.length] ?? 0) - 24, next, song.beat * 3.5, 'sine', volume * 1.3);
        next += song.beat;
        step++;
      }
    };
    schedule();
    timer = setInterval(schedule, 100);
  }

  return { list: Object.entries(SONGS).map(([id, song]) => [id, song.title]), title: (id) => SONGS[id]?.title || '', play, stop };
})();
