// 桌角声音盒（纯前端，0 后端介入）
// - 默认内置 3 条纯 Web Audio 无缝立体声自然音轨：窗边雨声 / 远海潮声 / 夜灯微风
// - 支持通过 /sounds/tracks.json 替换为本地真实 .mp3 / .ogg / .wav 或追加新音轨
// - 联动 /api/weather/current 与窗景时段（data-tod）：下雨时柔和提示，永不自动出声
// - 静音或暂停时彻底 suspend AudioContext，几乎零 CPU/内存占用

const STORAGE_KEY = 'yuebai-soundbox-v1';
const WEATHER_REFRESH_MS = 20 * 60 * 1000;

const ICONS = {
  speaker: `<svg viewBox="0 0 24 24">
    <path d="M4.8 9.6 L8.6 9.6 L13.4 5.8 C13.8 8.8, 13.8 15.2, 13.4 18.2 L8.6 14.4 L4.8 14.4 C4.5 12.8, 4.5 11.2, 4.8 9.6 Z"/>
    <path class="sb-wave-1" d="M16.4 9.2 C17.6 10.6, 17.6 13.4, 16.4 14.8"/>
    <path class="sb-wave-2" d="M19.0 6.8 C21.0 9.6, 21.0 14.4, 19.0 17.2"/>
  </svg>`,
  rain: `<svg viewBox="0 0 24 24">
    <path d="M6.2 13.6 C4.4 13.4, 3.8 11.4, 4.9 10.1 C5.5 9.3, 6.4 9.1, 7.1 9.2 C7.8 6.8, 10.4 5.6, 12.9 6.3 C14.7 6.8, 15.9 8.2, 16.2 9.8 C18.1 9.8, 19.5 11.1, 19.3 12.8 C19.1 13.6, 18.3 13.8, 17.2 13.8 Z"/>
    <path d="M8.6 16.4 L7.8 19.2 M12.4 16.4 L11.6 19.6 M16.1 16.4 L15.3 19.1"/>
  </svg>`,
  sea: `<svg viewBox="0 0 24 24">
    <path d="M3.8 10.5 Q7.2 7.6 10.6 10.4 T17.4 10.3 Q19.2 9.4 20.4 10.2"/>
    <path d="M3.8 15.4 Q7.4 12.6 11.0 15.3 T18.0 15.2 Q19.4 14.5 20.4 15.1"/>
  </svg>`,
  warm: `<svg viewBox="0 0 24 24">
    <path d="M4.6 9.8 C8.8 9.6, 12.6 9.7, 15.6 9.5 C17.6 9.4, 18.8 8.3, 18.6 6.9 C18.4 5.7, 17.2 5.2, 16.1 5.6"/>
    <path d="M3.8 13.6 C9.2 13.5, 14.4 13.6, 18.4 13.5 C19.8 13.5, 20.6 14.5, 20.3 15.8 C20.0 16.9, 18.8 17.4, 17.7 17.0"/>
    <path d="M6.4 17.2 C9.6 17.1, 12.2 17.2, 14.4 17.1"/>
  </svg>`,
  cup: `<svg viewBox="0 0 24 24">
    <path d="M5.6 10.6 C5.8 14.8, 7.1 18.2, 10.8 18.3 C14.5 18.4, 15.8 15.1, 16.0 10.7 C13.2 10.4, 8.4 10.4, 5.6 10.6 Z"/>
    <path d="M16.0 11.8 C18.4 11.6, 19.2 13.1, 18.8 14.6 C18.4 15.9, 16.8 16.2, 15.5 15.8"/>
    <path d="M9.4 8.0 Q8.8 6.6 9.6 5.4 M12.6 7.9 Q13.2 6.5 12.4 5.3"/>
  </svg>`,
  book: `<svg viewBox="0 0 24 24">
    <path d="M4.6 6.8 C7.4 6.2, 10.1 6.6, 12.0 8.1 C13.9 6.6, 16.6 6.2, 19.4 6.8 L19.4 17.8 C16.6 17.2, 13.9 17.6, 12.0 19.0 C10.1 17.6, 7.4 17.2, 4.6 17.8 Z"/>
    <path d="M12.0 8.1 L12.0 19.0"/>
  </svg>`,
  note: `<svg viewBox="0 0 24 24">
    <path d="M10.2 17.2 L10.2 6.6 L18.2 5.2 L18.2 15.4"/>
    <circle cx="8.0" cy="17.4" r="2.2"/>
    <circle cx="16.0" cy="15.6" r="2.2"/>
  </svg>`,
  play: `<svg viewBox="0 0 12 12"><path d="M3 2.1 L10 6 L3 9.9 Z"/></svg>`,
  pause: `<svg viewBox="0 0 12 12"><rect x="2.6" y="2.2" width="2.5" height="7.6" rx=".7"/><rect x="6.9" y="2.2" width="2.5" height="7.6" rx=".7"/></svg>`,
};

const BUILTIN_TRACKS = [
  { id: 'rain', name: '窗边雨声', icon: 'rain', synth: 'rain', defaultVolume: 0.42 },
  { id: 'sea',  name: '远海潮声', icon: 'sea',  synth: 'sea',  defaultVolume: 0.28 },
  { id: 'warm', name: '夜灯微风', icon: 'warm', synth: 'warm', defaultVolume: 0.16 },
];

const TOD_MOOD = {
  morning: '窗景 · 晨光微露',
  day:     '窗景 · 午后暖茶',
  evening: '窗景 · 傍晚霞光',
  night:   '窗景 · 深夜台灯',
};

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function loadSavedVolumes() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    if (raw && typeof raw.volumes === 'object' && raw.volumes) return raw.volumes;
  } catch { /* ignore */ }
  return null;
}

function saveVolumes(volumes) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ volumes }));
  } catch { /* ignore */ }
}

/** 生成首尾等功率交叉淡化的无缝立体声噪声缓冲（粉红噪声 / 布朗噪声）。 */
function makeNoiseBuffer(ctx, kind, seconds = 6) {
  const sr = ctx.sampleRate;
  const len = Math.floor(sr * seconds);
  const fade = Math.min(Math.floor(sr * 0.35), Math.floor(len / 4));
  const buf = ctx.createBuffer(2, len, sr);

  for (let ch = 0; ch < 2; ch++) {
    const out = buf.getChannelData(ch);
    const raw = new Float32Array(len + fade);

    if (kind === 'pink') {
      // Paul Kellet 7 阶粉红噪声滤波器，高频柔和不刺耳
      let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
      for (let i = 0; i < raw.length; i++) {
        const w = Math.random() * 2 - 1;
        b0 = 0.99886 * b0 + w * 0.0555179;
        b1 = 0.99332 * b1 + w * 0.0750759;
        b2 = 0.96900 * b2 + w * 0.1538520;
        b3 = 0.86650 * b3 + w * 0.3104856;
        b4 = 0.55000 * b4 + w * 0.5329522;
        b5 = -0.7616 * b5 - w * 0.0168980;
        raw[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.055;
        b6 = w * 0.115926;
      }
    } else {
      // 温润布朗噪声（带泄漏积分防漂移）
      let last = 0;
      for (let i = 0; i < raw.length; i++) {
        const w = Math.random() * 2 - 1;
        last = (last + 0.024 * w) / 1.024;
        raw[i] = last * 2.8;
      }
    }

    // 首尾等功率交叉融合，消除 6 秒循环接缝
    for (let i = 0; i < len; i++) {
      if (i < fade) {
        const t = i / fade;
        const a = Math.sin(t * Math.PI * 0.5);
        const b = Math.cos(t * Math.PI * 0.5);
        out[i] = raw[i] * a + raw[len + i] * b;
      } else {
        out[i] = raw[i];
      }
    }
  }
  return buf;
}

/** 纯前端 Web Audio 声音引擎（按需创建，暂停即挂起）。 */
class AmbientEngine {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.buffers = {};
    this.fileCache = new Map();
    this.nodes = new Map(); // trackId -> { gain, stop() }
    this.loadingTracks = new Map();
    this.playing = false;
    this.dropTimer = null;
    this.rainVolume = 0;
    this.fadeOutTimer = null;
  }

  ensureContext() {
    if (this.ctx) return this.ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) throw new Error('当前环境不支持 Web Audio');
    const ctx = new AC();
    const master = ctx.createGain();
    master.gain.value = 0;
    master.connect(ctx.destination);
    this.ctx = ctx;
    this.master = master;
    this.buffers.pink = makeNoiseBuffer(ctx, 'pink', 6);
    this.buffers.brown = makeNoiseBuffer(ctx, 'brown', 6);
    return ctx;
  }

  perceptualGain(v) {
    const x = Math.max(0, Math.min(1, Number(v) || 0));
    return x <= 0.001 ? 0 : Math.pow(x, 1.55);
  }

  async ensureTrack(track) {
    if (this.nodes.has(track.id)) return this.nodes.get(track.id);
    if (this.loadingTracks.has(track.id)) return this.loadingTracks.get(track.id);

    const task = (async () => {
      const ctx = this.ensureContext();
      const trackGain = ctx.createGain();
      trackGain.gain.value = 0;
      trackGain.connect(this.master);

      if (track.src) {
        try {
          const buf = await this.loadAudioFile(ctx, track.src);
          if (!this.ctx) { trackGain.disconnect(); return null; }
          const src = ctx.createBufferSource();
          src.buffer = buf;
          src.loop = true;
          const level = ctx.createGain();
          level.gain.value = 0.72;
          src.connect(level);
          level.connect(trackGain);
          src.start();
          const entry = {
            gain: trackGain,
            stop: () => { try { src.stop(); src.disconnect(); } catch {} trackGain.disconnect(); },
          };
          this.nodes.set(track.id, entry);
          return entry;
        } catch {
          // 本地音频读取失败时，如匹配内置音轨则静默回退到合成音色
          if (!track.synth) {
            trackGain.disconnect();
            return null;
          }
        }
      }

      const entry = this.buildSynth(ctx, track.synth || 'warm', trackGain);
      this.nodes.set(track.id, entry);
      return entry;
    })();

    this.loadingTracks.set(track.id, task);
    try {
      return await task;
    } finally {
      this.loadingTracks.delete(track.id);
    }
  }

  async loadAudioFile(ctx, url) {
    if (this.fileCache.has(url)) return this.fileCache.get(url);
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const arr = await res.arrayBuffer();
    const decoded = await ctx.decodeAudioData(arr);
    this.fileCache.set(url, decoded);
    return decoded;
  }

  buildSynth(ctx, kind, outGain) {
    const disposers = [];
    const track = (node) => {
      disposers.push(() => {
        try { node.stop?.(); } catch {}
        try { node.disconnect(); } catch {}
      });
      return node;
    };

    if (kind === 'rain') {
      // 轻柔窗边细雨：清爽细腻的中高频雨幕 + 缓慢雨势微澜（配随机玻璃雨滴）
      const src = track(ctx.createBufferSource());
      src.buffer = this.buffers.pink;
      src.loop = true;

      const hp = track(ctx.createBiquadFilter());
      hp.type = 'highpass';
      hp.frequency.value = 380;

      const lp = track(ctx.createBiquadFilter());
      lp.type = 'lowpass';
      lp.frequency.value = 2350;
      lp.Q.value = 0.45;

      const bed = track(ctx.createGain());
      bed.gain.value = 0.46;

      const lfo = track(ctx.createOscillator());
      lfo.type = 'sine';
      lfo.frequency.value = 0.09;
      const lfoFreq = track(ctx.createGain());
      lfoFreq.gain.value = 220;
      lfo.connect(lfoFreq);
      lfoFreq.connect(lp.frequency);

      src.connect(hp);
      hp.connect(lp);
      lp.connect(bed);
      bed.connect(outGain);
      src.start();
      lfo.start();

      return {
        gain: outGain,
        stop: () => { disposers.forEach((fn) => fn()); outGain.disconnect(); },
      };
    }

    if (kind === 'sea') {
      // 远海潮声：明显的「涌上岸—白沫漫开—退回深海」两层结构，节奏鲜明不发闷
      // 层 1：深海浪体（低频厚涌）
      const bodySrc = track(ctx.createBufferSource());
      bodySrc.buffer = this.buffers.brown;
      bodySrc.loop = true;

      const bodyLp = track(ctx.createBiquadFilter());
      bodyLp.type = 'lowpass';
      bodyLp.frequency.value = 320;
      bodyLp.Q.value = 0.55;

      const bodyGain = track(ctx.createGain());
      bodyGain.gain.value = 0.28;

      // 层 2：浪尖碎沫（粉红噪声，只在浪头涌来时扫亮并抬起音量，退潮时压到很轻）
      const foamSrc = track(ctx.createBufferSource());
      foamSrc.buffer = this.buffers.pink;
      foamSrc.loop = true;

      const foamHp = track(ctx.createBiquadFilter());
      foamHp.type = 'highpass';
      foamHp.frequency.value = 280;

      const foamLp = track(ctx.createBiquadFilter());
      foamLp.type = 'lowpass';
      foamLp.frequency.value = 1150;
      foamLp.Q.value = 0.65;

      const foamGain = track(ctx.createGain());
      foamGain.gain.value = 0.26;

      // 主潮汐 LFO（~8.8 秒一波），制造清晰的涨落对比（保底正值防反相回弹）
      const wave1 = track(ctx.createOscillator());
      wave1.type = 'sine';
      wave1.frequency.value = 0.114;

      const w1BodyF = track(ctx.createGain()); w1BodyF.gain.value = 170;
      const w1BodyG = track(ctx.createGain()); w1BodyG.gain.value = 0.16;
      const w1FoamF = track(ctx.createGain()); w1FoamF.gain.value = 620;
      const w1FoamG = track(ctx.createGain()); w1FoamG.gain.value = 0.18;

      wave1.connect(w1BodyF); w1BodyF.connect(bodyLp.frequency);
      wave1.connect(w1BodyG); w1BodyG.connect(bodyGain.gain);
      wave1.connect(w1FoamF); w1FoamF.connect(foamLp.frequency);
      wave1.connect(w1FoamG); w1FoamG.connect(foamGain.gain);

      // 次潮汐 LFO（错频，让每一波浪有大小变化，不机械）
      const wave2 = track(ctx.createOscillator());
      wave2.type = 'sine';
      wave2.frequency.value = 0.047;
      const w2FoamF = track(ctx.createGain()); w2FoamF.gain.value = 240;
      const w2FoamG = track(ctx.createGain()); w2FoamG.gain.value = 0.06;
      wave2.connect(w2FoamF); w2FoamF.connect(foamLp.frequency);
      wave2.connect(w2FoamG); w2FoamG.connect(foamGain.gain);

      const mix = track(ctx.createGain());
      mix.gain.value = 1.0;

      bodySrc.connect(bodyLp); bodyLp.connect(bodyGain); bodyGain.connect(mix);
      foamSrc.connect(foamHp); foamHp.connect(foamLp); foamLp.connect(foamGain); foamGain.connect(mix);

      if (typeof ctx.createStereoPanner === 'function') {
        const pan = track(ctx.createStereoPanner());
        const panLfo = track(ctx.createOscillator());
        panLfo.type = 'sine';
        panLfo.frequency.value = 0.06;
        const panAmt = track(ctx.createGain());
        panAmt.gain.value = 0.26;
        panLfo.connect(panAmt);
        panAmt.connect(pan.pan);
        mix.connect(pan);
        pan.connect(outGain);
        panLfo.start();
      } else {
        mix.connect(outGain);
      }

      bodySrc.start();
      foamSrc.start();
      wave1.start();
      wave2.start();

      return {
        gain: outGain,
        stop: () => { disposers.forEach((fn) => fn()); outGain.disconnect(); },
      };
    }

    // 夜灯微风：轻盈的过窗气流 + 远处轻拂树影（共振带通扫频，与海浪低频彻底区分）
    const windSrc = track(ctx.createBufferSource());
    windSrc.buffer = this.buffers.pink;
    windSrc.loop = true;

    // 柔风气流主体（像风轻轻拂过窗缝的空灵中音）
    const airBp = track(ctx.createBiquadFilter());
    airBp.type = 'bandpass';
    airBp.frequency.value = 460;
    airBp.Q.value = 2.1;

    const airGain = track(ctx.createGain());
    airGain.gain.value = 0.42;

    // 细微树影沙沙声（只在微风拂起时飘出一点气息）
    const leafBp = track(ctx.createBiquadFilter());
    leafBp.type = 'bandpass';
    leafBp.frequency.value = 1280;
    leafBp.Q.value = 1.8;

    const leafGain = track(ctx.createGain());
    leafGain.gain.value = 0.13;

    // 屋里极轻的台灯暖空气底（托底用，很低不喧宾夺主）
    const roomSrc = track(ctx.createBufferSource());
    roomSrc.buffer = this.buffers.brown;
    roomSrc.loop = true;
    const roomLp = track(ctx.createBiquadFilter());
    roomLp.type = 'lowpass';
    roomLp.frequency.value = 180;
    const roomGain = track(ctx.createGain());
    roomGain.gain.value = 0.14;

    // 不规则轻风阵：两支慢 LFO 交错，做出自然飘忽的风感
    const gust1 = track(ctx.createOscillator());
    gust1.type = 'sine';
    gust1.frequency.value = 0.14;
    const g1Freq = track(ctx.createGain()); g1Freq.gain.value = 150;
    const g1Air = track(ctx.createGain());  g1Air.gain.value = 0.20;
    const g1Leaf = track(ctx.createGain()); g1Leaf.gain.value = 0.09;
    gust1.connect(g1Freq); g1Freq.connect(airBp.frequency);
    gust1.connect(g1Air);  g1Air.connect(airGain.gain);
    gust1.connect(g1Leaf); g1Leaf.connect(leafGain.gain);

    const gust2 = track(ctx.createOscillator());
    gust2.type = 'sine';
    gust2.frequency.value = 0.058;
    const g2Freq = track(ctx.createGain()); g2Freq.gain.value = 110;
    const g2Air = track(ctx.createGain());  g2Air.gain.value = 0.14;
    gust2.connect(g2Freq); g2Freq.connect(airBp.frequency);
    gust2.connect(g2Air);  g2Air.connect(airGain.gain);

    windSrc.connect(airBp);  airBp.connect(airGain);   airGain.connect(outGain);
    windSrc.connect(leafBp); leafBp.connect(leafGain); leafGain.connect(outGain);
    roomSrc.connect(roomLp); roomLp.connect(roomGain); roomGain.connect(outGain);

    windSrc.start();
    roomSrc.start();
    gust1.start();
    gust2.start();

    return {
      gain: outGain,
      stop: () => { disposers.forEach((fn) => fn()); outGain.disconnect(); },
    };
  }

  /** 窗边细雨点缀：极轻的随机玻璃雨滴微声，只在开启合成雨声时运行。 */
  syncDroplets(hasCustomRainSrc) {
    clearTimeout(this.dropTimer);
    this.dropTimer = null;
    if (!this.playing || hasCustomRainSrc || this.rainVolume <= 0.05 || !this.ctx) return;

    const schedule = () => {
      if (!this.playing || this.rainVolume <= 0.05 || !this.ctx || this.ctx.state !== 'running') return;
      this.spawnDroplet();
      const density = Math.max(0.25, this.rainVolume);
      const wait = (170 + Math.random() * 520) / (0.6 + density * 0.9);
      this.dropTimer = setTimeout(schedule, wait);
    };
    this.dropTimer = setTimeout(schedule, 220);
  }

  spawnDroplet() {
    const ctx = this.ctx;
    if (!ctx || !this.master || !this.buffers.pink) return;
    const now = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = this.buffers.pink;
    const offset = Math.random() * Math.max(0.1, this.buffers.pink.duration - 0.1);

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1050 + Math.random() * 1450;
    bp.Q.value = 3.2 + Math.random() * 2.5;

    const env = ctx.createGain();
    const peak = (0.025 + Math.random() * 0.045) * this.perceptualGain(this.rainVolume);
    const dur = 0.018 + Math.random() * 0.026;
    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(peak, now + 0.003);
    env.gain.exponentialRampToValueAtTime(0.0001, now + dur);

    src.connect(bp);
    if (typeof ctx.createStereoPanner === 'function') {
      const pan = ctx.createStereoPanner();
      pan.pan.value = (Math.random() * 2 - 1) * 0.72;
      bp.connect(pan);
      pan.connect(env);
    } else {
      bp.connect(env);
    }
    env.connect(this.master);
    src.start(now, offset, dur + 0.01);
  }

  async setTrackVolume(track, volume, hasCustomRainSrc) {
    if (track.id === 'rain') this.rainVolume = volume;
    if (!this.ctx) return;
    if (volume > 0.001) {
      const entry = await this.ensureTrack(track);
      if (entry) {
        const now = this.ctx.currentTime;
        entry.gain.gain.cancelScheduledValues(now);
        entry.gain.gain.setTargetAtTime(this.perceptualGain(volume), now, 0.06);
      }
    } else {
      const entry = this.nodes.get(track.id);
      if (entry) {
        const now = this.ctx.currentTime;
        entry.gain.gain.cancelScheduledValues(now);
        entry.gain.gain.setTargetAtTime(0, now, 0.05);
      }
    }
    if (track.id === 'rain') this.syncDroplets(hasCustomRainSrc);
  }

  async play(tracks, volumes) {
    clearTimeout(this.fadeOutTimer);
    const ctx = this.ensureContext();
    if (ctx.state === 'suspended') await ctx.resume();

    const rainTrack = tracks.find((t) => t.id === 'rain');
    this.rainVolume = volumes.rain ?? 0;

    for (const t of tracks) {
      const v = volumes[t.id] ?? 0;
      if (v > 0.001) {
        const entry = await this.ensureTrack(t);
        if (entry) {
          const now = ctx.currentTime;
          entry.gain.gain.cancelScheduledValues(now);
          entry.gain.gain.setValueAtTime(this.perceptualGain(v), now);
        }
      } else if (this.nodes.has(t.id)) {
        const entry = this.nodes.get(t.id);
        entry.gain.gain.setValueAtTime(0, ctx.currentTime);
      }
    }

    const now = ctx.currentTime;
    this.master.gain.cancelScheduledValues(now);
    this.master.gain.setValueAtTime(this.master.gain.value, now);
    this.master.gain.linearRampToValueAtTime(1, now + 0.38);
    this.playing = true;
    this.syncDroplets(Boolean(rainTrack?.src));
  }

  pause(fadeMs = 340) {
    this.playing = false;
    clearTimeout(this.dropTimer);
    this.dropTimer = null;
    clearTimeout(this.fadeOutTimer);
    if (!this.ctx || !this.master) return;

    const now = this.ctx.currentTime;
    const sec = Math.max(0.05, fadeMs / 1000);
    this.master.gain.cancelScheduledValues(now);
    this.master.gain.setValueAtTime(this.master.gain.value, now);
    this.master.gain.linearRampToValueAtTime(0, now + sec);

    this.fadeOutTimer = setTimeout(() => {
      if (!this.playing && this.ctx && this.ctx.state === 'running') {
        this.ctx.suspend().catch(() => {});
      }
    }, fadeMs + 60);
  }

  destroy() {
    clearTimeout(this.dropTimer);
    clearTimeout(this.fadeOutTimer);
    for (const entry of this.nodes.values()) entry.stop();
    this.nodes.clear();
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
      this.master = null;
    }
  }
}

export function mountSoundBox({ beforeEl = null } = {}) {
  const titleEl = document.querySelector('.title');
  if (!titleEl) return null;

  const engine = new AmbientEngine();
  let tracks = BUILTIN_TRACKS.map((t) => ({ ...t }));
  const saved = loadSavedVolumes();
  const volumes = {};
  for (const t of tracks) {
    volumes[t.id] = saved && Number.isFinite(Number(saved[t.id]))
      ? Math.max(0, Math.min(1, Number(saved[t.id])))
      : t.defaultVolume;
  }

  let open = false;
  let playing = false;
  let weather = null; // { fresh, city, text, temp, group, solar }
  let sleepMinutes = 0;
  let sleepEndAt = 0;
  let sleepTick = null;
  let manifestLoaded = false;

  // 1. 顶栏手绘小音量图标
  const btn = document.createElement('button');
  btn.className = 'sb-btn';
  btn.id = 'soundBoxBtn';
  btn.type = 'button';
  btn.setAttribute('aria-label', '桌角声音盒');
  btn.title = '桌角声音盒（窗边环境音）';
  btn.innerHTML = `${ICONS.speaker}<span class="sb-rain-dot" hidden></span>`;
  const rainDot = btn.querySelector('.sb-rain-dot');

  if (beforeEl && beforeEl.parentNode === titleEl) {
    titleEl.insertBefore(btn, beforeEl);
  } else {
    titleEl.appendChild(btn);
  }

  // 2. 悬浮小卡片（挂在 body，不遮挡拖动逻辑也不被 overflow 裁剪）
  const pop = document.createElement('div');
  pop.className = 'sb-pop';
  pop.id = 'soundBoxPop';
  pop.hidden = true;
  document.body.appendChild(pop);

  const isRainingNow = () => weather?.fresh && (weather.group === 'rain' || weather.group === 'storm');
  const rainHasCustomSrc = () => Boolean(tracks.find((t) => t.id === 'rain')?.src);

  function updateBtnVisual() {
    btn.classList.toggle('is-playing', playing);
    btn.classList.toggle('is-open', open);
    const raining = isRainingNow();
    rainDot.hidden = !raining;
    if (playing) {
      btn.title = '桌角声音盒 · 播放中（中键可快速静音）';
    } else if (raining) {
      btn.title = `桌角声音盒 · 外面正在下${weather.text || '雨'}，点开可听窗边雨声`;
    } else {
      btn.title = '桌角声音盒（窗边环境音）';
    }
  }

  function currentSceneText() {
    if (weather?.fresh) {
      const parts = [];
      if (weather.city) parts.push(weather.city);
      if (weather.text) parts.push(weather.text);
      if (Number.isFinite(weather.temp)) parts.push(`${weather.temp}°C`);
      const head = parts.join(' ');
      const tail = weather.solar ? ` · ${weather.solar}` : '';
      return `窗外 · ${head}${tail}`;
    }
    const tod = document.documentElement.dataset.tod || 'day';
    const base = TOD_MOOD[tod] || TOD_MOOD.day;
    return weather?.solar ? `${base} · ${weather.solar}` : base;
  }

  function formatLeft(ms) {
    const s = Math.max(0, Math.ceil(ms / 1000));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function ensureNonZeroMix(preferRain = false) {
    const total = tracks.reduce((sum, t) => sum + (volumes[t.id] ?? 0), 0);
    if (total > 0.02) return;
    if (preferRain || isRainingNow()) {
      volumes.rain = 0.48;
      if (volumes.warm !== undefined) volumes.warm = 0.12;
    } else {
      if (volumes.sea !== undefined) volumes.sea = 0.34;
      if (volumes.warm !== undefined) volumes.warm = 0.22;
      if (tracks[0] && (volumes[tracks[0].id] ?? 0) <= 0.01) volumes[tracks[0].id] = 0.35;
    }
    saveVolumes(volumes);
  }

  async function startPlayback(preferRain = false) {
    ensureNonZeroMix(preferRain);
    playing = true;
    await engine.play(tracks, volumes);
    updateBtnVisual();
    renderPop();
  }

  function stopPlayback(fadeMs = 340) {
    playing = false;
    clearSleepTimer(false);
    engine.pause(fadeMs);
    updateBtnVisual();
    renderPop();
  }

  function clearSleepTimer(rerender = true) {
    sleepMinutes = 0;
    sleepEndAt = 0;
    clearInterval(sleepTick);
    sleepTick = null;
    if (rerender && open) renderPop();
  }

  async function setSleepTimer(mins) {
    clearSleepTimer(false);
    if (!mins) {
      renderPop();
      return;
    }
    sleepMinutes = mins;
    sleepEndAt = Date.now() + mins * 60 * 1000;
    if (!playing) {
      await startPlayback(false);
    } else {
      renderPop();
    }
    sleepTick = setInterval(() => {
      const left = sleepEndAt - Date.now();
      if (left <= 0) {
        stopPlayback(3500); // 到点 3.5 秒温柔渐弱关闭
        return;
      }
      const leftEl = pop.querySelector('#sbLeft');
      if (leftEl) leftEl.textContent = formatLeft(left);
    }, 1000);
  }

  function positionPop() {
    if (!open) return;
    const r = btn.getBoundingClientRect();
    const w = pop.offsetWidth || 274;
    const left = Math.max(10, Math.min(window.innerWidth - w - 10, r.right - w));
    const top = Math.min(window.innerHeight - 120, r.bottom + 8);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  function renderPop() {
    if (!open) return;
    const raining = isRainingNow();
    const rainActive = playing && (volumes.rain ?? 0) > 0.05;
    const leftText = sleepEndAt > Date.now() ? formatLeft(sleepEndAt - Date.now()) : (playing ? '柔声陪伴中' : '静音待机');

    pop.innerHTML = `
      <div class="sb-head">
        <span class="sb-title">${ICONS.speaker}<span>桌角声音盒</span></span>
        <button class="sb-toggle${playing ? ' on' : ''}" type="button" data-sb-toggle>
          ${playing ? ICONS.pause : ICONS.play}
          <span>${playing ? '暂停' : '开启'}</span>
        </button>
      </div>
      <div class="sb-scene${raining ? ' is-rain' : ''}">
        <span class="sb-scene-txt" title="${esc(currentSceneText())}">${esc(currentSceneText())}</span>
        ${raining && !rainActive ? '<button class="sb-scene-act" type="button" data-sb-rain>听窗边雨</button>' : ''}
      </div>
      <div class="sb-tracks">
        ${tracks.map((t) => {
          const val = Math.round((volumes[t.id] ?? 0) * 100);
          const active = playing && val > 0;
          const ic = ICONS[t.icon] || ICONS.note;
          const badge = (t.id === 'rain' && raining)
            ? '<span class="sb-track-badge">窗外正下雨</span>'
            : (t.src ? '<span class="sb-track-badge">本地</span>' : '');
          return `
            <div class="sb-track${active ? ' active' : ''}" data-track="${esc(t.id)}">
              <div class="sb-track-top">
                <span class="sb-track-ic">${ic}</span>
                <span class="sb-track-name">${esc(t.name)}</span>
                ${badge}
                <span class="sb-track-val" data-val-for="${esc(t.id)}">${val}%</span>
              </div>
              <input class="sb-slider" type="range" min="0" max="100" step="1"
                     value="${val}" style="--pct:${val}%"
                     data-slider="${esc(t.id)}" aria-label="${esc(t.name)}音量">
            </div>`;
        }).join('')}
      </div>
      <div class="sb-foot">
        <div class="sb-timers">
          ${[0, 15, 30, 60].map((m) => `
            <button class="sb-tm${sleepMinutes === m ? ' on' : ''}" type="button" data-sb-tm="${m}">
              ${m === 0 ? '常开' : `${m}分`}
            </button>
          `).join('')}
        </div>
        <span class="sb-left" id="sbLeft">${esc(leftText)}</span>
      </div>
    `;
    positionPop();
  }

  async function loadCustomManifest() {
    if (manifestLoaded) return;
    manifestLoaded = true;
    try {
      const res = await fetch('/sounds/tracks.json', { cache: 'no-cache' });
      if (!res.ok) return;
      const data = await res.json();
      const list = Array.isArray(data) ? data : Array.isArray(data?.tracks) ? data.tracks : [];
      if (!list.length) return;

      for (const item of list) {
        const id = String(item?.id ?? '').trim();
        const src = String(item?.src ?? '').trim();
        if (!id || !src) continue;
        const idx = tracks.findIndex((t) => t.id === id);
        if (idx >= 0) {
          tracks[idx] = {
            ...tracks[idx],
            name: item.name ? String(item.name) : tracks[idx].name,
            icon: item.icon && ICONS[item.icon] ? item.icon : tracks[idx].icon,
            src,
          };
        } else {
          const defVol = Number.isFinite(Number(item.defaultVolume))
            ? Math.max(0, Math.min(1, Number(item.defaultVolume)))
            : 0;
          tracks.push({
            id,
            name: String(item.name || id),
            icon: item.icon && ICONS[item.icon] ? item.icon : 'note',
            src,
            defaultVolume: defVol,
          });
          if (volumes[id] === undefined) {
            volumes[id] = saved && Number.isFinite(Number(saved[id]))
              ? Math.max(0, Math.min(1, Number(saved[id])))
              : defVol;
          }
        }
      }
      if (open) renderPop();
    } catch {
      // 没有自定义配置或格式为空时静默忽略
    }
  }

  async function refreshWeather() {
    try {
      const res = await fetch('/api/weather/current', { cache: 'no-store' });
      if (!res.ok) return;
      const d = await res.json();
      const cur = d?.cache?.current;
      weather = {
        fresh: Boolean(d?.fresh && cur),
        city: d?.cache?.geo?.name || d?.city || '',
        text: cur?.text || '',
        temp: Number.isFinite(Number(cur?.temp)) ? Number(cur.temp) : null,
        group: cur?.group || '',
        solar: d?.solar?.text || '',
      };
      updateBtnVisual();
      if (open) renderPop();
    } catch {
      // 后端离线或未装 weather-solar 时静默降级为窗景时段文案
    }
  }

  function openPop() {
    if (open) return;
    open = true;
    pop.hidden = false;
    loadCustomManifest();
    renderPop();
    updateBtnVisual();
    requestAnimationFrame(() => {
      positionPop();
      pop.classList.add('show');
    });
  }

  function closePop() {
    if (!open) return;
    open = false;
    pop.classList.remove('show');
    updateBtnVisual();
    setTimeout(() => { if (!open) pop.hidden = true; }, 170);
  }

  // ── 交互绑定 ──
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (open) closePop();
    else openPop();
  });

  // 中键点击小喇叭：快捷静音/恢复，不弹窗
  btn.addEventListener('auxclick', (e) => {
    if (e.button !== 1) return;
    e.preventDefault();
    if (playing) stopPlayback();
    else startPlayback(false);
  });

  pop.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (e.target.closest('[data-sb-toggle]')) {
      if (playing) stopPlayback();
      else await startPlayback(false);
      return;
    }
    if (e.target.closest('[data-sb-rain]')) {
      volumes.rain = Math.max(volumes.rain ?? 0, 0.50);
      saveVolumes(volumes);
      if (!playing) {
        await startPlayback(true);
      } else {
        const rainTrack = tracks.find((t) => t.id === 'rain');
        if (rainTrack) await engine.setTrackVolume(rainTrack, volumes.rain, rainHasCustomSrc());
        renderPop();
      }
      return;
    }
    const tmBtn = e.target.closest('[data-sb-tm]');
    if (tmBtn) {
      await setSleepTimer(Number(tmBtn.dataset.sbTm) || 0);
    }
  });

  pop.addEventListener('input', async (e) => {
    const slider = e.target.closest('[data-slider]');
    if (!slider) return;
    const id = slider.dataset.slider;
    const pct = Math.max(0, Math.min(100, Number(slider.value) || 0));
    const v = pct / 100;
    volumes[id] = v;
    saveVolumes(volumes);

    slider.style.setProperty('--pct', `${pct}%`);
    const valEl = pop.querySelector(`[data-val-for="${CSS.escape(id)}"]`);
    if (valEl) valEl.textContent = `${pct}%`;

    const track = tracks.find((t) => t.id === id);
    if (!track) return;

    // 暂停态下手动推高滑块：顺手轻柔开启播放，免多点一次
    if (!playing && v > 0) {
      playing = true;
      await engine.play(tracks, volumes);
      updateBtnVisual();
      const tog = pop.querySelector('[data-sb-toggle]');
      if (tog) {
        tog.classList.add('on');
        tog.innerHTML = `${ICONS.pause}<span>暂停</span>`;
      }
      const leftEl = pop.querySelector('#sbLeft');
      if (leftEl && !sleepEndAt) leftEl.textContent = '柔声陪伴中';
    } else if (playing) {
      await engine.setTrackVolume(track, v, rainHasCustomSrc());
      // 所有音轨都拉回 0 时自动挂起释放 CPU
      const anyOn = tracks.some((t) => (volumes[t.id] ?? 0) > 0.001);
      if (!anyOn) {
        stopPlayback(220);
        return;
      }
    }

    const row = slider.closest('.sb-track');
    if (row) row.classList.toggle('active', playing && v > 0);
  });

  document.addEventListener('click', (e) => {
    if (!open) return;
    if (e.target.closest('#soundBoxPop') || e.target.closest('#soundBoxBtn')) return;
    closePop();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && open) closePop();
  });

  window.addEventListener('resize', positionPop);

  // 监听窗景光色（data-tod）切换，实时刷新浮层场景文案
  const todObs = new MutationObserver(() => {
    if (open && !weather?.fresh) renderPop();
  });
  todObs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-tod'] });

  window.addEventListener('beforeunload', () => engine.destroy());

  // 首次轻拉一次实况天气，此后每 20 分钟轻刷一次
  refreshWeather();
  const weatherTimer = setInterval(() => {
    if (!document.hidden) refreshWeather();
  }, WEATHER_REFRESH_MS);

  return {
    refreshWeather,
    close: closePop,
    destroy() {
      clearInterval(weatherTimer);
      clearSleepTimer(false);
      todObs.disconnect();
      engine.destroy();
      btn.remove();
      pop.remove();
    },
  };
}
