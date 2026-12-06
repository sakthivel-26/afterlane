import { hasAsset } from './model-cache.js';

const harmonics = {
  electric:{wave:[0,1,.09,.025],pitch:1,bass:0,cutoff:1},
  inline:{wave:[0,1,.42,.23,.12,.09,.07],pitch:1,bass:.24,cutoff:.93},
  flat:{wave:[0,.86,1,.42,.20,.23,.10],pitch:1,bass:.13,cutoff:1.72},
  diesel:{wave:[0,.81,1,.23,.54,.16,.35],pitch:.81,bass:.58,cutoff:.62},
  crossplane:{wave:[0,1,.17,.57,.16,.35,.12],pitch:.5,bass:.49,cutoff:.79},
  flatplane:{wave:[0,.74,1,.12,.43,.23,.34],pitch:1,bass:.13,cutoff:1.38}
};

export function exhaustUnderLoad(engine,rpm,load,acceleration) {
  return engine.pop && rpm >= engine.redline*.68 && load >= .90 && acceleration > 1.1;
}

export function drivingAudio() {
  let context, engine, resonance, sub, motorFilter, engineGain, rainGain, filter, master, popBuffer, thunderBuffers;
  let tone = '', nextPop = 0, lastHeavy = -Infinity, previousGear = 0, previousLoad = 0, drivingCar = '';
  let waves;
  let currentCar='', runningSamples=[], audition=null;
  const recordings=new Map();
  function wake() {
    if (!window.AudioContext) return;
    if (!context) {
      context = new AudioContext();
      master = context.createGain();
      master.gain.value = .35;
      master.connect(context.destination);
      engine = context.createOscillator();
      resonance = context.createOscillator();
      resonance.type = 'sine';
      sub = context.createGain();
      sub.gain.value = .28;
      motorFilter = context.createBiquadFilter();
      motorFilter.type = 'lowpass';
      motorFilter.Q.value = .57;
      engineGain = context.createGain();
      engineGain.gain.value = 0;
      engine.connect(motorFilter).connect(engineGain).connect(master);
      resonance.connect(sub).connect(motorFilter);
      engine.start();
      resonance.start();
      waves = Object.fromEntries(Object.entries(harmonics).map(([name,{wave:series}])=>[
        name,context.createPeriodicWave(new Float32Array(series.length),new Float32Array(series))
      ]));
      const buffer = context.createBuffer(1,context.sampleRate*2,context.sampleRate);
      const samples = buffer.getChannelData(0);
      for (let i=0;i<samples.length;i++) samples[i] = Math.random()*2-1;
      const noise = context.createBufferSource();
      noise.buffer = buffer;
      noise.loop = true;
      filter = context.createBiquadFilter();
      filter.type = 'lowpass';
      rainGain = context.createGain();
      rainGain.gain.value = 0;
      noise.connect(filter).connect(rainGain).connect(master);
      noise.start();
      popBuffer = context.createBuffer(1,Math.ceil(context.sampleRate*.23),context.sampleRate);
      const pulse = popBuffer.getChannelData(0);
      for (let i=0;i<pulse.length;i++) {
        const t=i/context.sampleRate;
        const crack = (Math.random()*2-1)*Math.exp(-t*92)*.75;
        const thump = Math.sin(2*Math.PI*(122*t-123*t*t))*Math.exp(-t*32)*.43;
        pulse[i] = Math.min(1,t*1500)*(crack+thump);
      }
      thunderBuffers = [0, 1, 2].map(variant => {
        const dur = 5.4;
        const len = Math.ceil(context.sampleRate * dur);
        const buf = context.createBuffer(1, len, context.sampleRate);
        const out = buf.getChannelData(0);
        // Three cascaded lowpass/pink stages keep noise rich & deep with zero electrical white-noise buzz.
        let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, subRumble = 0;
        const p1 = variant * 1.9 + .4;
        const p2 = variant * 2.7 + 1.2;
        const burstCenter = .28 + variant * .09;
        for (let i = 0; i < len; i++) {
          const t = i / context.sampleRate;
          const white = Math.random() * 2 - 1;
          // 5-band pink/brown cascade
          b0 = .99765 * b0 + white * .099046;
          b1 = .96300 * b1 + white * .2965164;
          b2 = .57000 * b2 + white * 1.0526913;
          const pink = (b0 + b1 + b2 + white * .1848) * .16;
          b3 = b3 * .985 + pink * .015;
          b4 = b4 * .994 + b3 * .006;
          subRumble = subRumble * .9975 + b4 * .0025;

          // Deep atmospheric strike pressure boom (26-65 Hz downward sweep, zero harsh crack)
          const clapEnv = Math.exp(-Math.max(0, t - .02) * 14) * Math.min(1, t * 70);
          const boomWave = Math.sin(2 * Math.PI * (52 * t - 18 * Math.min(t, .45) * Math.min(t, .45))) * clapEnv * .48;

          // Organic multi-swelling cloud roll + secondary distant booms
          const rollWave = .58 + .42 * Math.sin(t * 2.9 + p1) * Math.cos(t * 1.45 + p2);
          const surge1 = Math.exp(-Math.pow((t - .16) / .38, 2)) * 1.15;
          const surge2 = Math.exp(-Math.pow((t - burstCenter - .72) / .65, 2)) * .88;
          const surge3 = Math.exp(-Math.pow((t - 2.05 - variant * .18) / .95, 2)) * .62;
          const surge4 = Math.exp(-Math.pow((t - 3.45) / 1.15, 2)) * .38;
          const rollEnv = Math.min(1, t * 22) * (.18 * Math.exp(-t * .55) + surge1 + surge2 + surge3 + surge4) * rollWave;

          const body = (b3 * 2.8 + b4 * 7.5 + subRumble * 12.0) * rollEnv;
          const crackTail = pink * .36 * Math.exp(-Math.max(0, t - .03) * 7.5) * Math.min(1, t * 65);
          const fadeOut = Math.min(1, Math.max(0, (dur - t) * 1.6));
          out[i] = Math.tanh((boomWave + crackTail + body) * .92) * fadeOut;
        }
        return buf;
      });
    }
    context.resume().catch(() => {});
  }

  async function readClip(id,layer) {
    try {
      const path = '/audio/'+id+'-'+layer+'.wav';
      if (!await hasAsset(path)) return null;
      const response=await fetch(path);
      if (!response.ok) return null;
      const data=await context.decodeAudioData(await response.arrayBuffer());
      return data.duration>=.25 ? data : null;
    } catch { return null; }
  }

  function useRecordings(vehicle) {
    const {asset,engine:profile}=vehicle;
    if (currentCar===asset) return;
    currentCar=asset;
    for (const clip of runningSamples) {
      clip.source.stop();
      clip.source.disconnect();
      clip.volume.disconnect();
    }
    runningSamples=[];
    if (vehicle.electric) return;
    if (!recordings.has(asset)) recordings.set(asset,Promise.all(['idle','load'].map(layer=>readClip(asset,layer))));
    recordings.get(asset).then(buffers=>{
      if (currentCar!==asset || runningSamples.length) return;
      runningSamples=buffers.flatMap((buffer,index)=>{
        if (!buffer) return [];
        const source=context.createBufferSource();
        const volume=context.createGain();
        volume.gain.value=0;
        source.buffer=buffer;
        source.loop=true;
        source.connect(volume).connect(master);
        source.start();
        return [{source,volume,index,reference:index ? profile.redline*.60 : profile.tone==='diesel' ? 750 : 850}];
      });
    });
  }

  function tick(frequency,volume,duration,type='sine') {
    if (!context || context.state !== 'running') return;
    const time = context.currentTime;
    const voice = context.createOscillator(), gain = context.createGain();
    voice.type = type;
    voice.frequency.setValueAtTime(frequency,time);
    voice.frequency.exponentialRampToValueAtTime(frequency*.6,time+duration);
    gain.gain.setValueAtTime(volume,time);
    gain.gain.exponentialRampToValueAtTime(.001,time+duration);
    voice.connect(gain).connect(master);
    voice.start(time);
    voice.stop(time+duration);
  }

  function pop(profile,strength,time) {
    const blast = context.createBufferSource();
    const shape = context.createBiquadFilter();
    const volume = context.createGain();
    blast.buffer = popBuffer;
    blast.playbackRate.value = (profile.tone === 'crossplane' ? .79 : profile.tone === 'flat' ? 1.10 : 1.02)*(.94+Math.random()*.12);
    shape.type = 'lowpass';
    shape.frequency.value = profile.tone === 'crossplane' ? 1420 : 2450;
    volume.gain.value = strength;
    blast.connect(shape).connect(volume).connect(master);
    blast.start(time);
  }

  function thunder(strength = 1) {
    if (!context || context.state !== 'running' || !thunderBuffers?.length) return;
    const time = context.currentTime;
    const primaryBuf = thunderBuffers[Math.floor(Math.random() * thunderBuffers.length)];
    const echoBuf = thunderBuffers[(thunderBuffers.indexOf(primaryBuf) + 1) % thunderBuffers.length];

    const boom = context.createBufferSource();
    const lp = context.createBiquadFilter();
    const shelf = context.createBiquadFilter();
    const gain = context.createGain();
    boom.buffer = primaryBuf;
    boom.playbackRate.value = 0.86 + Math.random() * 0.22;
    lp.type = 'lowpass';
    lp.Q.value = 0.65;
    lp.frequency.setValueAtTime(360, time);
    lp.frequency.exponentialRampToValueAtTime(135, time + 0.85);
    lp.frequency.exponentialRampToValueAtTime(58, time + 4.9);
    shelf.type = 'lowshelf';
    shelf.frequency.value = 95;
    shelf.gain.value = 7.5;
    gain.gain.setValueAtTime(0.005, time);
    gain.gain.linearRampToValueAtTime(1.05 * strength, time + 0.055);
    gain.gain.exponentialRampToValueAtTime(0.006, time + 5.2);
    boom.connect(lp).connect(shelf).connect(gain).connect(master);
    boom.start(time);

    // Delayed secondary cloud-echo layer for spatial depth
    const echo = context.createBufferSource();
    const echoLp = context.createBiquadFilter();
    const echoGain = context.createGain();
    echo.buffer = echoBuf;
    echo.playbackRate.value = 0.78 + Math.random() * 0.14;
    echoLp.type = 'lowpass';
    echoLp.Q.value = 0.7;
    echoLp.frequency.setValueAtTime(180, time + 0.28);
    echoLp.frequency.exponentialRampToValueAtTime(52, time + 5.0);
    echoGain.gain.setValueAtTime(0.001, time + 0.28);
    echoGain.gain.linearRampToValueAtTime(0.45 * strength, time + 0.52);
    echoGain.gain.exponentialRampToValueAtTime(0.004, time + 5.3);
    echo.connect(echoLp).connect(echoGain).connect(master);
    echo.start(time + 0.28);

    // Deep atmospheric sub-bass chest thump
    const thump = context.createOscillator();
    const thumpGain = context.createGain();
    thump.type = 'sine';
    thump.frequency.setValueAtTime(48, time);
    thump.frequency.exponentialRampToValueAtTime(22, time + 0.65);
    thumpGain.gain.setValueAtTime(0.001, time);
    thumpGain.gain.linearRampToValueAtTime(0.38 * strength, time + 0.03);
    thumpGain.gain.exponentialRampToValueAtTime(0.001, time + 0.75);
    thump.connect(thumpGain).connect(master);
    thump.start(time);
    thump.stop(time + 0.78);
  }

  return {
    wake,tick,thunder,
    preview(vehicle) {
      wake();
      if (context) audition={vehicle,time:context.currentTime};
    },
    stopPreview() { audition=null; },
    update(active,rpm,wet,speed,muted,vehicle,load,acceleration,gear,manualMode=false) {
      if (!context) return;
      const time = context.currentTime;
      if (audition) {
        const elapsed=time-audition.time;
        if (elapsed>=4.3) audition=null;
        else {
          vehicle=audition.vehicle;
          const swell=Math.sin(Math.PI*Math.min(1,Math.max(0,(elapsed-.32)/3.6)))**1.8;
          rpm=850+(vehicle.engine.redline*.87-850)*swell;
          load=.87*swell;
          acceleration=0;
          active=true;
          wet=speed=0;
        }
      }
      const profile=vehicle.engine, character=harmonics[profile.tone];
      if (active) useRecordings(vehicle);
      if (tone !== profile.tone) {
        tone = profile.tone;
        engine.setPeriodicWave(waves[tone]);
      }
      const firing = vehicle.electric ? 115+speed*6+load*175 : rpm*profile.cylinders/120*character.pitch;
      master.gain.setTargetAtTime(muted ? 0 : .35,time,.09);
      engine.frequency.setTargetAtTime(firing,time,.065);
      resonance.frequency.setTargetAtTime(firing*.5,time,.075);
      sub.gain.setTargetAtTime(character.bass,time,.10);
      motorFilter.frequency.setTargetAtTime((320+rpm*.132+load*825)*character.cutoff,time,.08);
      const volume=active ? (vehicle.electric ? Math.min(.055,load*.035+speed*.0003) : .11+load*.23+speed*.0009) : 0;
      const revBlend=Math.min(1,Math.max(0,(rpm/profile.redline-.19)*2.7));
      let blend=0;
      for (const clip of runningSamples) {
        const mix=clip.index ? revBlend : 1-revBlend;
        blend+=mix;
        clip.source.playbackRate.setTargetAtTime(Math.max(.53,Math.min(2.65,rpm/clip.reference)),time,.065);
        clip.volume.gain.setTargetAtTime(volume*mix*1.16,time,.095);
      }
      engineGain.gain.setTargetAtTime(volume*(1-blend*.94),time,.14);
      filter.frequency.setTargetAtTime(340+speed*26,time,.12);
      rainGain.gain.setTargetAtTime(active ? wet*.36 : 0,time,.2);
      if (!active || audition || drivingCar!==vehicle.asset) {
        lastHeavy=-Infinity;
        previousGear=gear;
        previousLoad=load;
        drivingCar=vehicle.asset;
      }
      if (active && !audition && load>.8 && rpm>profile.redline*.65) lastHeavy=time;
      const upshift = previousGear>0 && gear>previousGear;
      const lift = previousLoad>.35 && load<.25;
      const afterfire = time-lastHeavy<.58 && (upshift||lift);
      const redlineActive = !vehicle.electric && load>.45 && rpm>=profile.redline*(manualMode ? .90 : .95);
      const underLoad = exhaustUnderLoad(profile,rpm,load,acceleration) && rpm>profile.redline*.88;
      let didPop = false;
      if (active && !audition && !muted && (profile.pop || redlineActive) && time>=nextPop && (afterfire||underLoad||redlineActive)) {
        const popGain = afterfire ? .82 : redlineActive ? (.56 + Math.random() * .26) : .44;
        pop(profile,popGain,time);
        if ((afterfire || redlineActive) && profile.tone!=='crossplane') pop(profile,.28,time+.068);
        nextPop=time+(redlineActive ? (.11 + Math.random() * .07) : afterfire ? .38 : .95);
        didPop = true;
      }
      previousGear=gear;
      previousLoad=load;
      return didPop;
    }
  };
}
