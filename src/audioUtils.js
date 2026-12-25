// Utilitários puros do KMZ TomPlay (sem React/DOM), testáveis em Node
// por tools/test-audio-utils.mjs.

// Limites de importação: decodeAudioData carrega o áudio inteiro em RAM
// (PCM float32). Sem teto, um arquivo gigante derruba a WebView por OOM.
export const MAX_IMPORT_BYTES = 150 * 1024 * 1024; // 150 MB
export const MAX_DURATION_SECONDS = 30 * 60; // 30 min

// O seletor de tom só oferece -3..+3; qualquer outro valor (bug de UI,
// estado corrompido) é preso nesse intervalo antes de ir ao motor nativo.
export function clampSemitones(value) {
  const n = Math.round(Number(value) || 0);
  return Math.max(-3, Math.min(3, n));
}

// Float [-1,1] -> Int16 com clamp. EQ/compressor podem passar de 1.0;
// sem clamp, a conversão para Int16 "dá a volta" (wrap) e vira estalo.
export function sampleToInt16(value) {
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.max(-1, Math.min(1, value));
  return Math.round(clamped * 32767);
}

// Nome seguro para arquivo no cache/compartilhamento: nomes renomeados
// pelo usuário podem conter "/" etc., o que quebraria o caminho.
export function sanitizeFileName(name) {
  const clean = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 80)
    .trim();
  return clean || 'musica-editada';
}

// Faixas antigas podem não ter playlist; o filtro precisa usar o mesmo
// nome exibido no chip ("Sem Playlist"), senão o chip abre lista vazia.
export function playlistOf(track) {
  const p = track && typeof track.playlist === 'string' ? track.playlist.trim() : '';
  return p || 'Sem Playlist';
}

// Taxas que o codificador MP3 (lame) aceita. Aparelhos com AudioContext
// a 96 kHz gerariam MP3 inválido; nesses casos exporta reamostrado.
export const MP3_SAMPLE_RATES = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];
export function exportSampleRate(sampleRate) {
  return MP3_SAMPLE_RATES.includes(sampleRate) ? sampleRate : 44100;
}

export function formatTime(time) {
  if (!Number.isFinite(time) || time < 0) return '00:00';
  const min = Math.floor(time / 60).toString().padStart(2, '0');
  const sec = Math.floor(time % 60).toString().padStart(2, '0');
  return `${min}:${sec}`;
}
