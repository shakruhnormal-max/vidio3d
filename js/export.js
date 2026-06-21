/* ============================================================
   EXPORT.JS  —  MP4 (ffmpeg.wasm) / GIF (gif.js) экспорт
   + выбор диапазона: весь таймлайн или кастомный отрезок
   ============================================================ */
window.Export = (function () {

  /* ── DOM ── */
  const modal     = document.getElementById('export-modal');
  const pbar      = document.getElementById('export-pbar');
  const statusEl  = document.getElementById('export-status');
  const progressW = document.getElementById('export-progress');

  /* ── Состояние ── */
  let _aborted  = false;
  let _ffmpegLoaded = false;
  let _ffmpeg   = null;

  /* ══════════════════════════════════════════════
     ОТКРЫТИЕ МОДАЛКИ
  ══════════════════════════════════════════════ */
  document.getElementById('export-btn').addEventListener('click', () => {
    if (!App.state.videoLoaded) { alert('Сначала загрузите видео.'); return; }
    _syncRangeUI();
    progressW.style.display = 'none';
    pbar.value = 0;
    statusEl.textContent = '';
    _aborted = false;
    modal.classList.add('open');
  });

  /* Синхронизируем дефолтный диапазон с длиной видео */
  function _syncRangeUI() {
    const dur = App.state.videoDuration || 0;
    document.getElementById('exp-range-end').value   = dur.toFixed(2);
    document.getElementById('exp-range-end').max     = dur.toFixed(2);
    document.getElementById('exp-range-start').max   = dur.toFixed(2);
    document.getElementById('exp-range-start').value = '0';
    _onRangeModeChange();
  }

  /* Показываем/скрываем поля кастомного диапазона */
  function _onRangeModeChange() {
    const mode = document.querySelector('input[name="exp-range"]:checked').value;
    document.getElementById('exp-custom-range').style.display =
      mode === 'custom' ? 'flex' : 'none';
  }
  document.querySelectorAll('input[name="exp-range"]').forEach(r =>
    r.addEventListener('change', _onRangeModeChange)
  );

  /* ══════════════════════════════════════════════
     ЗАКРЫТИЕ / ОТМЕНА
  ══════════════════════════════════════════════ */
  document.getElementById('exp-cancel-btn').addEventListener('click', () => {
    _aborted = true;
    modal.classList.remove('open');
  });

  /* ══════════════════════════════════════════════
     СТАРТ ЭКСПОРТА
  ══════════════════════════════════════════════ */
  document.getElementById('exp-start-btn').addEventListener('click', async () => {
    const fmt = document.getElementById('exp-format').value; // 'mp4' | 'gif'
    _aborted = false;
    document.getElementById('exp-start-btn').disabled = true;
    document.getElementById('exp-cancel-btn').textContent = 'Отмена';
    progressW.style.display = '';
    pbar.value = 0;

    try {
      if (fmt === 'mp4') await _exportMP4();
      else               await _exportGIF();
    } catch(e) {
      if (!_aborted) {
        console.error(e);
        statusEl.textContent = '❌ Ошибка: ' + e.message;
      }
    } finally {
      document.getElementById('exp-start-btn').disabled = false;
    }
  });

  /* ══════════════════════════════════════════════
     ПАРАМЕТРЫ ИЗ UI
  ══════════════════════════════════════════════ */
  function _getParams() {
    const fps    = parseInt(document.getElementById('exp-fps').value) || 30;
    const resH   = parseInt(document.getElementById('exp-res').value) || 1080;
    const dur    = App.state.videoDuration || 0;
    const mode   = document.querySelector('input[name="exp-range"]:checked').value;

    let startT, endT;
    if (mode === 'full') {
      startT = 0;
      endT   = dur;
    } else {
      startT = Math.max(0,   parseFloat(document.getElementById('exp-range-start').value) || 0);
      endT   = Math.min(dur, parseFloat(document.getElementById('exp-range-end').value)   || dur);
      if (endT <= startT) endT = startT + 0.1;
    }

    const exportW = Math.round(resH * (App.state.videoWidth / App.state.videoHeight));
    const exportH = resH;
    return { fps, resH, exportW, exportH, startT, endT };
  }

  /* ══════════════════════════════════════════════
     ПОКАДРОВЫЙ РЕНДЕР → массив JPEG blob-ов
  ══════════════════════════════════════════════ */
  async function _renderFrames(params, onProgress) {
    const { fps, exportW, exportH, startT, endT } = params;
    const { state } = App;
    const video     = state.video;

    /* Пауза воспроизведения */
    video.pause();
    state.playing = false;
    document.getElementById('play-btn').textContent = '▶';

    /* Масштаб рендерера под экспорт */
    const origW = state.renderer.domElement.width;
    const origH = state.renderer.domElement.height;
    state.renderer.setSize(exportW, exportH);

    /* Сбрасываем вращение объектов на startT */
    state.currentTime = startT;
    video.currentTime = startT;
    await _seekVideo(video, startT);
    /* обновляем кадр один раз чтобы сбросить углы */
    state.objects.forEach(obj => Object3D.animateTick(obj, 0));
    if (state.videoTexture) state.videoTexture.needsUpdate = true;
    state.renderer.render(state.scene, state.camera);

    const frameCount = Math.ceil((endT - startT) * fps);
    const frameDt    = 1 / fps;
    const frames     = [];

    for (let f = 0; f < frameCount; f++) {
      if (_aborted) break;

      const t = startT + f * frameDt;
      state.currentTime = t;
      video.currentTime = t;
      await _seekVideo(video, t);

      state.objects.forEach(obj => Object3D.animateTick(obj, frameDt));
      if (state.videoTexture) state.videoTexture.needsUpdate = true;
      state.renderer.render(state.scene, state.camera);

      /* Снимаем кадр с canvas как JPEG */
      const blob = await new Promise(res =>
        state.renderer.domElement.toBlob(res, 'image/jpeg', 0.92)
      );
      frames.push(blob);

      onProgress(f + 1, frameCount);

      /* Дышим каждые 10 кадров */
      if (f % 10 === 0) await _sleep(0);
    }

    /* Восстанавливаем размер */
    state.renderer.setSize(origW, origH);
    return frames;
  }

  /* ══════════════════════════════════════════════
     MP4 через ffmpeg.wasm
  ══════════════════════════════════════════════ */
  async function _exportMP4() {
    const params = _getParams();
    const { fps, startT, endT } = params;
    const duration = (endT - startT).toFixed(1);

    statusEl.textContent = '⏳ Загрузка ffmpeg.wasm…';

    /* Ленивая загрузка ffmpeg */
    if (!_ffmpegLoaded) {
      await _loadFFmpeg();
      _ffmpegLoaded = true;
    }
    if (_aborted) return;

    /* Рендеринг кадров */
    statusEl.textContent = `🎬 Рендеринг кадров… (${duration}с при ${fps}fps)`;
    const frames = await _renderFrames(params, (cur, total) => {
      pbar.value = Math.round((cur / total) * 70);
      statusEl.textContent = `🎬 Рендеринг… ${cur} / ${total} кадров`;
    });
    if (_aborted || frames.length === 0) { statusEl.textContent = 'Отменено.'; return; }

    /* Записываем кадры в виртуальную FS ffmpeg */
    statusEl.textContent = '💾 Передача кадров в ffmpeg…';
    const { createFFmpeg, fetchFile } = FFmpeg;
    const ff = _ffmpeg;

    for (let i = 0; i < frames.length; i++) {
      const arr = await frames[i].arrayBuffer();
      ff.FS('writeFile', `frame${String(i).padStart(6,'0')}.jpg`, new Uint8Array(arr));
    }

    pbar.value = 75;
    statusEl.textContent = '🔧 Кодирование MP4 (H.264)…';

    /* Запускаем ffmpeg */
    await ff.run(
      '-framerate', String(fps),
      '-i',         'frame%06d.jpg',
      '-c:v',       'libx264',
      '-preset',    'fast',
      '-crf',       '23',
      '-pix_fmt',   'yuv420p',
      '-movflags',  '+faststart',
      'output.mp4'
    );

    pbar.value = 95;
    statusEl.textContent = '📦 Сохранение…';

    const data = ff.FS('readFile', 'output.mp4');
    const blob = new Blob([data.buffer], { type: 'video/mp4' });
    _downloadBlob(blob, `export-${Date.now()}.mp4`);

    /* Чистим FS */
    try {
      frames.forEach((_, i) => ff.FS('unlink', `frame${String(i).padStart(6,'0')}.jpg`));
      ff.FS('unlink', 'output.mp4');
    } catch(_) {}

    pbar.value = 100;
    statusEl.textContent = `✅ Готово! MP4 сохранён (${duration}с, ${frames.length} кадров)`;
  }

  /* ══════════════════════════════════════════════
     GIF через gif.js (worker)
  ══════════════════════════════════════════════ */
  async function _exportGIF() {
    const params  = _getParams();
    const { fps, exportW, exportH, startT, endT } = params;
    const duration = (endT - startT).toFixed(1);

    /* GIF разумно ограничиваем — иначе огромный файл */
    const gifFPS  = Math.min(fps, 15);
    const gifH    = Math.min(exportH, 480);
    const gifW    = Math.round(gifH * (App.state.videoWidth / App.state.videoHeight));
    const gifParams = { ...params, fps: gifFPS, exportW: gifW, exportH: gifH };

    statusEl.textContent = `🎬 Рендеринг кадров для GIF… (${duration}с при ${gifFPS}fps, ${gifW}×${gifH})`;
    const frames = await _renderFrames(gifParams, (cur, total) => {
      pbar.value = Math.round((cur / total) * 70);
      statusEl.textContent = `🎬 Рендеринг… ${cur} / ${total} кадров`;
    });
    if (_aborted || frames.length === 0) { statusEl.textContent = 'Отменено.'; return; }

    pbar.value = 72;
    statusEl.textContent = '🖼 Кодирование GIF…';

    /* gif.js */
    await _loadGifJS();
    const gif = new GIF({
      workers:    2,
      quality:    10,
      width:      gifW,
      height:     gifH,
      workerScript: 'https://cdnjs.cloudflare.com/ajax/libs/gif.js/0.2.0/gif.worker.js',
    });

    /* Конвертируем blob-ы в ImageData через offscreen canvas */
    const cvs = document.createElement('canvas');
    cvs.width  = gifW;
    cvs.height = gifH;
    const ctx2 = cvs.getContext('2d');

    for (let i = 0; i < frames.length; i++) {
      if (_aborted) break;
      const bmp = await createImageBitmap(frames[i]);
      ctx2.drawImage(bmp, 0, 0, gifW, gifH);
      gif.addFrame(ctx2, { copy: true, delay: Math.round(1000 / gifFPS) });
      pbar.value = 72 + Math.round((i / frames.length) * 20);
    }
    if (_aborted) { statusEl.textContent = 'Отменено.'; return; }

    await new Promise((res, rej) => {
      gif.on('finished', blob => {
        _downloadBlob(blob, `export-${Date.now()}.gif`);
        pbar.value = 100;
        statusEl.textContent = `✅ GIF сохранён (${duration}с, ${frames.length} кадров)`;
        res();
      });
      gif.on('progress', p => {
        pbar.value = 92 + Math.round(p * 8);
        statusEl.textContent = `🔧 GIF финализация… ${Math.round(p*100)}%`;
      });
      gif.render();
    });
  }

  /* ══════════════════════════════════════════════
     ЗАГРУЗКА БИБЛИОТЕК
  ══════════════════════════════════════════════ */
  function _loadFFmpeg() {
    return new Promise((res, rej) => {
      if (window.FFmpeg) { _initFFmpegInstance().then(res).catch(rej); return; }
      const s = document.createElement('script');
      s.src = 'https://unpkg.com/@ffmpeg/ffmpeg@0.11.6/dist/ffmpeg.min.js';
      s.onload = () => _initFFmpegInstance().then(res).catch(rej);
      s.onerror = () => rej(new Error('Не удалось загрузить ffmpeg.wasm'));
      document.head.appendChild(s);
    });
  }

  async function _initFFmpegInstance() {
    const { createFFmpeg } = FFmpeg;
    _ffmpeg = createFFmpeg({
      log: false,
      corePath: 'https://unpkg.com/@ffmpeg/core@0.11.0/dist/ffmpeg-core.js',
    });
    statusEl.textContent = '⬇ Загрузка ffmpeg-core.wasm (~25MB, один раз)…';
    await _ffmpeg.load();
  }

  function _loadGifJS() {
    return new Promise((res, rej) => {
      if (window.GIF) { res(); return; }
      const s = document.createElement('script');
      s.src = 'https://cdnjs.cloudflare.com/ajax/libs/gif.js/0.2.0/gif.js';
      s.onload = res;
      s.onerror = () => rej(new Error('Не удалось загрузить gif.js'));
      document.head.appendChild(s);
    });
  }

  /* ══════════════════════════════════════════════
     УТИЛИТЫ
  ══════════════════════════════════════════════ */
  function _seekVideo(video, t) {
    return new Promise(resolve => {
      if (Math.abs(video.currentTime - t) < 0.005) { resolve(); return; }
      const done = () => { video.removeEventListener('seeked', done); resolve(); };
      video.addEventListener('seeked', done);
      video.currentTime = t;
      setTimeout(resolve, 500); // таймаут-страховка
    });
  }

  function _sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  function _downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a   = document.createElement('a');
    a.href    = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  return {};
})();
