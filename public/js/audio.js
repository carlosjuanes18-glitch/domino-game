// Sistema de Audio Web y Efectos Táctiles Hápticos
// Soporte completo para móviles (iOS Safari y Android) con HTTP 206 Partial Content y caché local
const CDN_AUDIO_BASE = 'https://cdn.jsdelivr.net/gh/carlosjuanes18-glitch/domino-game@main/public/audio';

function createAudio(fileName, loop = false, volume = 0.5) {
  const localUrl = `/audio/${fileName}`;
  const cdnUrl = `${CDN_AUDIO_BASE}/${fileName}`;

  // Ruta local con soporte para rangos HTTP 206 que requieren iOS Safari y Android Chrome
  const audio = new Audio(localUrl);
  audio.loop = loop;
  audio.volume = volume;
  audio.preload = 'auto';

  // Si por alguna razón la ruta local fallara en streaming, fallback a CDN
  audio.addEventListener('error', () => {
    if (audio.src.endsWith(localUrl)) {
      audio.src = cdnUrl;
      audio.load();
    }
  });

  return audio;
}

class SoundManager {
  constructor() {
    this.ctx = null;
    this.muted = false;

    // Música de Fondo Durante Partida: Super Mario Bros Overworld (inicial) y Underground (a 3 fichas)
    this.bgmOverworld = createAudio('mario-overworld.mp3', true, 0.35);
    this.bgmUnderground = createAudio('mario-underground.mp3', true, 0.35);

    this.currentBgmTrack = 'overworld';
    this.bgm = this.bgmOverworld;
    this.hasSwitchedToUnderground = false;
    this.bgmDesired = false;
    this.bgmInterrupted = false;
    this.bgmInterruptionTimeout = null;
    this.isChampionsExclusive = false;
    this.championsEndTimeout = null;
    this.isBombExclusive = false;
    this.bombEndTimeout = null;

    // Archivos de audio reales personalizados
    this.audioFiles = {
      snareReveal: createAudio('snare-roll-reveal.v4.mp3', false, 0.5),
      laughter: createAudio('freesound_community-laughter3-43820.mp3', false, 0.5),
      scream: createAudio('freesound_community-terror-scream-grito-terror-101302.mp3', false, 0.5),
      no: createAudio('freesound_community-no-96018.mp3', false, 0.5),
      failureTrumpet: createAudio('universfield-failure-trumpet-242645.mp3', false, 0.5),
      angry: createAudio('whatsapp-angry.mpeg', false, 0.5),
      champions: createAudio('queen-champions.mp3', false, 0.6),
      timeBomb: createAudio('bomba-tiempo.mp3', false, 0.6),
      psychosis: createAudio('psicosis.mp3', false, 0.6),
      lonjeMoco: createAudio('lonje-moco.mp3', false, 0.7),
      marioPass: createAudio('mario-pipe-pass.mp3', false, 0.5),
      marioCastleClear: createAudio('mario-castle-clear.mp3', false, 0.5),
      marioPowerUp: createAudio('mario-powerup.mp3', false, 0.5),
      gameOver: createAudio('gameOver.mp3', false, 0.5),
      youWin: createAudio('you-win-perfect.mp3', false, 0.5)
    };
  }

  init() {
    if (!this.ctx) {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (AudioContext) {
        this.ctx = new AudioContext();
      }
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
  }

  unlockMobileAudio() {
    this.init();
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    // Despertar el permiso de reproducción en navegadores móviles
    const unlockList = [this.bgmOverworld, this.bgmUnderground, this.audioFiles.marioPass];
    unlockList.forEach(a => {
      if (a && a.paused) {
        try {
          const p = a.play();
          if (p !== undefined) {
            p.then(() => {
              if (!this.bgmDesired) {
                a.pause();
                a.currentTime = 0;
              }
            }).catch(() => {});
          }
        } catch (e) {}
      }
    });
  }

  toggleMute() {
    this.muted = !this.muted;
    if (this.muted) {
      try { this.bgmOverworld.pause(); } catch (e) { }
      try { this.bgmUnderground.pause(); } catch (e) { }
      Object.values(this.audioFiles).forEach(s => {
        try { s.pause(); } catch (e) { }
      });
    } else {
      if (this.bgmDesired && !this.bgmInterrupted) {
        this.init();
        try { this.bgm.play().catch(() => { }); } catch (e) { }
      }
    }
    return this.muted;
  }

  // Reproducir sonido de intervención pausando temporalmente la música de fondo
  playAudio(key, volume = 0.9, isIntervention = true) {
    if (this.muted) return;
    if (this.isBombExclusive && key !== 'timeBomb') return;
    this.init();
    const sound = this.audioFiles[key];
    if (!sound) return;

    // Si la música de fondo está activa y suena una intervención (pase, risas, bomba, etc.)
    if (isIntervention && this.bgmDesired && !this.bgm.paused) {
      this.pauseBgmForIntervention();

      sound.onended = () => {
        this.resumeBgmAfterIntervention();
      };

      // Failsafe en caso de que onended no se dispare
      if (this.bgmInterruptionTimeout) clearTimeout(this.bgmInterruptionTimeout);
      const safetyDuration = (sound.duration && !isNaN(sound.duration) && sound.duration > 0) ? sound.duration : 3.5;
      this.bgmInterruptionTimeout = setTimeout(() => {
        this.resumeBgmAfterIntervention();
      }, (safetyDuration + 0.3) * 1000);
    }

    try {
      sound.pause();
      sound.currentTime = 0;
      sound.volume = volume;
      const p = sound.play();
      if (p !== undefined) {
        p.catch(() => { });
      }
    } catch (e) {
      console.warn('Audio play error:', e);
    }
  }

  // Cambiar entre canción Overworld (inicial) y Underground (a 3 fichas)
  setBgmTrack(track) {
    if (this.isChampionsExclusive || this.isBombExclusive) return;
    const fbModal = document.getElementById('finalBalanceModal');
    if (fbModal && !fbModal.classList.contains('hidden') && fbModal.style.display !== 'none') return;

    if (this.currentBgmTrack === track) return;
    const wasPlaying = !this.bgm.paused && this.bgmDesired;
    try {
      this.bgm.pause();
      this.bgm.currentTime = 0;
    } catch (e) { }

    this.currentBgmTrack = track;
    this.bgm = (track === 'underground') ? this.bgmUnderground : this.bgmOverworld;

    if (wasPlaying && !this.muted && !this.bgmInterrupted) {
      this.init();
      try {
        const p = this.bgm.play();
        if (p !== undefined) p.catch(() => { });
      } catch (e) { }
    }
  }

  // Iniciar / Continuar la música de fondo durante la partida
  startBgm() {
    if (this.isChampionsExclusive || this.isBombExclusive) return;
    const fbModal = document.getElementById('finalBalanceModal');
    if (fbModal && !fbModal.classList.contains('hidden') && fbModal.style.display !== 'none') return;

    this.bgmDesired = true;
    if (this.muted) return;
    if (this.bgmInterrupted) return; // Si hay una intervención activa, esperar que termine
    this.init();
    try {
      const p = this.bgm.play();
      if (p !== undefined) {
        p.catch(() => { });
      }
    } catch (e) {
      console.warn('BGM play error:', e);
    }
  }

  // Detener la música de fondo (al finalizar ronda, sesión o en lobby)
  stopBgm(reset = false) {
    this.bgmDesired = false;
    this.bgmInterrupted = false;
    if (this.bgmInterruptionTimeout) {
      clearTimeout(this.bgmInterruptionTimeout);
      this.bgmInterruptionTimeout = null;
    }
    try {
      this.bgmOverworld.pause();
      this.bgmUnderground.pause();
      if (reset) {
        this.bgmOverworld.currentTime = 0;
        this.bgmUnderground.currentTime = 0;
        this.currentBgmTrack = 'overworld';
        this.bgm = this.bgmOverworld;
        this.hasSwitchedToUnderground = false;
      }
    } catch (e) { }
  }

  // Pausa temporal por intervención de un sonido (pase, bomba, risas, etc.)
  pauseBgmForIntervention() {
    this.bgmInterrupted = true;
    try {
      this.bgm.pause();
    } catch (e) { }
  }

  // Reanudar la música de fondo continuando la secuencia desde donde se pausó
  resumeBgmAfterIntervention() {
    if (this.isChampionsExclusive) return;
    const fbModal = document.getElementById('finalBalanceModal');
    if (fbModal && !fbModal.classList.contains('hidden') && fbModal.style.display !== 'none') return;

    this.bgmInterrupted = false;
    if (this.bgmInterruptionTimeout) {
      clearTimeout(this.bgmInterruptionTimeout);
      this.bgmInterruptionTimeout = null;
    }
    if (this.bgmDesired && !this.muted) {
      this.init();
      try {
        const p = this.bgm.play();
        if (p !== undefined) {
          p.catch(() => { });
        }
      } catch (e) { }
    }
  }

  // Redoble de tambor con revelación triunfal al cerrar el juego / final de sesión / tranca
  playSnareRollReveal() {
    this.playAudio('snareReveal', 0.95);
  }

  // Risas épicas para el emoji 😂
  playLaughter() {
    this.playAudio('laughter', 0.92);
  }

  // Grito de desesperación y terror para el emoji 😱 o 💀
  playScream() {
    this.playAudio('scream', 0.88);
  }

  // Audio de WhatsApp de Muy Enojado (😡 / 🤬)
  playAngry() {
    this.playAudio('angry', 0.95);
  }

  // Exclamación "¡No!" para "¡No llevo!" / 🚫
  playNo() {
    this.playAudio('no', 0.85);
  }

  // Trompeta de derrota (cuando un jugador cierra el juego y pierde por puntos)
  playFailureTrumpet() {
    this.playAudio('failureTrumpet', 0.95);
  }

  // Sonido You Win Perfect (cuando un jugador tira una ficha y gana por puntos al cerrarse el juego)
  playYouWin() {
    this.playAudio('youWin', 0.95);
  }

  // Canción de Queen - We Are The Champions para la pantalla de Balance Final (EXCLUSIVA)
  playChampions() {
    this.isChampionsExclusive = true;
    if (this.championsEndTimeout) {
      clearTimeout(this.championsEndTimeout);
      this.championsEndTimeout = null;
    }
    // Detener por completo y reiniciar cualquier música de fondo de Mario
    this.stopBgm(true);

    // Pausar y silenciar cualquier otro efecto de sonido para que solo se escuche Queen
    Object.keys(this.audioFiles).forEach(key => {
      if (key !== 'champions') {
        const sound = this.audioFiles[key];
        if (sound) {
          try {
            sound.pause();
            sound.currentTime = 0;
          } catch (e) { }
        }
      }
    });

    // Reproducir única y exclusivamente We Are The Champions
    this.playAudio('champions', 0.95);
  }

  // Reproducir We Are The Champions para el sticker de Leonardo DiCaprio como intervención temporal en la partida
  playChampionsForSticker() {
    // Si ya está sonando en pantalla de balance final, no intervenir
    const fbModal = document.getElementById('finalBalanceModal');
    if (fbModal && !fbModal.classList.contains('hidden') && fbModal.style.display !== 'none') {
      return;
    }

    const wasPlaying = this.bgmDesired && !this.bgm.paused;
    this.isChampionsExclusive = true;
    this.pauseBgmForIntervention();

    // Pausar y silenciar cualquier otro efecto de sonido para que solo se escuche Queen
    Object.keys(this.audioFiles).forEach(key => {
      if (key !== 'champions') {
        const s = this.audioFiles[key];
        if (s) {
          try {
            s.pause();
            s.currentTime = 0;
          } catch (e) { }
        }
      }
    });

    const championsSound = this.audioFiles['champions'];
    if (!championsSound) return;

    if (this.championsEndTimeout) {
      clearTimeout(this.championsEndTimeout);
      this.championsEndTimeout = null;
    }

    const onChampionsEnded = () => {
      if (this.championsEndTimeout) {
        clearTimeout(this.championsEndTimeout);
        this.championsEndTimeout = null;
      }
      this.isChampionsExclusive = false;
      this.bgmInterrupted = false;

      // Reanudar la música de fondo de Mario Bros continuando exactamente desde donde se pausó
      const inFinal = fbModal && !fbModal.classList.contains('hidden') && fbModal.style.display !== 'none';
      if (!inFinal && (wasPlaying || this.bgmDesired) && !this.muted) {
        this.bgmDesired = true;
        this.init();
        try {
          const p = this.bgm.play();
          if (p !== undefined) p.catch(() => {});
        } catch (e) {}
      }
    };

    championsSound.onended = onChampionsEnded;

    // Failsafe por si onended del navegador no se dispara
    const durSec = (championsSound.duration && !isNaN(championsSound.duration) && championsSound.duration > 0)
      ? championsSound.duration
      : 185;
    this.championsEndTimeout = setTimeout(() => {
      if (this.isChampionsExclusive) {
        onChampionsEnded();
      }
    }, (durSec + 0.5) * 1000);

    if (this.muted) return;
    this.init();
    try {
      championsSound.pause();
      championsSound.currentTime = 0;
      championsSound.volume = 0.95;
      const p = championsSound.play();
      if (p !== undefined) p.catch(() => {});
    } catch (e) {
      console.warn('Champions sticker play error:', e);
    }
  }

  // Detener la canción de Champions al cerrar la pantalla de Balance Final o reiniciar sesión
  stopChampions(resumeBgmIfNeeded = false) {
    this.isChampionsExclusive = false;
    if (this.championsEndTimeout) {
      clearTimeout(this.championsEndTimeout);
      this.championsEndTimeout = null;
    }
    const sound = this.audioFiles['champions'];
    if (sound) {
      sound.onended = null;
      try {
        sound.pause();
        sound.currentTime = 0;
      } catch (e) {
        console.warn(e);
      }
    }
    if (resumeBgmIfNeeded) {
      const fbModal = document.getElementById('finalBalanceModal');
      const inFinal = fbModal && !fbModal.classList.contains('hidden') && fbModal.style.display !== 'none';
      if (!inFinal && this.bgmDesired && !this.muted) {
        this.bgmInterrupted = false;
        this.init();
        try {
          const p = this.bgm.play();
          if (p !== undefined) p.catch(() => {});
        } catch (e) {}
      }
    }
  }

  // Efecto de sonido Bomba de Tiempo cuando ambos extremos tienen números iguales
  // Detiene todos los demás sonidos y música para sonar única y exclusivamente la bomba
  playTimeBombExclusive() {
    this.isBombExclusive = true;
    this.stopBgm(false); // Pausar BGM de Mario

    // Detener cualquier otro sonido o efecto que esté sonando
    Object.keys(this.audioFiles).forEach(key => {
      if (key !== 'timeBomb') {
        const s = this.audioFiles[key];
        if (s) {
          try {
            s.pause();
            s.currentTime = 0;
          } catch (e) { }
        }
      }
    });

    const bombSound = this.audioFiles['timeBomb'];
    if (!bombSound) return;

    if (this.bombEndTimeout) {
      clearTimeout(this.bombEndTimeout);
      this.bombEndTimeout = null;
    }

    bombSound.onended = () => {
      this.isBombExclusive = false;
      // Reanudar la música de fondo solo si la partida sigue en juego y no está finalizada
      const fbModal = document.getElementById('finalBalanceModal');
      const roModal = document.getElementById('roundOverModal');
      const inFinal = fbModal && !fbModal.classList.contains('hidden') && fbModal.style.display !== 'none';
      const inRoundOver = roModal && !roModal.classList.contains('hidden') && roModal.style.display !== 'none';
      if (!inFinal && !inRoundOver && this.bgmDesired && !this.muted) {
        this.init();
        try { this.bgm.play().catch(() => {}); } catch (e) {}
      }
    };

    // Failsafe por si onended no se dispara (duración del archivo ~ 13s)
    const durationSec = (bombSound.duration && !isNaN(bombSound.duration) && bombSound.duration > 0) ? bombSound.duration : 13;
    this.bombEndTimeout = setTimeout(() => {
      if (this.isBombExclusive) {
        this.isBombExclusive = false;
        const fbModal = document.getElementById('finalBalanceModal');
        const roModal = document.getElementById('roundOverModal');
        const inFinal = fbModal && !fbModal.classList.contains('hidden') && fbModal.style.display !== 'none';
        const inRoundOver = roModal && !roModal.classList.contains('hidden') && roModal.style.display !== 'none';
        if (!inFinal && !inRoundOver && this.bgmDesired && !this.muted) {
          this.init();
          try { this.bgm.play().catch(() => {}); } catch (e) {}
        }
      }
    }, (durationSec + 0.5) * 1000);

    if (this.muted) return;
    this.init();
    try {
      bombSound.pause();
      bombSound.currentTime = 0;
      bombSound.volume = 1.0;
      const p = bombSound.play();
      if (p !== undefined) p.catch(() => {});
    } catch (e) {
      console.warn('Bomb audio play error:', e);
    }
  }

  // Alias para mantener compatibilidad
  playTimeBomb() {
    this.playTimeBombExclusive();
  }

  // Detener la bomba si termina la ronda o se sale de la partida
  stopTimeBomb() {
    this.isBombExclusive = false;
    if (this.bombEndTimeout) {
      clearTimeout(this.bombEndTimeout);
      this.bombEndTimeout = null;
    }
    const bombSound = this.audioFiles['timeBomb'];
    if (bombSound) {
      try {
        bombSound.pause();
        bombSound.currentTime = 0;
      } catch (e) {}
    }
  }

  // Sonido Super Mario Bros PowerUp (cuando una ficha colocada hace pasar al siguiente jugador)
  playMarioPowerUp() {
    this.playAudio('marioPowerUp', 0.95);
  }

  // Tema de Psicosis (para el emoji de Dominó Psicópata con cuchillo)
  playPsychosis() {
    this.playAudio('psychosis', 0.95);
  }

  // Audio de El Lonje Moco ("¡Fue horrible, fue horrible!") para el emoji del Coyote Explotado
  playLonjeMoco() {
    this.playAudio('lonjeMoco', 0.95);
  }

  // Sonido de colocar ficha de dominó (impacto nítido de marfil/madera)
  playTileClick() {
    if (this.muted) return;
    this.init();
    if (!this.ctx) return;

    try {
      const now = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      const filter = this.ctx.createBiquadFilter();

      osc.type = 'triangle';
      osc.frequency.setValueAtTime(380, now);
      osc.frequency.exponentialRampToValueAtTime(70, now + 0.08);

      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(900, now);
      filter.Q.setValueAtTime(3, now);

      gain.gain.setValueAtTime(0.7, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.09);

      osc.connect(filter);
      filter.connect(gain);
      gain.connect(this.ctx.destination);

      osc.start(now);
      osc.stop(now + 0.09);

      // Pequeño golpe sordo
      const subOsc = this.ctx.createOscillator();
      const subGain = this.ctx.createGain();
      subOsc.type = 'sine';
      subOsc.frequency.setValueAtTime(140, now);
      subOsc.frequency.exponentialRampToValueAtTime(40, now + 0.12);
      subGain.gain.setValueAtTime(0.5, now);
      subGain.gain.exponentialRampToValueAtTime(0.001, now + 0.12);

      subOsc.connect(subGain);
      subGain.connect(this.ctx.destination);
      subOsc.start(now);
      subOsc.stop(now + 0.12);

      if (navigator.vibrate) {
        navigator.vibrate(25);
      }
    } catch (e) {
      console.warn('Audio error', e);
    }
  }

  // Sonido de "Paso" con audio Pipe Travel / Power Down (mario-pipe-pass.mp3)
  playPassKnock() {
    this.playMarioPass();
  }

  // Sonido de pasar turno de Mario Bros Pipe Travel (mario-pipe-pass.mp3)
  playMarioPass() {
    if (this.muted) return;
    this.init();
    this.playAudio('marioPass', 0.95);

    if (navigator.vibrate) {
      navigator.vibrate([40, 60, 40]);
    }
  }

  // Sonido de victoria cuando un jugador pone la última ficha y gana ("¡Dominó!"): Super Mario Bros Castle Clear
  playMarioCastleClear() {
    this.playAudio('marioCastleClear', 0.95);
    if (navigator.vibrate) {
      navigator.vibrate([70, 50, 100, 50, 150]);
    }
  }

  // Sonido de Game Over cuando un jugador provoca perder por cerrar el juego o perder la ronda
  playGameOver() {
    this.playAudio('gameOver', 0.95);
    if (navigator.vibrate) {
      navigator.vibrate([150, 100, 200, 100, 250]);
    }
  }

  // Sonido de victoria / Dominó
  playWinFanfare() {
    this.playMarioCastleClear();
  }

  // Sonido de emoji pop
  playPop() {
    if (this.muted) return;
    this.init();
    if (!this.ctx) return;

    try {
      const now = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();

      osc.type = 'sine';
      osc.frequency.setValueAtTime(300, now);
      osc.frequency.exponentialRampToValueAtTime(800, now + 0.08);

      gain.gain.setValueAtTime(0.3, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.08);

      osc.connect(gain);
      gain.connect(this.ctx.destination);

      osc.start(now);
      osc.stop(now + 0.08);
    } catch (e) {
      console.warn('Audio error', e);
    }
  }
}

window.soundManager = new SoundManager();

