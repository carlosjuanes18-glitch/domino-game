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

    // Música de Sala de Espera (Lobby): Survivor - Eye Of The Tiger (al aceptar invitación)
    this.lobbyEyeOfTheTiger = createAudio('eye-of-the-tiger.mp3', true, 0.55);
    this.lobbyTigerDesired = false;

    this.currentBgmTrack = 'overworld';
    this.bgm = this.bgmOverworld;
    this.hasSwitchedToUnderground = false;
    this.bgmDesired = false;
    this.bgmInterrupted = false;
    this.bgmInterruptionTimeout = null;
    this.activeInterventionId = 0;
    this.activeInterventionKey = null;
    this.activeInterventionTimeout = null;
    this.isFinalChampions = false;
    this.isChampionsExclusive = false;
    this.championsEndTimeout = null;
    this.isBombExclusive = false;
    this.bombEndTimeout = null;

    // Al volver a la pestaña/app en móvil, verificar si una canción de sticker terminó o se pausó para reanudar Mario Bros
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          this.checkInterventionAndResumeBgm();
        }
      });
    }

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

  isModalVisible(id) {
    if (typeof document === 'undefined') return false;
    const el = document.getElementById(id);
    return !!(el && !el.classList.contains('hidden') && el.style.display !== 'none');
  }

  unlockMobileAudio() {
    this.init();
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    // Despertar el permiso de reproducción en navegadores móviles sin duplicar pistas
    const unlockList = [this.bgmOverworld, this.bgmUnderground, this.lobbyEyeOfTheTiger, this.audioFiles.marioPass];
    unlockList.forEach(a => {
      if (a && a.paused) {
        try {
          const p = a.play();
          if (p !== undefined) {
            p.then(() => {
              const keepBgm = (
                a === this.bgm &&
                this.bgmDesired &&
                !this.bgmInterrupted &&
                !this.isFinalChampions &&
                !this.isBombExclusive &&
                !this.muted &&
                !this.isModalVisible('finalBalanceModal') &&
                !this.isModalVisible('roundOverModal')
              );
              const keepLobbyTiger = (
                a === this.lobbyEyeOfTheTiger &&
                this.lobbyTigerDesired &&
                !this.bgmDesired &&
                !this.isFinalChampions &&
                !this.muted &&
                !this.isModalVisible('finalBalanceModal')
              );
              if (!keepBgm && !keepLobbyTiger) {
                a.pause();
                if (a !== this.bgm && a !== this.lobbyEyeOfTheTiger) a.currentTime = 0;
              }
            }).catch(() => {});
          }
        } catch (e) {}
      }
    });
  }

  // Iniciar Survivor - Eye Of The Tiger en la sala de espera cuando un invitado acepta la invitación
  playLobbyEyeOfTheTiger() {
    if (this.bgmDesired || this.isFinalChampions || this.isModalVisible('finalBalanceModal')) return;
    this.lobbyTigerDesired = true;
    if (this.muted) return;
    this.init();
    if (this.lobbyEyeOfTheTiger && !this.lobbyEyeOfTheTiger.paused) {
      return;
    }
    try {
      this.lobbyEyeOfTheTiger.currentTime = 0;
      this.lobbyEyeOfTheTiger.volume = 0.55;
      const p = this.lobbyEyeOfTheTiger.play();
      if (p !== undefined) {
        p.catch(() => { });
      }
    } catch (e) {
      console.warn('Eye of the Tiger play error:', e);
    }
  }

  // Detener Eye Of The Tiger al empezar la partida (pantalla de juego) o al salir de la sala de espera
  stopLobbyEyeOfTheTiger() {
    this.lobbyTigerDesired = false;
    if (this.lobbyEyeOfTheTiger) {
      try {
        this.lobbyEyeOfTheTiger.pause();
        this.lobbyEyeOfTheTiger.currentTime = 0;
      } catch (e) { }
    }
  }

  toggleMute() {
    this.muted = !this.muted;
    if (this.muted) {
      this.stopCurrentIntervention(false);
      try { this.bgmOverworld.pause(); } catch (e) { }
      try { this.bgmUnderground.pause(); } catch (e) { }
      try { if (this.lobbyEyeOfTheTiger) this.lobbyEyeOfTheTiger.pause(); } catch (e) { }
      Object.values(this.audioFiles).forEach(s => {
        try { s.pause(); } catch (e) { }
      });
    } else {
      if (this.isFinalChampions && this.isModalVisible('finalBalanceModal')) {
        const ch = this.audioFiles['champions'];
        if (ch) {
          this.init();
          try { const p = ch.play(); if (p !== undefined) p.catch(() => {}); } catch (e) {}
        }
      } else if (this.lobbyTigerDesired && !this.bgmDesired) {
        this.init();
        try { const p = this.lobbyEyeOfTheTiger.play(); if (p !== undefined) p.catch(() => {}); } catch (e) {}
      } else {
        this.resumeBgmIfDesired();
      }
    }
    return this.muted;
  }

  // Verificar si la intervención activa ya terminó o quedó pausada, y reanudar Mario Bros (o Eye of the Tiger en sala de espera)
  checkInterventionAndResumeBgm() {
    if (this.isFinalChampions || this.isModalVisible('finalBalanceModal')) return;
    if (this.activeInterventionKey) {
      const s = this.audioFiles[this.activeInterventionKey];
      if (!s || s.ended || s.paused) {
        this.stopCurrentIntervention(true);
      }
      return;
    }
    if (this.bgmDesired && !this.bgmInterrupted && !this.isBombExclusive && !this.muted && this.bgm && this.bgm.paused) {
      this.resumeBgmIfDesired();
    } else if (!this.bgmDesired && this.lobbyTigerDesired && !this.muted && this.lobbyEyeOfTheTiger && this.lobbyEyeOfTheTiger.paused) {
      this.init();
      try { const p = this.lobbyEyeOfTheTiger.play(); if (p !== undefined) p.catch(() => {}); } catch (e) {}
    }
  }

  // Detener limpiamente cualquier canción/efecto de sticker o intervención en curso
  stopCurrentIntervention(resumeBgm = false) {
    this.activeInterventionId++;
    if (this.activeInterventionTimeout) {
      clearTimeout(this.activeInterventionTimeout);
      this.activeInterventionTimeout = null;
    }
    if (this.bgmInterruptionTimeout) {
      clearTimeout(this.bgmInterruptionTimeout);
      this.bgmInterruptionTimeout = null;
    }
    if (this.championsEndTimeout) {
      clearTimeout(this.championsEndTimeout);
      this.championsEndTimeout = null;
    }
    if (this.bombEndTimeout) {
      clearTimeout(this.bombEndTimeout);
      this.bombEndTimeout = null;
    }

    this.isBombExclusive = false;

    if (this.activeInterventionKey) {
      const prevSound = this.audioFiles[this.activeInterventionKey];
      if (prevSound) {
        prevSound.onended = null;
        prevSound.onerror = null;
        try {
          prevSound.pause();
          prevSound.currentTime = 0;
        } catch (e) { }
      }
      this.activeInterventionKey = null;
    }

    // Si We Are The Champions estaba sonando por un sticker (NO por Balance Final), detenerlo
    if (!this.isFinalChampions) {
      const ch = this.audioFiles['champions'];
      if (ch && !ch.paused) {
        ch.onended = null;
        ch.onerror = null;
        try {
          ch.pause();
          ch.currentTime = 0;
        } catch (e) { }
      }
    }

    this.bgmInterrupted = false;
    if (resumeBgm) {
      this.resumeBgmIfDesired();
    }
  }

  // Reanudar la música de Mario Bros (Overworld o Underground según corresponda) si la partida sigue activa
  resumeBgmIfDesired() {
    if (this.isFinalChampions || this.isBombExclusive || this.bgmInterrupted || this.muted) return;
    if (this.isModalVisible('finalBalanceModal') || this.isModalVisible('roundOverModal')) return;
    if (!this.bgmDesired) return;

    // Asegurar que la pista seleccionada coincida con la regla del juego (Overworld / Underground a 3 fichas)
    const desiredTrack = this.hasSwitchedToUnderground ? 'underground' : 'overworld';
    if (this.currentBgmTrack !== desiredTrack) {
      try {
        this.bgmOverworld.pause();
        this.bgmUnderground.pause();
        this.bgmOverworld.currentTime = 0;
        this.bgmUnderground.currentTime = 0;
      } catch (e) { }
      this.currentBgmTrack = desiredTrack;
    }

    this.bgm = (this.currentBgmTrack === 'underground') ? this.bgmUnderground : this.bgmOverworld;
    const otherBgm = (this.bgm === this.bgmUnderground) ? this.bgmOverworld : this.bgmUnderground;
    try {
      if (!otherBgm.paused) otherBgm.pause();
    } catch (e) { }

    this.init();
    try {
      const p = this.bgm.play();
      if (p !== undefined) {
        p.catch(() => { });
      }
    } catch (e) {
      console.warn('BGM resume error:', e);
    }
  }

  // Motor unificado de intervenciones (stickers, We Are The Champions del sticker, bomba, pases, risas, etc.)
  // Pausa temporalmente Mario Bros y garantiza que SIEMPRE continúe al terminar o al ser interrumpida
  playInterventionAudio(key, volume = 0.9, { exclusive = false, stopAllOthers = false } = {}) {
    if (this.muted) return;
    if (this.isFinalChampions || this.isModalVisible('finalBalanceModal')) return;
    if (this.isBombExclusive && key !== 'timeBomb') return;

    this.init();
    const sound = this.audioFiles[key];
    if (!sound) return;

    // Detener cualquier intervención previa (p.ej. otro sticker o Champions) conservando intacto this.bgmDesired
    this.stopCurrentIntervention(false);

    if (stopAllOthers) {
      Object.keys(this.audioFiles).forEach(k => {
        if (k !== key) {
          const s = this.audioFiles[k];
          if (s) {
            s.onended = null;
            s.onerror = null;
            try {
              s.pause();
              s.currentTime = 0;
            } catch (e) { }
          }
        }
      });
    }

    const myId = ++this.activeInterventionId;
    this.activeInterventionKey = key;
    if (exclusive && key === 'timeBomb') {
      this.isBombExclusive = true;
    }

    // Si estamos en partida (bgmDesired), pausar Mario Bros temporalmente sin reiniciar su posición
    const shouldResumeBgm = this.bgmDesired;
    if (shouldResumeBgm) {
      this.pauseBgmForIntervention();
    }

    const finishIntervention = () => {
      if (myId !== this.activeInterventionId) return;
      if (this.activeInterventionTimeout) {
        clearTimeout(this.activeInterventionTimeout);
        this.activeInterventionTimeout = null;
      }
      sound.onended = null;
      sound.onerror = null;
      this.activeInterventionKey = null;
      if (key === 'timeBomb') {
        this.isBombExclusive = false;
      }
      this.bgmInterrupted = false;

      if (shouldResumeBgm || this.bgmDesired) {
        this.resumeBgmIfDesired();
      }
    };

    const scheduleWatchdog = () => {
      if (myId !== this.activeInterventionId) return;
      if (this.activeInterventionTimeout) {
        clearTimeout(this.activeInterventionTimeout);
        this.activeInterventionTimeout = null;
      }

      const hasValidDuration = sound.duration && !isNaN(sound.duration) && isFinite(sound.duration) && sound.duration > 0;
      let checkDelayMs = 1200;
      if (hasValidDuration) {
        const remainingMs = Math.max(0, (sound.duration - sound.currentTime) * 1000);
        checkDelayMs = Math.min(1200, remainingMs + 200);
      }

      this.activeInterventionTimeout = setTimeout(() => {
        if (myId !== this.activeInterventionId) return;
        // Si terminó o fue pausada/interrumpida externamente por el sistema o navegador, reanudar Mario Bros
        if (sound.ended || sound.paused) {
          finishIntervention();
        } else {
          scheduleWatchdog();
        }
      }, Math.max(250, checkDelayMs));
    };

    try {
      sound.onended = null;
      sound.onerror = null;
      sound.pause();
      sound.currentTime = 0;
      sound.volume = volume;
      sound.onended = finishIntervention;
      sound.onerror = finishIntervention;

      const p = sound.play();
      if (p !== undefined) {
        p.then(() => {
          if (myId === this.activeInterventionId) {
            scheduleWatchdog();
          }
        }).catch(() => {
          // Si el navegador rechazó la reproducción, liberar la intervención y reanudar Mario Bros
          finishIntervention();
        });
      } else {
        scheduleWatchdog();
      }
    } catch (e) {
      console.warn('Audio play error:', e);
      finishIntervention();
    }
  }

  // Reproducir sonido de intervención pausando temporalmente la música de fondo
  playAudio(key, volume = 0.9, isIntervention = true) {
    if (this.muted) return;
    if (isIntervention) {
      this.playInterventionAudio(key, volume, { exclusive: false, stopAllOthers: false });
      return;
    }

    this.init();
    const sound = this.audioFiles[key];
    if (!sound) return;
    try {
      sound.onended = null;
      sound.onerror = null;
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
    if (this.isFinalChampions || this.isModalVisible('finalBalanceModal')) return;
    if (this.currentBgmTrack === track) return;

    const wasPlaying = !this.bgm.paused && this.bgmDesired && !this.bgmInterrupted && !this.isBombExclusive;
    try {
      this.bgmOverworld.pause();
      this.bgmUnderground.pause();
      this.bgmOverworld.currentTime = 0;
      this.bgmUnderground.currentTime = 0;
    } catch (e) { }

    this.currentBgmTrack = track;
    this.bgm = (track === 'underground') ? this.bgmUnderground : this.bgmOverworld;

    if (wasPlaying && !this.muted) {
      this.init();
      try {
        const p = this.bgm.play();
        if (p !== undefined) p.catch(() => { });
      } catch (e) { }
    }
  }

  // Iniciar / Continuar la música de fondo durante la partida
  startBgm() {
    this.stopLobbyEyeOfTheTiger();
    if (this.isFinalChampions || this.isModalVisible('finalBalanceModal')) return;

    const wasDesired = this.bgmDesired;
    this.bgmDesired = true;

    // Al iniciar una ronda nueva (transición de inactivo a activo), limpiar cualquier resto de audio previo
    if (!wasDesired && this.activeInterventionKey && !this.isBombExclusive) {
      this.stopCurrentIntervention(false);
    }

    if (this.muted) return;
    if (this.isBombExclusive) return;
    if (this.bgmInterrupted) {
      // Comprobar que la intervención realmente siga sonando y no haya quedado atascada
      this.checkInterventionAndResumeBgm();
      return;
    }

    this.resumeBgmIfDesired();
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

  // Pausa temporal por intervención de un sonido (pase, bomba, stickers, risas, etc.)
  pauseBgmForIntervention() {
    this.bgmInterrupted = true;
    try {
      this.bgmOverworld.pause();
      this.bgmUnderground.pause();
    } catch (e) { }
  }

  // Reanudar la música de fondo continuando la secuencia desde donde se pausó
  resumeBgmAfterIntervention() {
    this.bgmInterrupted = false;
    if (this.bgmInterruptionTimeout) {
      clearTimeout(this.bgmInterruptionTimeout);
      this.bgmInterruptionTimeout = null;
    }
    this.resumeBgmIfDesired();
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
    this.stopLobbyEyeOfTheTiger();
    this.stopCurrentIntervention(false);
    this.isFinalChampions = true;
    this.isChampionsExclusive = true;
    // Detener por completo y reiniciar cualquier música de fondo de Mario
    this.stopBgm(true);

    // Pausar y silenciar cualquier otro efecto de sonido para que solo se escuche Queen
    Object.keys(this.audioFiles).forEach(key => {
      if (key !== 'champions') {
        const sound = this.audioFiles[key];
        if (sound) {
          sound.onended = null;
          sound.onerror = null;
          try {
            sound.pause();
            sound.currentTime = 0;
          } catch (e) { }
        }
      }
    });

    // Reproducir única y exclusivamente We Are The Champions en Balance Final
    this.playAudio('champions', 0.95, false);
  }

  // Reproducir We Are The Champions para el sticker de Leonardo DiCaprio como intervención temporal en la partida
  playChampionsForSticker() {
    this.playInterventionAudio('champions', 0.95, { exclusive: false, stopAllOthers: true });
  }

  // Detener la canción de Champions al cerrar la pantalla de Balance Final o reiniciar sesión
  stopChampions(resumeBgmIfNeeded = false) {
    this.isFinalChampions = false;
    this.isChampionsExclusive = false;
    if (this.activeInterventionKey === 'champions') {
      this.stopCurrentIntervention(resumeBgmIfNeeded);
      return;
    }
    if (this.championsEndTimeout) {
      clearTimeout(this.championsEndTimeout);
      this.championsEndTimeout = null;
    }
    const sound = this.audioFiles['champions'];
    if (sound) {
      sound.onended = null;
      sound.onerror = null;
      try {
        sound.pause();
        sound.currentTime = 0;
      } catch (e) {
        console.warn(e);
      }
    }
    if (resumeBgmIfNeeded) {
      this.resumeBgmIfDesired();
    }
  }

  // Efecto de sonido Bomba de Tiempo cuando ambos extremos tienen números iguales
  // Detiene todos los demás sonidos y pausa Mario Bros para sonar únicamente la bomba, reanudando Mario al terminar
  playTimeBombExclusive() {
    this.playInterventionAudio('timeBomb', 1.0, { exclusive: true, stopAllOthers: true });
  }

  // Alias para mantener compatibilidad
  playTimeBomb() {
    this.playTimeBombExclusive();
  }

  // Detener la bomba si termina la ronda o se sale de la partida
  stopTimeBomb() {
    if (this.activeInterventionKey === 'timeBomb' || this.isBombExclusive) {
      this.stopCurrentIntervention(false);
    }
    this.isBombExclusive = false;
    const bombSound = this.audioFiles['timeBomb'];
    if (bombSound) {
      bombSound.onended = null;
      bombSound.onerror = null;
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
    // Red de seguridad en móviles: si una canción de sticker terminó pero el navegador bloqueó el reanude automático, reanudar aquí
    this.checkInterventionAndResumeBgm();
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

