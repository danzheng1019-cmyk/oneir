(() => {
  const VOICE_LABELS = {
    wanfeng: "晚风轻语",
    shenlin: "深林低语",
    yuese: "月色柔声",
  };
  const AMBIENT_LABELS = {
    brown: "暖棕噪陪伴",
    rain: "极轻夜雨陪伴",
    tide: "远岸潮汐陪伴",
    silent: "静谧陪伴",
  };

  const state = {
    screen: "handoff",
    selectedStates: ["脑子停不下来"],
    voiceId: "wanfeng",
    ambient: "brown",
    timerMin: 15,
    wakeStatus: "有梦",
    currentHandoff: null,
    activeDream: null,
    dreams: [],
    calendar: null,
    stats: null,
    preludes: {},
    preludeStanzas: [
      "先闭上眼，把手机轻轻放到枕边……",
      "深深吸一口气，再慢慢呼出来……今天的事，已经交给夜晚了……",
    ],
    lanUrl: window.location.origin,
    ttsInfo: null,
    legacySamples: [],
    // Dual-stage <0.2s instant bedtime playback state
    stage: "idle", // "idle" | "prelude" | "waiting_main" | "main" | "ambient_only"
    queuedMainHandoff: null,
    handoffReqSeq: 0,
    nextTrackTimer: null,
    // Continuous sleep timer & smooth 30s fade-out state
    sessionActive: false,
    timerEndsAt: 0,
    fadeDurationSec: 30,
    fadeScale: 1.0,
    countdownInterval: null,
  };

  let API_ORIGIN = "";
  let apiOriginReady = null;
  function resolveApiOrigin() {
    if (!window.location.hostname.endsWith("github.io")) return Promise.resolve("");
    if (API_ORIGIN) return Promise.resolve(API_ORIGIN);
    if (!apiOriginReady) {
      apiOriginReady = fetch("./cloud-api.json?t=" + Date.now(), { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : {}))
        .then((d) => {
          API_ORIGIN = String(d?.api_origin || "").replace(/\/+$/, "");
          const exp = document.getElementById("exportDreamsLink");
          if (exp && API_ORIGIN) exp.href = API_ORIGIN + "/api/dreams/export.md";
          return API_ORIGIN;
        })
        .catch(() => "");
    }
    return apiOriginReady;
  }
  function apiUrl(p) {
    if (!p) return "";
    if (/^https?:\/\//.test(p) || p.startsWith("./")) return p;
    // On GitHub Pages CDN, static instant preludes live locally at ./preludes/<name>.mp3 for <20ms zero-wait playback!
    if (window.location.hostname.endsWith("github.io") && p.startsWith("/audio/generated/prelude-instant-")) {
      return "./preludes/" + p.split("/").pop();
    }
    return API_ORIGIN ? API_ORIGIN + p : p;
  }

  // Register Service Worker for standalone fullscreen PWA & cached instant preludes
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }

  // Procedural WebAudio studio ambient generator (warm brown noise / gentle night rain / slow tide)
  let audioCtx = null;
  let ambientGain = null;
  let ambientFilter = null;
  let ambientSource = null;
  let tideLfo = null;
  let tideLfoGain = null;

  function targetAmbientGain() {
    const vol = Number(document.getElementById("ambientVol").value || 0) / 100;
    return Math.max(0.0001, vol * 0.18 * state.fadeScale);
  }

  function updateAmbientFilter() {
    if (!ambientFilter || !audioCtx) return;
    if (state.ambient === "rain") {
      ambientFilter.frequency.setTargetAtTime(820, audioCtx.currentTime, 0.4);
    } else if (state.ambient === "tide") {
      ambientFilter.frequency.setTargetAtTime(420, audioCtx.currentTime, 0.4);
    } else {
      ambientFilter.frequency.setTargetAtTime(320, audioCtx.currentTime, 0.4);
    }
    if (tideLfoGain && audioCtx) {
      tideLfoGain.gain.setTargetAtTime(state.ambient === "tide" ? 190 : 0, audioCtx.currentTime, 0.4);
    }
  }

  function ensureAmbient(playing) {
    const vol = Number(document.getElementById("ambientVol").value || 0) / 100;
    if (!playing || state.ambient === "silent" || vol <= 0.005) {
      if (ambientGain && audioCtx) {
        ambientGain.gain.setTargetAtTime(0.0001, audioCtx.currentTime, 0.45);
      }
      return;
    }
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!audioCtx) {
        audioCtx = new AC();
        const bufferSize = audioCtx.sampleRate * 5;
        const buffer = audioCtx.createBuffer(1, bufferSize, audioCtx.sampleRate);
        const out = buffer.getChannelData(0);
        let lastOut = 0.0;
        for (let i = 0; i < bufferSize; i++) {
          const white = Math.random() * 2 - 1;
          out[i] = (lastOut + 0.02 * white) / 1.02;
          lastOut = out[i];
          out[i] *= 1.85;
        }
        ambientSource = audioCtx.createBufferSource();
        ambientSource.buffer = buffer;
        ambientSource.loop = true;

        ambientFilter = audioCtx.createBiquadFilter();
        ambientFilter.type = "lowpass";
        ambientFilter.frequency.value = 340;

        // Gentle 0.11Hz ocean wave LFO when "tide" is chosen
        tideLfo = audioCtx.createOscillator();
        tideLfo.frequency.value = 0.11;
        tideLfoGain = audioCtx.createGain();
        tideLfoGain.gain.value = 0;
        tideLfo.connect(tideLfoGain);
        tideLfoGain.connect(ambientFilter.frequency);
        tideLfo.start();

        ambientGain = audioCtx.createGain();
        ambientGain.gain.value = 0.0001;
        ambientSource.connect(ambientFilter);
        ambientFilter.connect(ambientGain);
        ambientGain.connect(audioCtx.destination);
        ambientSource.start();
      }
      if (audioCtx.state === "suspended") audioCtx.resume();
      updateAmbientFilter();
      ambientGain.gain.setTargetAtTime(targetAmbientGain(), audioCtx.currentTime, 0.55);
    } catch {
      /* WebAudio requires user gesture */
    }
  }

  const shell = document.getElementById("appShell");
  const subtitleEl = document.getElementById("screenSubtitle");
  const subtitles = { handoff: "夜间交接", player: "低唤醒入梦", morning: "晨起记梦" };

  function switchScreen(target) {
    state.screen = target;
    shell.dataset.screen = target;
    subtitleEl.textContent = subtitles[target] || "一梦";
    document.querySelectorAll(".screen").forEach((el) => {
      el.classList.toggle("active", el.id === `screen-${target}`);
    });
    document.querySelectorAll(".nav-tab").forEach((el) => {
      el.classList.toggle("active", el.dataset.target === target);
    });
  }

  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchScreen(btn.dataset.target));
  });

  // State chips (max 2 selected)
  document.querySelectorAll("#stateGrid .state-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      const val = btn.dataset.state;
      if (state.selectedStates.includes(val)) {
        if (state.selectedStates.length > 1) {
          state.selectedStates = state.selectedStates.filter((x) => x !== val);
        }
      } else {
        if (state.selectedStates.length >= 2) state.selectedStates.shift();
        state.selectedStates.push(val);
      }
      document.querySelectorAll("#stateGrid .state-chip").forEach((b) => {
        b.classList.toggle("selected", state.selectedStates.includes(b.dataset.state));
      });
    });
  });

  function updateVoiceAndAmbientLabel() {
    const vName = VOICE_LABELS[state.voiceId] || "晚风轻语";
    const aName = AMBIENT_LABELS[state.ambient] || "暖棕噪陪伴";
    document.getElementById("playerVoiceMeta").textContent = `${vName} · ${aName}`;
  }

  function bindSegmented(rowId, key, attr, onChange) {
    document.querySelectorAll(`#${rowId} .seg-btn`).forEach((btn) => {
      btn.addEventListener("click", () => {
        state[key] = btn.dataset[attr];
        document.querySelectorAll(`#${rowId} .seg-btn`).forEach((b) => {
          b.classList.toggle("selected", b === btn);
        });
        if (onChange) onChange(state[key]);
      });
    });
  }
  bindSegmented("voiceRow", "voiceId", "voice", () => updateVoiceAndAmbientLabel());
  bindSegmented("ambientRow", "ambient", "ambient", () => {
    updateVoiceAndAmbientLabel();
    if (state.sessionActive) ensureAmbient(true);
  });
  bindSegmented("timerRow", "timerMin", "min", (m) => {
    state.timerMin = Number(m);
    resetSleepCountdown(state.timerMin * 60, 30);
  });

  // Wake status chips
  document.querySelectorAll("#wakeRow .wake-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.wakeStatus = btn.dataset.wake;
      document.querySelectorAll("#wakeRow .wake-chip").forEach((b) => {
        b.classList.toggle("selected", b === btn);
      });
    });
  });

  // Optional Web Speech API voice capture
  function bindVoiceInput(btnId, labelId, inputId, idleText) {
    const btn = document.getElementById(btnId);
    const label = document.getElementById(labelId);
    const input = document.getElementById(inputId);
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    let rec = null;
    btn.addEventListener("click", () => {
      if (!SR) {
        input.focus();
        label.textContent = "请直接轻敲文字";
        setTimeout(() => (label.textContent = idleText), 1800);
        return;
      }
      if (rec) {
        rec.stop();
        rec = null;
        return;
      }
      rec = new SR();
      rec.lang = "zh-CN";
      rec.interimResults = false;
      btn.classList.add("recording");
      label.textContent = "正在静听…";
      rec.onresult = (ev) => {
        const transcript = ev.results?.[0]?.[0]?.transcript || "";
        if (transcript) {
          input.value = (input.value ? input.value + " " : "") + transcript;
        }
      };
      rec.onend = () => {
        btn.classList.remove("recording");
        label.textContent = idleText;
        rec = null;
      };
      rec.onerror = () => {
        btn.classList.remove("recording");
        label.textContent = "改用文字";
        setTimeout(() => (label.textContent = idleText), 1800);
        rec = null;
      };
      rec.start();
    });
  }
  bindVoiceInput("handoffVoiceBtn", "handoffVoiceLabel", "handoffInput", "点一下轻声说");
  bindVoiceInput("dreamVoiceBtn", "dreamVoiceLabel", "dreamInput", "语音说一句");

  // Crisis banner
  const crisisBanner = document.getElementById("crisisBanner");
  const crisisText = document.getElementById("crisisText");
  document.getElementById("closeCrisisBtn").addEventListener("click", () => {
    crisisBanner.classList.add("hidden");
  });
  function showCrisis(msg) {
    crisisText.textContent = msg;
    crisisBanner.classList.remove("hidden");
  }

  // Player & iOS/macOS Lock-Screen MediaSession wiring
  const sleepAudio = document.getElementById("sleepAudio");
  const playPauseBtn = document.getElementById("playPauseBtn");
  const playIcon = document.getElementById("playIcon");
  const haloProgress = document.getElementById("haloProgress");
  const playerTime = document.getElementById("playerTime");
  const whisperLine = document.getElementById("whisperLine");
  const timerCountdownEl = document.getElementById("timerCountdown");

  function fmtTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return "00:00";
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  function syncMediaSession(titleText) {
    if (!("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: titleText || document.getElementById("playerTitle").textContent || "晚风交接 · 安心入梦",
        artist: `${VOICE_LABELS[state.voiceId] || "晚风轻语"} · 一梦 Oneir`,
        album: "枕边低唤醒伴睡",
        artwork: [
          { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
          { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
        ],
      });
      navigator.mediaSession.playbackState = state.sessionActive ? "playing" : "paused";
    } catch {
      /* ignore unsupported MediaMetadata environments */
    }
  }

  if ("mediaSession" in navigator) {
    const safeHandler = (action, fn) => {
      try { navigator.mediaSession.setActionHandler(action, fn); } catch {}
    };
    safeHandler("play", () => resumeSleepSession());
    safeHandler("pause", () => pauseSleepSession());
    safeHandler("stop", () => stopSleepSessionCompletely());
    safeHandler("seekbackward", (details) => {
      const offset = details?.seekOffset || 15;
      sleepAudio.currentTime = Math.max(0, (sleepAudio.currentTime || 0) - offset);
    });
    safeHandler("seekforward", (details) => {
      const offset = details?.seekOffset || 15;
      sleepAudio.currentTime = Math.min(sleepAudio.duration || 600, (sleepAudio.currentTime || 0) + offset);
    });
  }

  function resetSleepCountdown(totalSeconds, fadeSec = 30) {
    state.fadeDurationSec = Math.max(2, fadeSec);
    state.fadeScale = 1.0;
    sleepAudio.volume = 1.0;
    state.timerEndsAt = Date.now() + totalSeconds * 1000;
    if (ambientGain && audioCtx && state.sessionActive) {
      ambientGain.gain.setTargetAtTime(targetAmbientGain(), audioCtx.currentTime, 0.25);
    }
    updateCountdownTick();
    if (state.countdownInterval) clearInterval(state.countdownInterval);
    state.countdownInterval = setInterval(updateCountdownTick, 250);
  }

  function updateCountdownTick() {
    if (!state.sessionActive) {
      timerCountdownEl.textContent = `睡眠定时 ${state.timerMin} 分钟`;
      return;
    }
    const remainSec = Math.max(0, (state.timerEndsAt - Date.now()) / 1000);
    if (remainSec <= 0.05) {
      // Smoothly reached zero -> shut down audio gently
      sleepAudio.volume = 0;
      state.fadeScale = 0;
      stopSleepSessionCompletely(true);
      timerCountdownEl.textContent = "已轻柔渐弱至静默 · 晚安";
      whisperLine.textContent = "夜色已完全安静下来，安心睡吧。";
      return;
    }
    if (remainSec <= state.fadeDurationSec) {
      // Exponential/quadratic smooth volume curve down to zero
      const linear = remainSec / state.fadeDurationSec;
      state.fadeScale = Math.max(0, Math.min(1, linear * linear));
      sleepAudio.volume = state.fadeScale;
      if (ambientGain && audioCtx) {
        ambientGain.gain.setTargetAtTime(targetAmbientGain(), audioCtx.currentTime, 0.15);
      }
      timerCountdownEl.textContent = `轻柔渐弱中 ${fmtTime(Math.ceil(remainSec))}`;
    } else {
      state.fadeScale = 1.0;
      if (sleepAudio.volume < 0.99) sleepAudio.volume = 1.0;
      timerCountdownEl.textContent = `陪伴剩余 ${fmtTime(Math.ceil(remainSec))}`;
    }
  }

  function stopSleepSessionCompletely(fromTimer = false) {
    state.sessionActive = false;
    if (state.nextTrackTimer) {
      clearTimeout(state.nextTrackTimer);
      state.nextTrackTimer = null;
    }
    if (state.countdownInterval) {
      clearInterval(state.countdownInterval);
      state.countdownInterval = null;
    }
    sleepAudio.pause();
    ensureAmbient(false);
    playIcon.textContent = "▶";
    if (!fromTimer) {
      state.fadeScale = 1.0;
      sleepAudio.volume = 1.0;
      timerCountdownEl.textContent = `已暂停 · 定时 ${state.timerMin} 分钟`;
    }
    syncMediaSession();
  }

  function pauseSleepSession() {
    stopSleepSessionCompletely(false);
  }

  function resumeSleepSession() {
    state.sessionActive = true;
    state.fadeScale = 1.0;
    sleepAudio.volume = 1.0;
    playIcon.textContent = "❚❚";
    ensureAmbient(true);
    resetSleepCountdown(state.timerMin * 60, 30);
    if (sleepAudio.src && state.stage !== "ambient_only" && state.stage !== "waiting_main") {
      sleepAudio.play().catch(() => {});
    }
    syncMediaSession();
  }

  // Expose deterministic helper for automated verification of smooth timer fade-out
  window.__oneirStartShortFadeForTest = (totalSec = 3, fadeSec = 2.5) => {
    state.sessionActive = true;
    ensureAmbient(true);
    resetSleepCountdown(totalSec, fadeSec);
  };

  function applyHandoffMetadata(handoff) {
    if (!handoff) return;
    state.currentHandoff = handoff;
    if (handoff.voice_id) state.voiceId = handoff.voice_id;
    if (handoff.ambient) state.ambient = handoff.ambient;
    const sc = handoff.script || {};
    const au = handoff.audio || {};
    document.getElementById("handoffAckText").textContent =
      sc.handoff_ack || "今晚的事已经收进床头盒，现在只剩休息。";
    document.getElementById("playerTitle").textContent =
      sc.title || "晚风交接 · 安心入梦";
    updateVoiceAndAmbientLabel();

    // Keep technical model details exclusively inside the hidden settings sheet!
    const llmModel = sc.llm_meta?.model || "本地温和守护";
    const ttsProvider = au.provider || state.ttsInfo?.active_provider || "neural";
    document.getElementById("hiddenEngineDetail").textContent =
      `当前会话引导词生成：${llmModel} · 人声合成通道：${ttsProvider}。睡前主界面已隐藏全部技术标签。`;

    if (au.audio_url) {
      document.getElementById("newCompareAudio").src = apiUrl(au.audio_url);
    }
    syncMediaSession(sc.title);
    renderLastNightHandoff();
  }

  function playMainPersonalizedTrack(handoff) {
    if (!handoff?.audio?.audio_url) return;
    applyHandoffMetadata(handoff);
    state.stage = "main";
    state.queuedMainHandoff = null;
    const stanzas = handoff.script?.stanzas || [];
    if (stanzas.length) whisperLine.textContent = stanzas[0];
    sleepAudio.src = apiUrl(handoff.audio.audio_url);
    sleepAudio.volume = state.fadeScale;
    sleepAudio.load();
    if (state.sessionActive) {
      sleepAudio.play().catch(() => {});
    }
  }

  function loadHandoffIntoPlayer(handoff, autoPlay = false) {
    if (!handoff) return;
    applyHandoffMetadata(handoff);
    const stanzas = handoff.script?.stanzas || [];
    if (stanzas.length) whisperLine.textContent = stanzas[0];
    if (handoff.audio?.audio_url) {
      state.stage = "main";
      sleepAudio.src = apiUrl(handoff.audio.audio_url);
      sleepAudio.load();
      if (autoPlay) {
        state.sessionActive = true;
        playIcon.textContent = "❚❚";
        ensureAmbient(true);
        resetSleepCountdown(state.timerMin * 60, 30);
        sleepAudio.play().catch(() => {});
        syncMediaSession(handoff.script?.title);
      }
    }
  }

  sleepAudio.addEventListener("play", () => {
    state.sessionActive = true;
    playIcon.textContent = "❚❚";
    ensureAmbient(true);
    if (!state.countdownInterval) {
      resetSleepCountdown(state.timerMin * 60, 30);
    }
    syncMediaSession();
  });

  sleepAudio.addEventListener("ended", () => {
    if (!state.sessionActive) return;
    if (state.stage === "prelude") {
      // Prelude finished! Check if personalized AI track has arrived yet:
      if (state.queuedMainHandoff) {
        const nextHandoff = state.queuedMainHandoff;
        state.queuedMainHandoff = null;
        whisperLine.textContent = "呼吸慢慢沉下来……";
        state.nextTrackTimer = setTimeout(() => {
          if (state.sessionActive) playMainPersonalizedTrack(nextHandoff);
        }, 1600);
      } else {
        // Keep warm rain/brown noise flowing seamlessly until main track arrives
        state.stage = "waiting_main";
        whisperLine.textContent = "夜色底声正轻柔护航，下一段引导马上接上……";
      }
      return;
    }
    // Main voice track finished -> DO NOT cut off ambient soundscape! Keep escorting until timer fades out!
    state.stage = "ambient_only";
    haloProgress.style.strokeDashoffset = "0";
    whisperLine.textContent = "人声已轻轻退远，夜色底声继续陪你入睡……";
  });

  sleepAudio.addEventListener("timeupdate", () => {
    const dur = sleepAudio.duration || (state.stage === "prelude" ? 12 : state.currentHandoff?.audio?.est_duration_sec || 60);
    const cur = sleepAudio.currentTime || 0;
    const ratio = Math.min(1, cur / Math.max(dur, 1));
    haloProgress.style.strokeDashoffset = String(578 * (1 - ratio));
    playerTime.textContent = `${fmtTime(cur)} / ${fmtTime(dur)}`;
    const stanzas = state.stage === "prelude"
      ? state.preludeStanzas
      : (state.currentHandoff?.script?.stanzas || []);
    if (stanzas.length) {
      const idx = Math.min(stanzas.length - 1, Math.floor(ratio * stanzas.length));
      whisperLine.textContent = stanzas[idx];
    }
    if ("mediaSession" in navigator && Number.isFinite(sleepAudio.duration) && sleepAudio.duration > 0) {
      try {
        navigator.mediaSession.setPositionState({
          duration: sleepAudio.duration,
          playbackRate: sleepAudio.playbackRate || 1,
          position: Math.min(sleepAudio.duration, cur),
        });
      } catch {}
    }
  });

  sleepAudio.addEventListener("loadedmetadata", () => {
    playerTime.textContent = `00:00 / ${fmtTime(sleepAudio.duration)}`;
  });

  playPauseBtn.addEventListener("click", () => {
    if (state.sessionActive) {
      pauseSleepSession();
      return;
    }
    if (!sleepAudio.src) {
      document.getElementById("midnightQuickBtn").click();
      return;
    }
    resumeSleepSession();
  });

  document.getElementById("seekBackBtn").addEventListener("click", () => {
    sleepAudio.currentTime = Math.max(0, (sleepAudio.currentTime || 0) - 15);
  });
  document.getElementById("seekFwdBtn").addEventListener("click", () => {
    sleepAudio.currentTime = Math.min(sleepAudio.duration || 600, (sleepAudio.currentTime || 0) + 15);
  });
  document.getElementById("ambientVol").addEventListener("input", (e) => {
    document.getElementById("ambientVolVal").textContent = `${e.target.value}%`;
    if (state.sessionActive) ensureAmbient(true);
  });

  // Blackout dim mode
  const blackoutVeil = document.getElementById("blackoutVeil");
  document.getElementById("dimModeBtn").addEventListener("click", () => blackoutVeil.classList.remove("hidden"));
  blackoutVeil.addEventListener("click", () => blackoutVeil.classList.add("hidden"));
  document.getElementById("toMorningBtn").addEventListener("click", () => switchScreen("morning"));

  // ================= <0.2s INSTANT BEDTIME START (ZERO WAITING IN DARK!) =================
  const startSleepBtn = document.getElementById("startSleepBtn");
  startSleepBtn.addEventListener("click", async () => {
    const t0 = performance.now();
    const handoffText = document.getElementById("handoffInput").value.trim();
    const reqSeq = ++state.handoffReqSeq;
    state.queuedMainHandoff = null;
    if (state.nextTrackTimer) clearTimeout(state.nextTrackTimer);

    // 1. Instant synchronous Screen 2 switch + warm ambient fade-in + cached breath prelude (<0.2s!)
    state.sessionActive = true;
    state.stage = "prelude";
    updateVoiceAndAmbientLabel();
    document.getElementById("playerTitle").textContent = "枕边呼吸 · 正在接住今晚";
    document.getElementById("handoffAckText").textContent = handoffText
      ? "今晚放进盒子的事已收好，天亮之前不用再想它。"
      : "今晚的思绪已经交给夜色，现在只剩呼吸与休息。";
    whisperLine.textContent = state.preludeStanzas[0];
    playIcon.textContent = "❚❚";

    switchScreen("player");
    ensureAmbient(true);
    resetSleepCountdown(state.timerMin * 60, 30);

    const preludeUrl =
      state.preludes[state.voiceId] ||
      state.preludes.wanfeng ||
      Object.values(state.preludes)[0] ||
      "";
    if (preludeUrl) {
      sleepAudio.src = apiUrl(preludeUrl);
      sleepAudio.volume = 1.0;
      sleepAudio.play().catch(() => {});
    }
    window.__oneirLastStartLatencyMs = Math.round(performance.now() - t0);
    syncMediaSession("枕边呼吸 · 夜间交接");

    // 2. Parallel background personalized AI script + neural voice synthesis -> seamless queue
    try {
      await resolveApiOrigin();
      const res = await fetch(apiUrl("/api/handoff"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          states: state.selectedStates,
          handoff_text: handoffText,
          voice_id: state.voiceId,
          ambient: state.ambient,
        }),
      }).then((r) => r.json());

      if (reqSeq !== state.handoffReqSeq) return;
      if (res.crisis_detected) {
        stopSleepSessionCompletely(false);
        switchScreen("handoff");
        showCrisis(res.message);
        return;
      }

      applyHandoffMetadata(res);
      refreshStateQuietly();

      if (!state.sessionActive) {
        // User paused while waiting; load track ready for resume
        state.stage = "main";
        sleepAudio.src = apiUrl(res.audio?.audio_url || "");
        return;
      }

      if (state.stage === "prelude" && !sleepAudio.paused && !sleepAudio.ended) {
        // Queue seamlessly behind the gentle opening prelude!
        state.queuedMainHandoff = res;
      } else {
        // Prelude already finished -> seamlessly glide into personalized track now
        playMainPersonalizedTrack(res);
      }
    } catch {
      // Even if network hiccups, prelude + ambient soundscape keep guarding sleep smoothly
      document.getElementById("handoffAckText").textContent =
        "夜色底声正持续陪你休息，可安心闭眼。";
    }
  });

  // Quick midnight return (<1s cached neural audio)
  document.getElementById("midnightQuickBtn").addEventListener("click", async () => {
    const btn = document.getElementById("midnightQuickBtn");
    btn.disabled = true;
    state.voiceId = "yuese";
    switchScreen("player");
    state.sessionActive = true;
    ensureAmbient(true);
    resetSleepCountdown(state.timerMin * 60, 30);
    try {
      await resolveApiOrigin();
      const res = await fetch(apiUrl("/api/midnight-return"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ voice_id: "yuese" }),
      }).then((r) => r.json());
      loadHandoffIntoPlayer(res, true);
      refreshStateQuietly();
    } finally {
      btn.disabled = false;
    }
  });

  // ================= SCREEN 3: MORNING CONTINUITY, CALENDAR & OBSIDIAN =================
  function renderLastNightHandoff() {
    const box = document.getElementById("lastNightBox");
    const txt = document.getElementById("lastNightText");
    const btn = document.getElementById("resolveHandoffBtn");
    const h = state.currentHandoff;
    if (!h || (!h.handoff_text && !(h.states && h.states.length))) {
      box.classList.add("hidden");
      return;
    }
    box.classList.remove("hidden");
    const summary = h.handoff_text && h.handoff_text !== "半夜一键回睡"
      ? `「${h.handoff_text}」`
      : `昨晚状态：${(h.states || []).join(" · ")}`;
    txt.textContent = summary;
    if (h.resolved_at) {
      btn.textContent = "✓ 白天已安顿";
      btn.classList.add("resolved");
      btn.disabled = true;
    } else {
      btn.textContent = "标记白天已安顿";
      btn.classList.remove("resolved");
      btn.disabled = false;
    }
  }

  document.getElementById("resolveHandoffBtn").addEventListener("click", async () => {
    const h = state.currentHandoff;
    if (!h?.id) return;
    await resolveApiOrigin();
    const updated = await fetch(apiUrl(`/api/handoffs/${h.id}/resolve`), { method: "POST" }).then((r) => r.json());
    if (updated?.id) {
      state.currentHandoff = updated;
      renderLastNightHandoff();
    }
  });

  function renderDreamCard(record) {
    const card = record?.card;
    if (!card) return;
    state.activeDream = record;
    document.getElementById("activeDreamCard").classList.remove("hidden");
    document.getElementById("cardMood").textContent = card.mood_tag || "温和余韵";
    document.getElementById("cardTitle").textContent = card.title || "晨间梦境片段";
    const dateLabel = (record.created_at || "").slice(0, 10);
    document.getElementById("cardDateBadge").textContent = dateLabel ? `${dateLabel} · 温和整理` : "晨间温和整理";
    document.getElementById("cardOriginal").textContent = `「${record.dream_text}」`;
    document.getElementById("cardScience").textContent = card.sleep_science || "";
    document.getElementById("cardPsyA").textContent = card.psychology_lens_a || "";
    document.getElementById("cardPsyB").textContent = card.psychology_lens_b || "";
    document.getElementById("cardCulture").textContent = card.cultural_metaphor || "";
    document.getElementById("cardTakeaway").textContent = card.takeaway || "";
    document.getElementById("cardAuthority").textContent = `${card.authority_note || ""} ${card.disclaimer || ""}`;
    const obsBtn = document.getElementById("saveObsidianBtn");
    obsBtn.textContent = "存入知识库梦境笔记";
    obsBtn.disabled = false;

    const tagsEl = document.getElementById("cardTags");
    tagsEl.innerHTML = "";
    (card.tags || []).forEach((t) => {
      const span = document.createElement("span");
      span.className = "dream-tag";
      span.textContent = `# ${t}`;
      tagsEl.appendChild(span);
    });
  }

  document.getElementById("saveObsidianBtn").addEventListener("click", async () => {
    if (!state.activeDream?.id) return;
    const btn = document.getElementById("saveObsidianBtn");
    btn.disabled = true;
    btn.textContent = "正在写入知识库…";
    try {
      await resolveApiOrigin();
      const res = await fetch(apiUrl(`/api/dreams/${state.activeDream.id}/save-obsidian`), {
        method: "POST",
      }).then((r) => r.json());
      if (res.saved) {
        btn.textContent = `✓ 已存入 睡眠/梦境笔记/${res.filename}`;
      } else {
        btn.textContent = "保存未完成，请重试";
        btn.disabled = false;
      }
    } catch {
      btn.textContent = "保存未完成，请重试";
      btn.disabled = false;
    }
  });

  function renderCalendar() {
    const cal = state.calendar;
    const stats = state.stats || {};
    const grid = document.getElementById("calendarGrid");
    if (!cal || !grid) return;
    document.getElementById("calendarMonthTitle").textContent = `${cal.month_label} · 睡眠与梦境月历`;
    const nights = stats.unique_nights || stats.total_nights || 0;
    const dreamsCount = stats.total_dreams || 0;
    document.getElementById("calendarStatsText").textContent =
      nights || dreamsCount
        ? `已温柔陪伴 ${nights} 晚 · 留存 ${dreamsCount} 份梦境手札（不计断签，随时回来）`
        : "每一晚睡前交接与晨起记梦，都会点亮当日月灯";

    grid.innerHTML = "";
    const offset = Number(cal.weekday_offset || 0);
    for (let i = 0; i < offset; i++) {
      const pad = document.createElement("span");
      pad.className = "cal-cell empty";
      grid.appendChild(pad);
    }
    (cal.days || []).forEach((d) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className =
        "cal-cell" +
        (d.is_today ? " is-today" : "") +
        (d.has_handoff ? " has-handoff" : "") +
        (d.has_dream ? " has-dream" : "");
      btn.disabled = !d.dream_id;
      if (d.title) btn.title = `${d.date} · ${d.title}`;
      btn.innerHTML = `
        <span class="cal-num">${d.day}</span>
        <span class="cal-dots">
          ${d.has_handoff ? '<i class="dot-night"></i>' : ""}
          ${d.has_dream ? '<i class="dot-dream"></i>' : ""}
        </span>
      `;
      if (d.dream_id) {
        btn.addEventListener("click", () => {
          const found = state.dreams.find((x) => x.id === d.dream_id);
          if (found) {
            renderDreamCard(found);
            document.getElementById("activeDreamCard").scrollIntoView({ behavior: "smooth", block: "nearest" });
          }
        });
      }
      grid.appendChild(btn);
    });
  }

  function renderArchive() {
    const list = document.getElementById("dreamArchiveList");
    if (!state.dreams.length) {
      list.innerHTML = '<p class="empty-hint">还没有梦境记录。醒来写下一句话，它会悄悄留在本地。</p>';
      return;
    }
    list.innerHTML = "";
    state.dreams.forEach((d) => {
      const row = document.createElement("div");
      row.className = "archive-item";
      const main = document.createElement("button");
      main.type = "button";
      main.className = "archive-main";
      main.innerHTML = `<span class="archive-title">${escapeHtml(d.card?.title || d.dream_text)}</span>
        <span class="archive-meta">${escapeHtml(d.created_at.slice(0, 10))} · ${escapeHtml(d.wake_status)} · ${escapeHtml(d.card?.mood_tag || "")}</span>`;
      main.addEventListener("click", () => renderDreamCard(d));

      const del = document.createElement("button");
      del.type = "button";
      del.className = "del-btn";
      del.textContent = "删除";
      del.addEventListener("click", async () => {
        await resolveApiOrigin();
        await fetch(apiUrl(`/api/dreams/${d.id}`), { method: "DELETE" });
        state.dreams = state.dreams.filter((x) => x.id !== d.id);
        renderArchive();
        refreshStateQuietly();
      });
      row.appendChild(main);
      row.appendChild(del);
      list.appendChild(row);
    });
  }

  function escapeHtml(s) {
    return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  const submitDreamBtn = document.getElementById("submitDreamBtn");
  submitDreamBtn.addEventListener("click", async () => {
    const text = document.getElementById("dreamInput").value.trim();
    if (!text) {
      document.getElementById("dreamInput").focus();
      return;
    }
    const label = document.getElementById("submitDreamLabel");
    submitDreamBtn.disabled = true;
    label.textContent = "正在为你温和整理梦境…";
    try {
      await resolveApiOrigin();
      const res = await fetch(apiUrl("/api/dreams"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dream_text: text, wake_status: state.wakeStatus }),
      }).then((r) => r.json());
      if (res.crisis_detected) {
        showCrisis(res.message);
        return;
      }
      if (res.id) {
        state.dreams.unshift(res);
        renderDreamCard(res);
        renderArchive();
        document.getElementById("dreamInput").value = "";
        refreshStateQuietly();
      }
    } finally {
      submitDreamBtn.disabled = false;
      label.textContent = "温和整理成梦境卡";
    }
  });

  // 📱 Bedside iPhone QR Dialog & Hidden Settings Sheet
  const qrDialog = document.getElementById("qrDialog");
  const compareDialog = document.getElementById("compareDialog");

  document.getElementById("phoneQrBtn").addEventListener("click", async () => {
    await resolveApiOrigin();
    const url = state.lanUrl || window.location.href.split("#")[0];
    document.getElementById("lanUrlText").textContent = url;
    document.getElementById("lanQrImg").src = apiUrl(`/api/qr.svg?url=${encodeURIComponent(url)}`);
    qrDialog.showModal();
  });
  document.getElementById("closeQrBtn").addEventListener("click", () => qrDialog.close());
  document.getElementById("copyLanUrlBtn").addEventListener("click", async () => {
    const btn = document.getElementById("copyLanUrlBtn");
    try {
      await navigator.clipboard.writeText(state.lanUrl || window.location.origin);
      btn.textContent = "已复制";
      setTimeout(() => (btn.textContent = "复制链接"), 1600);
    } catch {
      btn.textContent = "请长按网址复制";
    }
  });

  document.getElementById("settingsBtn").addEventListener("click", () => compareDialog.showModal());
  document.getElementById("closeCompareBtn").addEventListener("click", () => compareDialog.close());

  async function refreshStateQuietly() {
    try {
      await resolveApiOrigin();
      const data = await fetch(apiUrl("/api/state")).then((r) => r.json());
      state.calendar = data.calendar || state.calendar;
      state.stats = data.stats || state.stats;
      renderCalendar();
    } catch {}
  }

  // Bootstrap real state from SQLite + preload default instant prelude track
  async function boot() {
    await resolveApiOrigin();
    const data = await fetch(apiUrl("/api/state")).then((r) => r.json());
    state.lanUrl = data.cloud_url || data.lan_url || window.location.href.split("#")[0];
    state.preludes = data.preludes || {};
    if (Array.isArray(data.prelude_stanzas) && data.prelude_stanzas.length) {
      state.preludeStanzas = data.prelude_stanzas;
    }
    state.calendar = data.calendar || null;
    state.stats = data.stats || null;
    state.ttsInfo = data.tts;
    state.dreams = data.dreams || [];
    state.legacySamples = data.legacy_aiff_samples || [];

    // Warm-preload instant prelude audio so clicking "开始入梦" plays in <50ms!
    Object.values(state.preludes).forEach((url) => {
      if (url) fetch(apiUrl(url)).catch(() => {});
    });

    document.getElementById("routeActiveLabel").textContent = data.tts?.active_label || "";
    const pills = document.getElementById("providerPills");
    pills.innerHTML = "";
    [
      ["elevenlabs", "ElevenLabs"],
      ["minimax", "MiniMax Speech"],
      ["doubao", "豆包超拟人"],
      ["edge_neural", "低唤醒神经语音"],
    ].forEach(([k, name]) => {
      const el = document.createElement("span");
      el.className = "prov-pill" + (data.tts?.configured?.[k] ? " on" : "");
      el.textContent = `${data.tts?.configured?.[k] ? "✓ " : ""}${name}`;
      pills.appendChild(el);
    });

    if (state.legacySamples.length) {
      const preferred = state.legacySamples.find((s) => s.name.includes("body-tension")) || state.legacySamples[0];
      document.getElementById("legacyCompareAudio").src = apiUrl(preferred.url);
    }
    if (data.latest_handoff) {
      loadHandoffIntoPlayer(data.latest_handoff, false);
    }
    if (state.dreams.length) {
      renderDreamCard(state.dreams[0]);
    }
    renderLastNightHandoff();
    renderCalendar();
    renderArchive();
  }

  boot().catch(() => {});
})();
