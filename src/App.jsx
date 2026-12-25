import React, { useState, useRef, useEffect } from 'react';
import { version as APP_VERSION } from '../package.json';
import { 
  Upload, Play, Pause, Download, Share2, Edit2, Trash2, 
  MicOff, Settings2, FolderDown, Activity, Check, Piano,
  AlertCircle, Sliders, Scissors, Plus, ListMusic, X, User, Loader2
} from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import SoundTouchPitch from 'capacitor-soundtouch-pitch';
import * as lamejs from '@breezystack/lamejs';
import {
  MAX_IMPORT_BYTES, MAX_DURATION_SECONDS, clampSemitones, sampleToInt16,
  sanitizeFileName, playlistOf, exportSampleRate, formatTime,
} from './audioUtils.js';

// ==========================================
// 0. PONTE PCM <-> MOTOR NATIVO SOUNDTOUCH
// ==========================================
// Converte um AudioBuffer (canais separados, float [-1,1]) para PCM float32
// INTERCALADO em base64, chama o plugin nativo (Android, SoundTouch/LGPL)
// para aplicar o pitch-shift preservando a duração, e devolve um novo
// AudioBuffer com o resultado.
async function applyNativePitchShift(audioCtx, buffer, semitones, onProgress) {
  const channels = buffer.numberOfChannels;
  const frames = buffer.length;
  const sampleRate = buffer.sampleRate;

  // Intercala os canais: [L0,R0,L1,R1,...]
  const interleaved = new Float32Array(frames * channels);
  const channelData = [];
  for (let c = 0; c < channels; c++) channelData.push(buffer.getChannelData(c));
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      interleaved[i * channels + c] = channelData[c][i];
    }
  }

  // Processa em pedaços de ~5s: um áudio de vários minutos em PCM float32
  // pode passar de 50-100MB, e mandar isso tudo de uma vez só pela ponte
  // JS<->nativo do Capacitor é pesado e pode falhar em aparelhos com menos
  // memória. Em pedaços pequenos, cada chamada fica na casa de poucos MB.
  const CHUNK_SECONDS = 5;
  const chunkFrames = Math.max(1, Math.floor(sampleRate * CHUNK_SECONDS));
  const totalChunks = Math.max(1, Math.ceil(frames / chunkFrames));

  const { sessionId } = await SoundTouchPitch.createSession({ sampleRate, channels, semitones: clampSemitones(semitones) });

  const outputPieces = [];
  try {
    for (let i = 0; i < totalChunks; i++) {
      const startFrame = i * chunkFrames;
      const endFrame = Math.min(startFrame + chunkFrames, frames);
      const chunk = interleaved.subarray(startFrame * channels, endFrame * channels);

      const { pcm } = await SoundTouchPitch.processChunk({
        sessionId,
        pcm: float32ToBase64(chunk),
      });
      if (pcm) outputPieces.push(base64ToFloat32(pcm));

      if (onProgress) onProgress(Math.round(((i + 1) / totalChunks) * 100));
    }

    const { pcm: finalPcm } = await SoundTouchPitch.finishSession({ sessionId });
    if (finalPcm) outputPieces.push(base64ToFloat32(finalPcm));
  } catch (err) {
    // Garante que a sessão nativa não fique presa em memória mesmo se algo falhar no meio.
    try { await SoundTouchPitch.finishSession({ sessionId }); } catch (_) { /* já pode ter sido limpa */ }
    throw err;
  }

  let totalOutSamples = 0;
  for (const piece of outputPieces) totalOutSamples += piece.length;

  const outSamples = new Float32Array(totalOutSamples);
  let offset = 0;
  for (const piece of outputPieces) {
    outSamples.set(piece, offset);
    offset += piece.length;
  }

  const outFrames = Math.floor(outSamples.length / channels);
  if (outFrames < 1) throw new Error('O motor de tom não devolveu áudio.');
  const outBuffer = audioCtx.createBuffer(channels, outFrames, sampleRate);
  for (let c = 0; c < channels; c++) {
    const out = outBuffer.getChannelData(c);
    for (let i = 0; i < outFrames; i++) {
      out[i] = outSamples[i * channels + c];
    }
  }
  return outBuffer;
}

// Codifica em base64 por blocos, para não estourar a pilha em áudios longos.
function float32ToBase64(float32Array) {
  const bytes = new Uint8Array(float32Array.buffer, float32Array.byteOffset, float32Array.byteLength);
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function base64ToFloat32(base64) {
  const binary = atob(base64);
  const usable = binary.length - (binary.length % 4);
  const bytes = new Uint8Array(usable);
  for (let i = 0; i < usable; i++) bytes[i] = binary.charCodeAt(i);
  return new Float32Array(bytes.buffer);
}

// Converte um Blob em string base64 (sem o prefixo "data:...;base64,"),
// formato que o plugin Filesystem do Capacitor espera para escrever
// arquivos binários no dispositivo.
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = reader.result;
      const base64 = result.substring(result.indexOf(',') + 1);
      resolve(base64);
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

// ==========================================
// 1. BASE DE DADOS LOCAL (IndexedDB)
// ==========================================
const DB_NAME = 'EstudioPlaybackDB';
const STORE_NAME = 'library';

const initDB = () => {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = (e) => {
      e.target.result.createObjectStore(STORE_NAME, { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
};

const saveTrackToDB = async (track) => {
  const db = await initDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(track);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transação abortada ao salvar'));
  });
};

const getLibraryFromDB = async () => {
  const db = await initDB();
  const tx = db.transaction(STORE_NAME, 'readonly');
  const store = tx.objectStore(STORE_NAME);
  return new Promise((resolve, reject) => {
    const request = store.getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
};

const deleteTrackFromDB = async (id) => {
  const db = await initDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transação abortada ao apagar'));
  });
};

// ==========================================
// 2. CODIFICADOR MP3 ASSÍNCRONO
// ==========================================
async function encodeMP3Async(buffer, onProgress) {
  const channels = buffer.numberOfChannels;
  const sampleRate = buffer.sampleRate;
  const mp3encoder = new lamejs.Mp3Encoder(channels, sampleRate, 128); 
  const mp3Data = [];

  const left = buffer.getChannelData(0);
  const right = channels > 1 ? buffer.getChannelData(1) : left;
  const sampleBlockSize = 1152; 

  let pos = 0;
  return new Promise((resolve) => {
    function processChunk() {
      const end = Math.min(pos + sampleBlockSize * 10, buffer.length); 
      const leftChunk = new Int16Array(end - pos);
      const rightChunk = new Int16Array(end - pos);

      for (let i = 0; i < end - pos; i++) {
        leftChunk[i] = sampleToInt16(left[pos + i]);
        rightChunk[i] = sampleToInt16(right[pos + i]);
      }

      const mp3buf = channels > 1
        ? mp3encoder.encodeBuffer(leftChunk, rightChunk)
        : mp3encoder.encodeBuffer(leftChunk);
      if (mp3buf.length > 0) mp3Data.push(mp3buf);

      pos = end;

      if (pos < buffer.length) {
        onProgress(Math.round((pos / buffer.length) * 100));
        setTimeout(processChunk, 10); 
      } else {
        const flushBuf = mp3encoder.flush();
        if (flushBuf.length > 0) mp3Data.push(flushBuf);
        onProgress(100);
        resolve(new Blob(mp3Data, { type: 'audio/mpeg' }));
      }
    }
    processChunk();
  });
}

// ==========================================
// 3. APLICAÇÃO PRINCIPAL (APP)
// ==========================================
export default function App() {
  const [activeTab, setActiveTab] = useState('studio');
  const [library, setLibrary] = useState([]);
  const [activePlaylist, setActivePlaylist] = useState('Todas');
  
  // UI Customizada (Substitui os alerts e prompts bloqueados no Android)
  const [toast, setToast] = useState({ show: false, msg: '', type: 'success' });
  const [modal, setModal] = useState({ show: false, type: '', track: null, input: '' });

  const toastTimerRef = useRef(null);
  const showToast = (msg, type = 'success') => {
    setToast({ show: true, msg, type });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast({ show: false, msg: '', type: 'success' }), 3500);
  };
  
  const [file, setFile] = useState(null);
  const [fileName, setFileName] = useState("");
  const [isPlaying, setIsPlaying] = useState(false);
  // Ref espelhando isPlaying: usado DENTRO dos loops de requestAnimationFrame
  // (updateSeekerAndLoop, drawVisualizer). O estado do React (isPlaying) fica
  // "congelado" no valor de quando a função foi criada por causa de closures
  // - o rAF chama a MESMA instância da função sempre, então ela nunca vê a
  // atualização do estado. A ref sempre reflete o valor real e atual.
  const isPlayingRef = useRef(false);
  const setPlayingState = (value) => {
    isPlayingRef.current = value;
    setIsPlaying(value);
  };
  
  const [pitch, setPitch] = useState(0); 
  const [removeVocals, setRemoveVocals] = useState(false);
  
  const [bass, setBass] = useState(0);
  const [mid, setMid] = useState(0);
  const [treble, setTreble] = useState(0);
  const [compressor, setCompressor] = useState(false);

  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [loopA, setLoopA] = useState(null);
  const [loopB, setLoopB] = useState(null);
  
  const [isProcessing, setIsProcessing] = useState(false);
  const [renderProgress, setRenderProgress] = useState(0);

  const audioContextRef = useRef(null);
  const sourceNodeRef = useRef(null);
  const audioBufferRef = useRef(null);
  const analyserRef = useRef(null);
  const canvasRef = useRef(null);
  const animationRef = useRef(null);
  
  const startTimeRef = useRef(0);
  const pausedAtRef = useRef(0);
  // Cache do buffer de pré-escuta já com o pitch aplicado pelo motor nativo,
  // pra não reprocessar a música inteira toda vez que o usuário aperta Play
  // com o mesmo tom selecionado.
  const pitchedPreviewRef = useRef({ pitch: null, buffer: null });
  // Evita condição de corrida: se o usuário mudar o tom várias vezes rápido,
  // cada mudança dispara um processamento nativo assíncrono; sem isso, o
  // resultado mais LENTO (não necessariamente o mais recente) poderia
  // "vencer" e a pré-escuta tocar com o tom errado.
  const previewRequestIdRef = useRef(0);
  // Espelhos em ref: o loop de requestAnimationFrame roda com a closure
  // de quando o Play foi apertado; sem refs, marcar A/B durante a
  // reprodução não tinha efeito até reiniciar.
  const loopARef = useRef(null);
  const loopBRef = useRef(null);
  const durationRef = useRef(0);
  useEffect(() => { loopARef.current = loopA; }, [loopA]);
  useEffect(() => { loopBRef.current = loopB; }, [loopB]);
  useEffect(() => { durationRef.current = duration; }, [duration]);
  const [isPreparingPreview, setIsPreparingPreview] = useState(false);

  useEffect(() => {
    getLibraryFromDB().then(tracks => {
      const tracksComUrl = tracks.map(t => ({
        ...t,
        url: URL.createObjectURL(new Blob([t.blob], { type: 'audio/mpeg' }))
      }));
      setLibrary(tracksComUrl.reverse());
    }).catch(err => {
      console.error("Erro ao carregar biblioteca local:", err);
      showToast("Não foi possível carregar a biblioteca salva.", "error");
    });
  }, []);

  const initAudioContext = () => {
    if (!audioContextRef.current) {
      audioContextRef.current = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (audioContextRef.current.state === 'suspended') {
      audioContextRef.current.resume();
    }
  };

  const handleFileUpload = async (e) => {
    const uploadedFile = e.target.files[0];
    if (!uploadedFile) return;
    if (uploadedFile.size > MAX_IMPORT_BYTES) {
      showToast(`Arquivo muito grande (máx. ${Math.round(MAX_IMPORT_BYTES / 1024 / 1024)} MB).`, "error");
      e.target.value = '';
      return;
    }

    stopPreview(); 
    
    setPitch(0); setRemoveVocals(false); 
    setBass(0); setMid(0); setTreble(0); setCompressor(false);
    setLoopA(null); setLoopB(null); setCurrentTime(0);
    pausedAtRef.current = 0;
    pitchedPreviewRef.current = { pitch: null, buffer: null };

    try {
      initAudioContext();
      const arrayBuffer = await uploadedFile.arrayBuffer();
      const audioBuffer = await audioContextRef.current.decodeAudioData(arrayBuffer);
      if (audioBuffer.duration > MAX_DURATION_SECONDS) {
        showToast("Áudio muito longo (máx. 30 min).", "error");
        e.target.value = '';
        return;
      }
      if (audioBuffer.numberOfChannels > 2) {
        showToast("Áudio multicanal não suportado. Use mono ou estéreo.", "error");
        e.target.value = '';
        return;
      }
      audioBufferRef.current = audioBuffer;
      setFile(uploadedFile);
      setFileName(uploadedFile.name.replace(/\.[^/.]+$/, ""));
      setDuration(audioBuffer.duration);
      showToast("Áudio carregado com sucesso!");
    } catch (err) {
      console.error("Erro ao carregar áudio:", err);
      setFile(null);
      audioBufferRef.current = null;
      showToast("Não foi possível abrir este ficheiro. Tente outro formato de áudio.", "error");
    } finally {
      // Permite selecionar o mesmo ficheiro de novo, se necessário
      e.target.value = '';
    }
  };

  useEffect(() => {
    if (file && audioBufferRef.current) {
      drawStaticWaveform();
    }
  }, [file]);

  const applyAudioRouting = (ctx, source, isOffline = false) => {
    // O pitch NÃO é mais simulado via playbackRate em lugar nenhum (nem na
    // exportação, nem na pré-escuta): o buffer que chega aqui já foi
    // processado pelo motor nativo SoundTouch com o tom certo e a duração
    // original preservada (ver getPlaybackBuffer/applyNativePitchShift).
    // Por isso a taxa de reprodução é sempre a real (1.0).
    const bassFilter = ctx.createBiquadFilter();
    bassFilter.type = 'lowshelf';
    bassFilter.frequency.value = 250;
    bassFilter.gain.value = bass;

    const midFilter = ctx.createBiquadFilter();
    midFilter.type = 'peaking';
    midFilter.frequency.value = 1000;
    midFilter.Q.value = 1.0;
    midFilter.gain.value = mid;

    const trebleFilter = ctx.createBiquadFilter();
    trebleFilter.type = 'highshelf';
    trebleFilter.frequency.value = 4000;
    trebleFilter.gain.value = treble;

    const dynamicsCompressor = ctx.createDynamicsCompressor();
    if (compressor) {
      dynamicsCompressor.threshold.value = -24;
      dynamicsCompressor.knee.value = 30;
      dynamicsCompressor.ratio.value = 12;
      dynamicsCompressor.attack.value = 0.003;
      dynamicsCompressor.release.value = 0.25;
    } else {
      dynamicsCompressor.threshold.value = 0;
      dynamicsCompressor.ratio.value = 1;
    }

    source.connect(bassFilter);
    bassFilter.connect(midFilter);
    midFilter.connect(trebleFilter);
    trebleFilter.connect(dynamicsCompressor);
    let finalOutput = dynamicsCompressor;

    if (removeVocals && audioBufferRef.current.numberOfChannels > 1) {
      const splitter = ctx.createChannelSplitter(2);
      dynamicsCompressor.connect(splitter);

      const center = ctx.createGain(); center.gain.value = 0.5;
      splitter.connect(center, 0); splitter.connect(center, 1);

      const sideL = ctx.createGain(); sideL.gain.value = 0.5;
      const sideR = ctx.createGain(); sideR.gain.value = -0.5;
      splitter.connect(sideL, 0); splitter.connect(sideR, 1);
      const sideSum = ctx.createGain();
      sideL.connect(sideSum); sideR.connect(sideSum);

      const eq1 = ctx.createBiquadFilter(); eq1.type = 'peaking'; eq1.frequency.value = 1200; eq1.Q.value = 0.7; eq1.gain.value = -22;
      center.connect(eq1);
      const eq2 = ctx.createBiquadFilter(); eq2.type = 'peaking'; eq2.frequency.value = 3500; eq2.Q.value = 1.0; eq2.gain.value = -16;
      eq1.connect(eq2);

      const merger = ctx.createChannelMerger(2);
      const outL = ctx.createGain(); eq2.connect(outL); sideSum.connect(outL); outL.connect(merger, 0, 0);
      const outR = ctx.createGain(); eq2.connect(outR); 
      const sideInvert = ctx.createGain(); sideInvert.gain.value = -1; 
      sideSum.connect(sideInvert); sideInvert.connect(outR); outR.connect(merger, 0, 1);

      finalOutput = merger;
    } else if (removeVocals && audioBufferRef.current.numberOfChannels === 1 && !isOffline) {
        // Alerta elegante substituindo window.alert
        showToast("Áudio MONO. O atenuador requer faixas Estéreo.", "error");
        setRemoveVocals(false);
    }

    if (!isOffline) {
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256; 
      finalOutput.connect(analyser);
      analyserRef.current = analyser;
    }

    return finalOutput;
  };

  // Desenha uma onda estática (picos de amplitude) assim que o áudio é
  // carregado, ANTES de tocar. Sem isso, a área do visualizador ficava um
  // retângulo preto vazio até o utilizador apertar o play, parecendo que
  // o app tinha travado ou não tinha carregado a música.
  const drawStaticWaveform = () => {
    if (!canvasRef.current || !audioBufferRef.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    const width = canvas.width;
    const height = canvas.height;
    const centerY = height / 2;

    const rawData = audioBufferRef.current.getChannelData(0);
    const numBars = 80;
    const samplesPerBar = Math.floor(rawData.length / numBars);
    const barWidth = width / numBars;

    ctx.clearRect(0, 0, width, height);

    const gradient = ctx.createLinearGradient(0, 0, 0, height);
    gradient.addColorStop(0, '#E3A579');
    gradient.addColorStop(0.5, '#C1652E');
    gradient.addColorStop(1, '#8A5030');
    ctx.fillStyle = gradient;

    for (let i = 0; i < numBars; i++) {
      let peak = 0;
      const start = i * samplesPerBar;
      for (let j = 0; j < samplesPerBar; j++) {
        const abs = Math.abs(rawData[start + j] || 0);
        if (abs > peak) peak = abs;
      }
      const barHeight = Math.max(2, peak * height * 0.9);
      ctx.fillRect(i * barWidth, centerY - barHeight / 2, Math.max(1, barWidth - 1), barHeight);
    }
  };

  const drawVisualizer = () => {
    if (!canvasRef.current || !analyserRef.current || !isPlayingRef.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    const width = canvas.width;
    const height = canvas.height;
    const centerY = height / 2;
    
    const bufferLength = analyserRef.current.frequencyBinCount;
    const dataArray = new Uint8Array(bufferLength);
    analyserRef.current.getByteFrequencyData(dataArray);

    ctx.clearRect(0, 0, width, height);
    
    const barWidth = (width / bufferLength) * 2;
    let x = 0;

    const gradient = ctx.createLinearGradient(0, 0, 0, height);
    gradient.addColorStop(0, '#E3A579'); 
    gradient.addColorStop(0.5, '#C1652E'); 
    gradient.addColorStop(1, '#8A5030'); 

    for(let i = 0; i < bufferLength; i++) {
      const barHeight = (dataArray[i] / 255) * (height / 2);
      ctx.fillStyle = gradient;
      ctx.fillRect(x, centerY - barHeight, barWidth, barHeight * 2);
      x += barWidth + 1;
    }
    
    animationRef.current = requestAnimationFrame(drawVisualizer);
  };

  const updateSeekerAndLoop = () => {
    if (!audioContextRef.current || !isPlayingRef.current) return;
    
    const ctx = audioContextRef.current;
    let current = (ctx.currentTime - startTimeRef.current) + pausedAtRef.current;
    
    // Só ativa o loop se A e B estiverem definidos E na ordem certa
    // (A antes de B). Sem essa checagem, marcar B antes de A fazia o
    // "loop" pular pra frente sem parar, em vez de repetir um trecho.
    if (loopARef.current !== null && loopBRef.current !== null && loopBRef.current > loopARef.current && current >= loopBRef.current) {
      seekTo(loopARef.current);
      return; 
    }

    if (current >= durationRef.current) {
      setPlayingState(false);
      setCurrentTime(durationRef.current);
      pausedAtRef.current = 0;
      return;
    }

    setCurrentTime(current);
    if(isPlayingRef.current) requestAnimationFrame(updateSeekerAndLoop);
  };

  // Retorna o buffer certo pra tocar: original (pitch 0), ou processado
  // pelo motor nativo (com cache pra não reprocessar a música toda de novo
  // se o usuário já ouviu esse mesmo tom antes).
  const getPlaybackBuffer = async (ctx) => {
    const original = audioBufferRef.current;
    if (pitch === 0) return original;

    if (!Capacitor.isNativePlatform()) {
      // Sem o plugin nativo (navegador/dev): fallback aproximado, só pra
      // conseguir testar a UI. Deixa isso bem claro no console.
      console.warn('Pré-escuta com pitch real só funciona no APK Android (motor nativo).');
      return original;
    }

    if (pitchedPreviewRef.current.pitch === pitch && pitchedPreviewRef.current.buffer) {
      return pitchedPreviewRef.current.buffer;
    }

    setIsPreparingPreview(true);
    try {
      const shifted = await applyNativePitchShift(ctx, original, pitch);
      pitchedPreviewRef.current = { pitch, buffer: shifted };
      return shifted;
    } catch (err) {
      console.error('Erro ao preparar pré-escuta com pitch:', err);
      showToast(`Não foi possível aplicar o tom na pré-escuta: ${err.message || err}`, "error");
      return original; // toca sem pitch em vez de travar por completo
    } finally {
      setIsPreparingPreview(false);
    }
  };

  const playPreview = async () => {
    if (!audioBufferRef.current) return;
    initAudioContext();
    const ctx = audioContextRef.current;

    const myRequestId = ++previewRequestIdRef.current;
    const bufferToPlay = await getPlaybackBuffer(ctx);
    // Se enquanto processava o áudio foi removido, ou uma chamada mais
    // recente já superou esta (usuário mudou o tom de novo nesse meio
    // tempo), descarta este resultado desatualizado silenciosamente.
    if (!audioBufferRef.current) return;
    if (myRequestId !== previewRequestIdRef.current) return;

    if (sourceNodeRef.current) {
        sourceNodeRef.current.onended = null;
        sourceNodeRef.current.disconnect();
    }

    const source = ctx.createBufferSource();
    source.buffer = bufferToPlay;
    
    const finalNode = applyAudioRouting(ctx, source);
    finalNode.connect(ctx.destination);
    
    if (pausedAtRef.current >= bufferToPlay.duration) pausedAtRef.current = 0;
    source.start(0, Math.max(0, pausedAtRef.current));
    startTimeRef.current = ctx.currentTime;
    
    sourceNodeRef.current = source;
    setPlayingState(true);
    
    if(animationRef.current) cancelAnimationFrame(animationRef.current);
    drawVisualizer();
    requestAnimationFrame(updateSeekerAndLoop);
  };

  const stopPreview = () => {
    if (sourceNodeRef.current) {
      sourceNodeRef.current.onended = null;
      if (isPlayingRef.current) {
        try { sourceNodeRef.current.stop(); } catch (_) { /* já parou */ }
        const ctx = audioContextRef.current;
        if (ctx) {
          pausedAtRef.current = Math.min(
            durationRef.current || Infinity,
            Math.max(0, pausedAtRef.current + (ctx.currentTime - startTimeRef.current))
          );
        }
      }
      setPlayingState(false);
    }
    if(animationRef.current) cancelAnimationFrame(animationRef.current);
    drawStaticWaveform();
  };

  const togglePlay = () => {
    if (isPlaying) stopPreview();
    else playPreview();
  };

  const seekTo = (time) => {
    const wasPlaying = isPlayingRef.current;
    stopPreview();
    pausedAtRef.current = Math.min(durationRef.current || 0, Math.max(0, parseFloat(time) || 0));
    setCurrentTime(pausedAtRef.current);
    if (wasPlaying) playPreview();
  };

  useEffect(() => {
    if (!isPlayingRef.current || !file) return undefined;
    const timer = setTimeout(() => {
      if (!isPlayingRef.current) return;
      stopPreview();
      playPreview();
    }, 250);
    return () => clearTimeout(timer);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pitch, removeVocals, bass, mid, treble, compressor]);

  const processAndSave = async () => {
    if (!audioBufferRef.current) return;
    
    setIsProcessing(true);
    setRenderProgress(0);
    stopPreview(); 
    setPlayingState(false); 
    
    if (audioContextRef.current) audioContextRef.current.suspend();

    try {
      const originalBuffer = audioBufferRef.current;

      // 1) Render offline SÓ dos efeitos (EQ, compressor, remoção de vocais),
      //    na duração ORIGINAL — sem tocar em playbackRate.
      const outRate = exportSampleRate(originalBuffer.sampleRate);
      const offlineCtx = new window.OfflineAudioContext(
        originalBuffer.numberOfChannels,
        Math.ceil(originalBuffer.duration * outRate),
        outRate
      );

      const source = offlineCtx.createBufferSource();
      source.buffer = originalBuffer;

      const finalNode = applyAudioRouting(offlineCtx, source, true);
      finalNode.connect(offlineCtx.destination);
      source.start(0);

      setRenderProgress(5);
      let renderedBuffer = await offlineCtx.startRendering();

      // 2) Aplica o pitch-shift de verdade (tempo preservado) via motor
      //    nativo SoundTouch, se estivermos rodando como app Android.
      //    Se pitch === 0, não há nada a fazer.
      if (pitch !== 0) {
        if (Capacitor.isNativePlatform()) {
          setRenderProgress(20);
          renderedBuffer = await applyNativePitchShift(offlineCtx, renderedBuffer, pitch, (pct) => {
            setRenderProgress(20 + Math.round(pct * 0.7)); // 20% -> 90%
          });
        } else {
          // Ambiente de desenvolvimento web (sem plugin nativo disponível):
          // aviso claro em vez de silenciosamente exportar sem pitch.
          console.warn(
            'SoundTouchPitch só está disponível no APK Android. ' +
            'No navegador, a exportação sai sem alteração de tom.'
          );
          showToast("Aviso: pitch shift real só funciona no APK (não no navegador).", "error");
        }
      }
      
      const encodeBase = pitch !== 0 && Capacitor.isNativePlatform() ? 90 : 5;
      const mp3Blob = await encodeMP3Async(renderedBuffer, (percent) => {
        setRenderProgress(encodeBase + Math.round(percent * (100 - encodeBase) / 100));
      });

      const url = URL.createObjectURL(mp3Blob);

      const newTrack = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name: `${fileName} (Editado)`,
        blob: mp3Blob,
        playlist: 'Geral',
        details: `Tom: ${pitch === 0 ? 'Orig' : (pitch > 0 ? '+' : '') + pitch}`
          + (removeVocals ? ' · Voz atenuada' : '')
          + (compressor ? ' · Compressor' : '')
      };

      await saveTrackToDB(newTrack);
      setLibrary((prev) => [{ ...newTrack, url }, ...prev]);
      setActiveTab('library');
      
      setFile(null);
      audioBufferRef.current = null;
      setFileName(''); setDuration(0);
      setPitch(0); setRemoveVocals(false); 
      setBass(0); setMid(0); setTreble(0); setCompressor(false);
      setLoopA(null); setLoopB(null); setCurrentTime(0); pausedAtRef.current = 0;
      pitchedPreviewRef.current = { pitch: null, buffer: null };

      showToast("Música exportada e guardada com sucesso!");
    } catch (error) {
      console.error(error);
      showToast(`Erro na renderização: ${error.message || error}`, "error");
    } finally {
      // Retoma mesmo em erro: antes o contexto ficava suspenso e a
      // pré-escuta seguinte saía muda.
      if (audioContextRef.current) audioContextRef.current.resume();
      setIsProcessing(false);
      setRenderProgress(0);
    }
  };

  // --- SOLUÇÃO DE EXPORTAÇÃO E PARTILHA NATIVA UNIFICADA ---
  const handleExport = async (track) => {
    try {
      const fileName = `${sanitizeFileName(track.name)}.mp3`;

      if (Capacitor.isNativePlatform()) {
        // App Android de verdade: escreve o MP3 na pasta de cache do app e
        // abre o painel de partilha NATIVO do sistema (WhatsApp, Telegram,
        // Bluetooth, "Guardar no dispositivo", etc). Isso é muito mais
        // confiável do que a Web Share API dentro de uma WebView, que
        // frequentemente nem suporta partilha de arquivos.
        const base64Data = await blobToBase64(track.blob);
        const written = await Filesystem.writeFile({
          path: fileName,
          data: base64Data,
          directory: Directory.Cache,
        });

        await Share.share({
          title: track.name,
          text: 'Música editada no KMZ TomPlay',
          url: written.uri,
          dialogTitle: 'Partilhar música',
        });
        showToast("Ação concluída com sucesso!");
      } else {
        // Navegador (dev/preview): baixa o arquivo diretamente.
        const blobUrl = URL.createObjectURL(track.blob);
        const a = document.createElement('a');
        a.style.display = 'none';
        a.href = blobUrl;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        setTimeout(() => {
          document.body.removeChild(a);
          URL.revokeObjectURL(blobUrl);
        }, 1000);
        showToast("Transferência iniciada!");
      }
    } catch (err) {
      if (err && err.message && err.message.toLowerCase().includes('cancel')) return; // usuário cancelou o painel, não é erro
      console.error("Erro na partilha:", err);
      showToast(`Erro ao partilhar: ${err.message || err}`, "error");
    }
  };

  // --- FUNÇÕES DA BIBLIOTECA USANDO MODAIS NATIVAS (SEM ALERTS/PROMPTS) ---
  const executeRename = async () => {
      if(modal.input.trim() === "") { showToast("Escreva um nome.", "error"); return; }
      {
          try {
            const track = library.find(t => t.id === modal.track.id);
            track.name = modal.input.trim();
            const { url, ...persisted } = track;
            await saveTrackToDB(persisted);
            setLibrary([...library]);
            showToast("Nome atualizado com sucesso!");
          } catch (err) {
            console.error("Erro ao renomear:", err);
            showToast("Não foi possível salvar o novo nome.", "error");
          }
      }
      setModal({ show: false, type: '', track: null, input: '' });
  };

  const executePlaylist = async () => {
      if(modal.input.trim() === "") { showToast("Escreva o nome da playlist.", "error"); return; }
      {
          try {
            const track = library.find(t => t.id === modal.track.id);
            track.playlist = modal.input.trim();
            const { url, ...persisted } = track;
            await saveTrackToDB(persisted);
            setLibrary([...library]);
            showToast(`Movida para a playlist "${modal.input.trim()}"!`);
          } catch (err) {
            console.error("Erro ao mover para playlist:", err);
            showToast("Não foi possível mover a música.", "error");
          }
      }
      setModal({ show: false, type: '', track: null, input: '' });
  };

  const executeDelete = async () => {
      try {
        await deleteTrackFromDB(modal.track.id);
        if (modal.track.url) URL.revokeObjectURL(modal.track.url);
        setLibrary((prev) => prev.filter(t => t.id !== modal.track.id));
        showToast("Música eliminada permanentemente.");
      } catch (err) {
        console.error("Erro ao eliminar:", err);
        showToast("Não foi possível eliminar a música.", "error");
      }
      setModal({ show: false, type: '', track: null, input: '' });
  };

  const playlistsDisponiveis = ['Todas', ...new Set(library.map((t) => playlistOf(t)))];
  const bibliotecaFiltrada = activePlaylist === 'Todas' ? library : library.filter(t => playlistOf(t) === activePlaylist);
  useEffect(() => {
    if (activePlaylist !== 'Todas' && !library.some((t) => playlistOf(t) === activePlaylist)) {
      setActivePlaylist('Todas');
    }
  }, [library, activePlaylist]);

  return (
    <div className="min-h-screen bg-[#0F0B08] text-ivory font-sans flex flex-col items-center select-none">
      
      {/* TOAST NOTIFICATION (Substitui os alertas do sistema) */}
      {toast.show && (
        <div className="fixed top-14 left-1/2 -translate-x-1/2 z-[100] animate-in slide-in-from-top-5 fade-in duration-300">
            <div className={`shadow-2xl rounded-full px-5 py-3 flex items-center gap-3 border ${toast.type === 'error' ? 'bg-red-950/95 border-red-500/50' : 'bg-copper-950/95 border-copper-500/50'}`}>
                <Activity size={16} className={toast.type === 'error' ? 'text-red-400' : 'text-copper-400'} />
                <span className="text-xs font-bold text-white whitespace-nowrap">{toast.msg}</span>
            </div>
        </div>
      )}

      {/* CUSTOM MODAL (Substitui prompts e confirms bloqueados pelo WebView) */}
      {modal.show && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 backdrop-blur-sm px-5 animate-in fade-in duration-200">
           <div className="bg-[#1C1712] border border-white/10 rounded-3xl p-6 w-full max-w-sm shadow-2xl">
              <h3 className="text-lg font-bold text-ivory mb-2">
                  {modal.type === 'delete' ? 'Eliminar Música' : modal.type === 'rename' ? 'Renomear Música' : 'Mover para Playlist'}
              </h3>
              {modal.type === 'delete' ? (
                  <p className="text-ivory-dim text-sm mb-6">Tem a certeza que deseja apagar "{modal.track?.name}" permanentemente?</p>
              ) : (
                  <input 
                      type="text" 
                      value={modal.input} 
                      onChange={(e) => setModal({...modal, input: e.target.value})}
                      className="w-full bg-[#0F0B08] border border-white/10 rounded-xl px-4 py-3 text-white mb-6 outline-none focus:border-copper-500 transition-colors"
                      placeholder={modal.type === 'rename' ? "Novo nome da música..." : "Nome da playlist (ex: Ensaios)"}
                      autoFocus
                  />
              )}
              <div className="flex gap-3">
                  <button onClick={() => setModal({ show: false, type: '', track: null, input: '' })} className="flex-1 py-3 rounded-xl bg-[#241E17] text-ivory/90 font-bold active:scale-95 transition-all">Cancelar</button>
                  <button onClick={modal.type === 'delete' ? executeDelete : modal.type === 'rename' ? executeRename : executePlaylist} className={`flex-1 py-3 rounded-xl font-bold active:scale-95 transition-all ${modal.type === 'delete' ? 'bg-red-600 text-white' : 'bg-copper-600 text-white'}`}>
                      Confirmar
                  </button>
              </div>
           </div>
        </div>
      )}

      {/* CABEÇALHO */}
      <header className="w-full max-w-md p-6 pt-safe-area flex justify-center items-center bg-[#14100D]/80 backdrop-blur-xl sticky top-0 z-20">
        <h1 className="text-xl font-display font-black tracking-wide text-ivory flex items-center gap-2">
          <Piano className="text-copper-500" size={22} /> KMZ TomPlay
        </h1>
      </header>

      <main className="flex-1 w-full max-w-md px-5 pt-2 pb-28 overflow-y-auto">
        
        {/* ABA 1: BÁSICO */}
        {activeTab === 'studio' && (
          <div className="space-y-6 animate-in fade-in duration-300">
            {!file ? (
              <label className="flex flex-col items-center justify-center w-full h-[22rem] rounded-[2rem] cursor-pointer bg-[#1C1712] hover:bg-[#1C1712] transition-colors border border-white/5 shadow-xl">
                <div className="flex flex-col items-center justify-center pt-5 pb-6">
                  <div className="w-20 h-20 bg-copper-500/10 rounded-full flex items-center justify-center mb-6 text-copper-400 shadow-[0_0_20px_rgba(193,101,46,0.15)]">
                    <Upload size={32} />
                  </div>
                  <h2 className="mb-2 text-lg text-ivory font-bold tracking-tight">Adicionar Áudio</h2>
                  <p className="text-xs text-ivory-dim">Selecione uma música do dispositivo</p>
                </div>
                <input type="file" accept="audio/*" className="hidden" onChange={handleFileUpload} disabled={isProcessing} />
              </label>
            ) : (
              <div className="bg-[#1C1712] p-6 rounded-[2rem] shadow-xl border border-white/5">
                
                <div className="w-full h-24 bg-[#0F0B08] rounded-2xl mb-6 flex items-center justify-center overflow-hidden border border-white/5 relative">
                  <canvas ref={canvasRef} width="300" height="80" className="w-full h-full opacity-90" />
                </div>

                <div className="text-center mb-6">
                  <h2 className="text-sm font-bold text-ivory truncate px-4">{fileName}</h2>
                </div>

                <div className="mb-8">
                  <div className="flex justify-between text-[10px] text-ivory-dim font-mono font-bold mb-3">
                    <span>{formatTime(currentTime)}</span>
                    <span>{formatTime(duration)}</span>
                  </div>
                  <input
                    type="range" min="0" max={duration || 100} step="0.1" value={currentTime}
                    onChange={(e) => setCurrentTime(parseFloat(e.target.value))}
                    onPointerUp={(e) => seekTo(e.target.value)}
                    onKeyUp={(e) => seekTo(e.target.value)}
                    className="w-full h-2 bg-[#241E17] rounded-lg appearance-none cursor-pointer accent-copper-500 mb-4"
                  />
                  
                  <div className="flex items-center justify-between bg-[#0F0B08] p-2 rounded-xl border border-white/5">
                    <div className="flex gap-2">
                      <button onClick={() => setLoopA(currentTime)} className={`px-4 py-1.5 text-xs font-bold rounded-lg transition-all active:scale-95 ${loopA !== null ? 'bg-copper-500 text-white shadow-lg' : 'bg-[#2E271D] text-ivory-dim'}`}>
                        {loopA !== null ? `A: ${formatTime(loopA)}` : 'Início'}
                      </button>
                      <button onClick={() => setLoopB(currentTime)} className={`px-4 py-1.5 text-xs font-bold rounded-lg transition-all active:scale-95 ${loopB !== null ? 'bg-copper-500 text-white shadow-lg' : 'bg-[#2E271D] text-ivory-dim'}`}>
                        {loopB !== null ? `B: ${formatTime(loopB)}` : 'Fim'}
                      </button>
                    </div>
                    {(loopA !== null || loopB !== null) && (
                      <button onClick={() => {setLoopA(null); setLoopB(null);}} className="text-ivory-dim hover:text-red-400 p-2 rounded-lg transition-colors">
                        <X size={18} />
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex justify-center mb-8 relative">
                  <div className="absolute inset-0 bg-copper-500/10 blur-2xl rounded-full scale-125"></div>
                  <button 
                    onClick={togglePlay} disabled={isProcessing || isPreparingPreview}
                    className="relative w-20 h-20 flex items-center justify-center bg-copper-600 hover:bg-copper-500 active:scale-90 text-white rounded-full shadow-[0_10px_30px_rgba(193,101,46,0.3)] transition-all disabled:opacity-70"
                  >
                    {isPreparingPreview ? (
                      <Loader2 size={28} className="animate-spin" />
                    ) : isPlaying ? (
                      <Pause size={28} fill="currentColor" />
                    ) : (
                      <Play size={28} fill="currentColor" className="ml-1" />
                    )}
                  </button>
                </div>
                {isPreparingPreview && (
                  <p className="text-center text-ivory-dim text-xs -mt-6 mb-6">Aplicando tom (motor nativo)...</p>
                )}

                <div className="bg-[#0F0B08] p-4 rounded-2xl mb-4 border border-white/5">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-3">
                      <MicOff size={20} className={removeVocals ? 'text-copper-400' : 'text-ivory-faint'} />
                      <h3 className="font-semibold text-sm text-ivory">Atenuador de Voz</h3>
                    </div>
                    <label className="relative inline-flex items-center cursor-pointer">
                      <input type="checkbox" className="sr-only peer" checked={removeVocals} onChange={() => setRemoveVocals(!removeVocals)} disabled={isProcessing} />
                      <div className="w-11 h-6 bg-[#241E17] peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-copper-500"></div>
                    </label>
                  </div>
                  <p className="text-ivory-faint text-[10px] leading-relaxed mt-3 pt-3 border-t border-white/5">
                    Técnica de cancelamento de canal central (não é separação por IA).
                    Funciona bem em muitas gravações comerciais, mas o resultado varia
                    conforme a mixagem original — pode deixar resíduo de voz ou
                    atenuar levemente instrumentos centralizados (baixo, bumbo).
                  </p>
                </div>


                <div className="bg-[#0F0B08] p-4 rounded-2xl border border-white/5 mb-6">
                  <div className="flex items-baseline justify-between mb-3">
                    <h3 className="font-semibold text-sm text-ivory">Ajuste de Tom</h3>
                    <span className="text-[10px] text-ivory-faint font-mono uppercase tracking-wider">semitons</span>
                  </div>
                  <div className="flex gap-[3px] bg-[#0A0705] p-2 rounded-xl">
                    {[-3, -2, -1, 0, 1, 2, 3].map((val) => (
                      <button
                        key={val} onClick={() => setPitch(val)} disabled={isProcessing}
                        className={`relative flex-1 h-16 rounded-b-lg rounded-t-[3px] font-mono text-xs font-bold
                          transition-all duration-100 active:translate-y-0.5
                          flex flex-col items-center justify-end pb-2
                          ${pitch === val
                            ? 'bg-gradient-to-b from-copper-400 to-copper-600 text-[#1C1712] shadow-[0_1px_0_0_rgba(0,0,0,0.4)_inset,0_2px_6px_rgba(193,101,46,0.5)] translate-y-0.5'
                            : 'bg-gradient-to-b from-ivory to-ivory/80 text-ink-900 shadow-[0_3px_0_0_#00000055,0_4px_8px_rgba(0,0,0,0.3)] hover:from-ivory'}`}
                      >
                        {val === 0 && (
                          <span className={`absolute top-2 w-1 h-1 rounded-full ${pitch === val ? 'bg-[#1C1712]/40' : 'bg-ink-900/30'}`} />
                        )}
                        {val > 0 ? `+${val}` : val}
                      </button>
                    ))}
                  </div>
                </div>

                {isProcessing ? (
                  <div className="w-full bg-[#0F0B08] rounded-2xl p-4 flex flex-col items-center border border-white/5">
                    <div className="flex justify-between w-full text-xs font-bold text-copper-400 mb-2">
                      <span className="animate-pulse">A Renderizar...</span>
                      <span>{renderProgress}%</span>
                    </div>
                    <div className="w-full bg-[#241E17] rounded-full h-1.5">
                      <div className="bg-copper-500 h-full rounded-full transition-all duration-300" style={{ width: `${renderProgress}%` }}></div>
                    </div>
                  </div>
                ) : (
                  <button onClick={processAndSave} className="w-full py-4 bg-white text-black rounded-2xl text-sm font-bold flex justify-center items-center gap-2 active:scale-95 transition-transform">
                    Gravar e Guardar <Download size={18} />
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* ABA 2: PRO */}
        {activeTab === 'pro' && (
          <div className="space-y-6 animate-in fade-in duration-300">
            {!file ? (
              <div className="text-center py-24 px-6 bg-[#1C1712] rounded-[2rem] border border-white/5">
                <Sliders className="w-10 h-10 text-ivory-faint mx-auto mb-4" />
                <h3 className="text-ivory font-bold mb-2">Mesa de Mistura</h3>
                <p className="text-xs text-ivory-dim mb-6">Carregue um ficheiro no menu Básico.</p>
              </div>
            ) : (
              <div className="bg-[#1C1712] p-6 rounded-[2rem] shadow-xl border border-white/5">
                <h2 className="text-lg font-bold mb-8 text-ivory">Equalizador</h2>

                <div className="space-y-8 mb-10">
                  <div>
                    <div className="flex justify-between mb-3">
                      <span className="font-semibold text-sm text-ivory/90">Graves</span>
                      <span className="text-xs text-copper-400 font-bold">{bass} dB</span>
                    </div>
                    <input type="range" min="-15" max="15" value={bass} onChange={(e) => setBass(Number(e.target.value))} className="w-full h-1.5 bg-[#241E17] rounded-lg appearance-none accent-copper-500"/>
                  </div>
                  
                  <div>
                    <div className="flex justify-between mb-3">
                      <span className="font-semibold text-sm text-ivory/90">Médios</span>
                      <span className="text-xs text-copper-400 font-bold">{mid} dB</span>
                    </div>
                    <input type="range" min="-15" max="15" value={mid} onChange={(e) => setMid(Number(e.target.value))} className="w-full h-1.5 bg-[#241E17] rounded-lg appearance-none accent-copper-500"/>
                  </div>

                  <div>
                    <div className="flex justify-between mb-3">
                      <span className="font-semibold text-sm text-ivory/90">Agudos</span>
                      <span className="text-xs text-copper-400 font-bold">{treble} dB</span>
                    </div>
                    <input type="range" min="-15" max="15" value={treble} onChange={(e) => setTreble(Number(e.target.value))} className="w-full h-1.5 bg-[#241E17] rounded-lg appearance-none accent-copper-500"/>
                  </div>
                </div>

                <div className="bg-[#0F0B08] p-4 rounded-2xl border border-white/5 mb-6">
                  <div className="flex items-center justify-between">
                    <div>
                      <h3 className="font-semibold text-sm text-ivory">Compressor / Mastering</h3>
                    </div>
                    <label className="relative inline-flex items-center cursor-pointer">
                      <input type="checkbox" className="sr-only peer" checked={compressor} onChange={() => setCompressor(!compressor)} />
                      <div className="w-11 h-6 bg-[#241E17] peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-copper-500"></div>
                    </label>
                  </div>
                </div>

                <button onClick={() => { setBass(0); setMid(0); setTreble(0); setCompressor(false); }} className="w-full py-3.5 bg-[#241E17] active:scale-95 text-ivory/90 rounded-2xl text-sm font-bold transition-all">
                  Repor Padrão
                </button>
              </div>
            )}
          </div>
        )}

        {/* ABA 3: SALVOS */}
        {activeTab === 'library' && (
          <div className="space-y-4 animate-in fade-in duration-300">
            {library.length > 0 && (
              <div className="flex gap-2 overflow-x-auto pb-2 scrollbar-hide">
                {playlistsDisponiveis.map(pl => (
                  <button 
                    key={pl} onClick={() => setActivePlaylist(pl)}
                    className={`whitespace-nowrap px-4 py-2 rounded-full text-xs font-bold transition-all active:scale-95 ${activePlaylist === pl ? 'bg-copper-500 text-white' : 'bg-[#1C1712] text-ivory-dim border border-white/5'}`}
                  >
                    {pl}
                  </button>
                ))}
              </div>
            )}

            {bibliotecaFiltrada.length === 0 ? (
              <div className="text-center py-24 px-6 bg-[#1C1712] rounded-[2rem] border border-white/5">
                <FolderDown className="w-10 h-10 text-ivory-faint mx-auto mb-4" />
                <h3 className="text-ivory font-bold mb-1">Sem Gravações</h3>
                <p className="text-xs text-ivory-dim">O que exportar irá aparecer aqui.</p>
              </div>
            ) : (
              bibliotecaFiltrada.map((track) => (
                <div key={track.id} className="bg-[#1C1712] p-5 rounded-[1.5rem] border border-white/5 shadow-lg">
                  <div className="flex justify-between items-start mb-4">
                    <div className="flex-1 min-w-0 pr-2">
                      <h3 className="font-bold text-sm text-ivory truncate">{track.name}</h3>
                      <div className="flex gap-2 mt-1.5">
                        <span className="text-[9px] font-bold text-ivory-dim uppercase tracking-wider">{track.details}</span>
                      </div>
                    </div>
                    <button onClick={() => setModal({ show: true, type: 'delete', track: track, input: '' })} className="text-ivory-faint hover:text-red-400 transition-colors">
                      <Trash2 size={18} />
                    </button>
                  </div>
                  
                  <audio controls src={track.url} className="w-full h-10 mb-4 rounded-lg bg-[#0F0B08]" />
                  
                  <div className="grid grid-cols-3 gap-2">
                    <button onClick={() => setModal({ show: true, type: 'playlist', track: track, input: track.playlist || '' })} className="py-3 bg-[#241E17] active:scale-95 rounded-xl flex items-center justify-center gap-1.5 text-xs font-semibold text-ivory/90 transition-all">
                      <ListMusic size={14} /> Mover
                    </button>
                    <button onClick={() => setModal({ show: true, type: 'rename', track: track, input: track.name })} className="py-3 bg-[#241E17] active:scale-95 rounded-xl flex items-center justify-center gap-1.5 text-xs font-semibold text-ivory/90 transition-all">
                      <Edit2 size={14} /> Renomear
                    </button>
                    <button onClick={() => handleExport(track)} className="py-3 bg-copper-600 active:bg-copper-500 text-white active:scale-95 rounded-xl flex items-center justify-center gap-1.5 text-xs font-bold transition-all shadow-[0_4px_15px_rgba(193,101,46,0.3)]">
                      <Share2 size={14} /> Partilhar
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {/* ABA 4: CRÉDITOS */}
        {activeTab === 'credits' && (
          <div className="space-y-6 animate-in fade-in duration-300 flex flex-col items-center justify-center h-full pt-6 pb-6 overflow-y-auto">
            <div className="text-center w-full max-w-sm">
                <div className="w-24 h-24 bg-[#1C1712] border border-white/5 rounded-3xl flex items-center justify-center mx-auto mb-6 shadow-xl">
                    <Piano size={40} className="text-copper-500" />
                </div>
                <h2 className="text-2xl font-display font-black text-ivory mb-1 tracking-wide">KMZ TomPlay</h2>
                <p className="text-ivory-dim text-xs uppercase tracking-widest mb-3">Versão {APP_VERSION}</p>
                <p className="text-ivory-dim text-xs leading-relaxed mb-8 px-2">
                    Ajusta o tom de qualquer música sem alterar a velocidade,
                    pra você encontrar a extensão vocal ideal pra cantar.
                    Processamento 100% local — nenhum áudio sai do seu aparelho.
                </p>

                <div className="bg-[#1C1712] p-6 rounded-3xl border border-white/5 text-left shadow-lg">
                    <p className="text-ivory-faint text-[10px] uppercase tracking-widest font-bold mb-1">Criador</p>
                    <p className="text-ivory font-bold text-sm mb-6">Kauã Mazur dos Reis</p>

                    <p className="text-ivory-faint text-[10px] uppercase tracking-widest font-bold mb-1">Contacto</p>
                    <a href="mailto:kmzsuportt1@gmail.com" className="text-copper-400 font-bold text-sm">kmzsuportt1@gmail.com</a>
                </div>

                <div className="bg-[#1C1712] p-6 rounded-3xl border border-white/5 text-left shadow-lg mt-4">
                    <p className="text-ivory-faint text-[10px] uppercase tracking-widest font-bold mb-4">Bibliotecas de código aberto</p>

                    <div className="mb-4">
                      <p className="text-ivory/90 text-xs font-semibold">SoundTouch (motor de pitch shift)</p>
                      <p className="text-ivory-faint text-[11px]">Licença LGPL-2.1 · Olli Parviainen</p>
                    </div>

                    <div className="mb-4">
                      <p className="text-ivory/90 text-xs font-semibold">lamejs (codificador MP3)</p>
                      <p className="text-ivory-faint text-[11px]">Licença LGPL-3.0 · zhuker/lamejs</p>
                    </div>

                    <div className="mb-4">
                      <p className="text-ivory/90 text-xs font-semibold">Capacitor</p>
                      <p className="text-ivory-faint text-[11px]">Licença MIT · Ionic</p>
                    </div>

                    <div className="mb-4">
                      <p className="text-ivory/90 text-xs font-semibold">React</p>
                      <p className="text-ivory-faint text-[11px]">Licença MIT · Meta</p>
                    </div>

                    <div className="mb-4">
                      <p className="text-ivory/90 text-xs font-semibold">Lucide Icons</p>
                      <p className="text-ivory-faint text-[11px]">Licença ISC</p>
                    </div>

                    <div>
                      <p className="text-ivory/90 text-xs font-semibold">Fontes Roboto Slab e Roboto Mono</p>
                      <p className="text-ivory-faint text-[11px]">Licença SIL OFL 1.1 · via Fontsource</p>
                    </div>
                </div>

                <p className="text-ivory-faint text-[10px] mt-6">
                    Feito com processamento 100% offline · Nenhum dado sai do aparelho
                </p>
            </div>
          </div>
        )}
      </main>

      {/* Navegação Inferior */}
      <nav className="fixed bottom-0 w-full max-w-md bg-[#0F0B08]/95 backdrop-blur-xl border-t border-white/5 flex justify-between px-3 py-2 pb-safe-area z-30">
        <button onClick={() => setActiveTab('studio')} className={`flex flex-col items-center justify-center gap-1 p-2 w-1/4 rounded-xl transition-all active:scale-90 ${activeTab === 'studio' ? 'text-white' : 'text-ivory-faint'}`}>
          <Settings2 size={20} className={activeTab === 'studio' ? 'text-copper-500' : ''} />
          <span className="text-[10px] font-semibold">Básico</span>
        </button>
        <button onClick={() => setActiveTab('pro')} className={`flex flex-col items-center justify-center gap-1 p-2 w-1/4 rounded-xl transition-all active:scale-90 ${activeTab === 'pro' ? 'text-white' : 'text-ivory-faint'}`}>
          <Sliders size={20} className={activeTab === 'pro' ? 'text-copper-500' : ''} />
          <span className="text-[10px] font-semibold">Mixer</span>
        </button>
        <button onClick={() => setActiveTab('library')} className={`flex flex-col items-center justify-center gap-1 p-2 w-1/4 rounded-xl transition-all active:scale-90 relative ${activeTab === 'library' ? 'text-white' : 'text-ivory-faint'}`}>
          <FolderDown size={20} className={activeTab === 'library' ? 'text-copper-500' : ''} />
          <span className="text-[10px] font-semibold">Salvos</span>
          {library.length > 0 && <span className="absolute top-2 right-6 w-2 h-2 bg-copper-500 rounded-full"></span>}
        </button>
        <button onClick={() => setActiveTab('credits')} className={`flex flex-col items-center justify-center gap-1 p-2 w-1/4 rounded-xl transition-all active:scale-90 ${activeTab === 'credits' ? 'text-white' : 'text-ivory-faint'}`}>
          <User size={20} className={activeTab === 'credits' ? 'text-copper-500' : ''} />
          <span className="text-[10px] font-semibold">Créditos</span>
        </button>
      </nav>
      
    </div>
  );
}