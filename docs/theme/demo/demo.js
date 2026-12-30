const demo = document.querySelector('figure.demo');
const video = demo.querySelector('video');
const cues = JSON.parse(demo.dataset.cues);
const pause = demo.querySelector('.pause');
const tag = demo.querySelector('.tag');
const still = matchMedia('(prefers-reduced-motion: reduce)');

const NAMES = {
  play: 'Play',
  run: 'Run',
  check: 'Check',
  stop: 'Stop',
  held: 'Stop',
  fix: 'Fix',
  proof: 'Proof',
};
const TAGS = { held: 'stopped by the agent', fix: 'the agent is fixing it' };
const SHORTEST_PRESS = 0.35;

let shown = '';

function cueAt(time) {
  return cues.steps.findLast((cue) => time >= cue.at) ?? cues.steps[0];
}

function show() {
  if (video.seeking) {
    return;
  }
  const time = video.currentTime;
  const { step } = cueAt(time);
  for (const key of demo.querySelectorAll('kbd')) {
    const down = cues.keys.some(
      (press) =>
        press.key === key.dataset.key &&
        time >= press.at &&
        time < Math.max(press.end, press.at + SHORTEST_PRESS),
    );
    key.classList.toggle('down', down);
  }
  demo.classList.toggle(
    'pressing',
    demo.querySelector('kbd.down') !== null && step !== 'held' && step !== 'fix',
  );
  if (step === shown) {
    return;
  }
  shown = step;
  demo.dataset.show = step;
  tag.textContent = TAGS[step] ?? 'the agent is playing';
  for (const beat of demo.querySelectorAll('.beat')) {
    beat.classList.toggle('on', beat.dataset.beat === NAMES[step]);
  }
  for (const button of demo.querySelectorAll('button[data-step]')) {
    button.setAttribute('aria-pressed', String(button.dataset.step === NAMES[step]));
  }
}

function follow() {
  show();
  if (!video.paused) {
    requestAnimationFrame(follow);
  }
}

function load() {
  if (video.src === '') {
    video.preload = 'auto';
    video.src = video.dataset.src;
  }
}

function start() {
  load();
  video.play().catch(() => {
    pause.textContent = 'Resume';
  });
}

video.addEventListener('play', () => {
  demo.classList.remove('paused');
  pause.textContent = 'Pause';
  follow();
});
video.addEventListener('pause', () => {
  demo.classList.add('paused');
  pause.textContent = 'Resume';
});
video.addEventListener('seeked', show);

pause.addEventListener('click', () => (video.paused ? start() : video.pause()));

for (const button of demo.querySelectorAll('button[data-step]')) {
  button.addEventListener('click', () => {
    const cue = cues.steps.find(({ step }) => NAMES[step] === button.dataset.step);
    const from = cue.step === 'stop' ? cues.steps.find(({ step }) => step === 'held') : cue;
    const seek = () => {
      video.currentTime = (from.seek ?? from.at) + (still.matches ? 0.9 : 0.01);
    };
    load();
    if (video.readyState > 0) {
      seek();
    } else {
      video.addEventListener('loadedmetadata', seek, { once: true });
    }
  });
}

function begin() {
  if (still.matches) {
    return;
  }
  pause.hidden = false;
  start();
}

if (document.readyState === 'complete') {
  begin();
} else {
  addEventListener('load', begin, { once: true });
}
still.addEventListener('change', () => (still.matches ? video.pause() : begin()));
