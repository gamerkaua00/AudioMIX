// Testes de regressão dos utilitários puros (rodam no `npm test` do CI).
import assert from 'node:assert';
import {
  clampSemitones, sampleToInt16, sanitizeFileName, playlistOf,
  exportSampleRate, formatTime, MAX_IMPORT_BYTES, MAX_DURATION_SECONDS,
} from '../src/audioUtils.js';

// Pitch preso a -3..+3 (intervalo do seletor e do teste nativo)
assert.equal(clampSemitones(-3), -3);
assert.equal(clampSemitones(3), 3);
assert.equal(clampSemitones(-9), -3);
assert.equal(clampSemitones(9), 3);
assert.equal(clampSemitones(0), 0);
assert.equal(clampSemitones('x'), 0);

// Clamp Int16: EQ forte não pode dar wrap/estalo
assert.equal(sampleToInt16(0), 0);
assert.equal(sampleToInt16(1), 32767);
assert.equal(sampleToInt16(-1), -32767);
assert.equal(sampleToInt16(2.5), 32767);
assert.equal(sampleToInt16(-2.5), -32767);
assert.equal(sampleToInt16(NaN), 0);
assert.equal(sampleToInt16(Infinity), 0);

// Nome de arquivo seguro p/ cache/compartilhamento
assert.equal(sanitizeFileName('a/b\\c:d'), 'a-b-c-d');
assert.equal(sanitizeFileName('  Música  (Editado) '), 'Música (Editado)');
assert.equal(sanitizeFileName('///'), 'musica-editada');
assert.equal(sanitizeFileName(''), 'musica-editada');
assert.ok(sanitizeFileName('x'.repeat(200)).length <= 80);

// Playlist legada sem campo cai no mesmo nome do chip
assert.equal(playlistOf({}), 'Sem Playlist');
assert.equal(playlistOf({ playlist: '  ' }), 'Sem Playlist');
assert.equal(playlistOf({ playlist: 'Ensaios' }), 'Ensaios');

// Taxa de exportação compatível com lame
assert.equal(exportSampleRate(44100), 44100);
assert.equal(exportSampleRate(48000), 48000);
assert.equal(exportSampleRate(96000), 44100);
assert.equal(exportSampleRate(22050), 22050);

assert.equal(formatTime(0), '00:00');
assert.equal(formatTime(65), '01:05');
assert.equal(formatTime(NaN), '00:00');
assert.equal(formatTime(-5), '00:00');

assert.ok(MAX_IMPORT_BYTES > 0 && MAX_DURATION_SECONDS === 1800);

console.log('OK: audioUtils (pitch/clamp/nome/playlist/taxa/tempo).');
