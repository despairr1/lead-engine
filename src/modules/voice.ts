// The AI caller's voice and ears. Both run on this computer, inside the app, on the processor (the sherpa-onnx package):
// Pocket TTS speaks in any voice it is given a short recording of, Parakeet turns speech into text, and Silero hears
// when someone is talking. Nothing here decides what is said: the words come from caller.ts.
//
// The models and voices live in data/voice (not synced: each device downloads its own with `voice-setup`).
// A cloned voice is a recording someone added; it is only taken with a tick that the speaker agreed, kept beside it.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { config } from '../config';
import { errMsg, logger } from '../utils/logger';
import { CALLER_NAMES } from './caller';

export const voiceDir = () => path.join(path.dirname(path.resolve(config.DB_PATH)), 'voice');
const EAR = 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8';
const MOUTH = 'sherpa-onnx-pocket-tts-2026-01-26'; // copies a voice from a recording: used for voices added here (cloned)
const STEADY = 'kokoro-multi-lang-v1_0'; // fixed voices: every line the same person (the cloning engine drifts from line to line)
const SHERPA = 'https://github.com/k2-fsa/sherpa-onnx/releases/download';
/** The voices that come with the app: Kokoro's American English speakers (Apache 2.0), by their place in its voice table. */
const STOCK: Record<string, number> = { heart: 3, bella: 2, nicole: 6, sarah: 9, michael: 16, adam: 11, eric: 13, liam: 15 };
/** What `voice-setup` fetches: where it goes under data/voice, where it comes from, and the files that show it is all there. */
const DOWNLOADS: { to: string; url: string; files: string[] }[] = [
  { to: 'models/silero_vad.onnx', url: `${SHERPA}/asr-models/silero_vad.onnx`, files: [''] },
  { to: `models/${EAR}`, url: `${SHERPA}/asr-models/${EAR}.tar.bz2`, files: ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt'] },
  { to: `models/${MOUTH}`, url: `${SHERPA}/tts-models/${MOUTH}.tar.bz2`, files: ['lm_flow.onnx', 'lm_main.onnx', 'encoder.onnx', 'decoder.onnx', 'text_conditioner.onnx', 'vocab.json', 'token_scores.json'] },
  { to: `models/${STEADY}`, url: `${SHERPA}/tts-models/${STEADY}.tar.bz2`, files: ['model.onnx', 'voices.bin', 'tokens.txt', 'lexicon-us-en.txt'] },
];
const model = (...parts: string[]) => path.join(voiceDir(), 'models', ...parts);
const here = (d: { to: string; files: string[] }) => d.files.every((f) => fs.existsSync(path.join(voiceDir(), d.to, f)));

// The package has no TypeScript types, and it is loaded only when first used, so the app and the self-test run without it.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Sherpa = any;
let lib: Sherpa;
const sherpa = (): Sherpa => (lib ??= createRequire(import.meta.url)('sherpa-onnx-node'));

/** The voice can be used on this device: the models are downloaded and there is at least one voice to speak in. */
export const voiceReady = () => DOWNLOADS.every(here) && listVoices().length > 0;

/** Downloads the speech models (about 1.3 GB), which include the built-in voices. Safe to run again: what is already there is kept. */
export async function runVoiceSetup(): Promise<void> {
  const fetchTo = async (url: string, file: string) => {
    const res = await fetch(url);
    if (!res.ok || !res.body) throw new Error(`could not download ${url}: ${res.status}`);
    await pipeline(Readable.fromWeb(res.body as never), fs.createWriteStream(file));
  };
  for (const d of DOWNLOADS) {
    if (here(d)) continue;
    const target = path.join(voiceDir(), d.to);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    logger.info({ file: d.to }, 'voice: downloading');
    const part = `${target}.part`;
    await fetchTo(d.url, part);
    if (d.url.endsWith('.tar.bz2')) {
      // Unpacked beside the target and moved into place at the end, so a half-unpacked model is never taken for a whole one.
      const tmp = `${target}.unpack`;
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.mkdirSync(tmp);
      const tar = spawnSync('tar', ['-xjf', path.basename(part), '-C', path.basename(tmp)], { cwd: path.dirname(target), windowsHide: true });
      if (tar.status !== 0) throw new Error(`could not unpack ${d.to}: ${tar.stderr?.toString().slice(0, 300) || tar.error?.message}`);
      fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(path.join(tmp, path.basename(target)), target);
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(part);
    } else fs.renameSync(part, target);
    logger.info({ file: d.to }, 'voice: ready');
  }
}

// ---- Voices -----------------------------------------------------------------------------------------------------

const voiceFile = (id: string) => path.join(voiceDir(), 'voices', `${id}.wav`);
const VOICE_ID = /^[a-z][a-z0-9_-]{0,29}$/;

/** The voices on this device. `mine` marks one somebody recorded or uploaded here (a cloned voice). */
export function listVoices(): { id: string; mine: boolean }[] {
  const stock = here(DOWNLOADS.find((d) => d.to.endsWith(STEADY))!) ? Object.keys(STOCK).map((id) => ({ id, mine: false })) : [];
  const dir = path.join(voiceDir(), 'voices');
  // Only recordings added here, with the speaker's consent beside them (<name>.json); older sample voices are left out.
  const mine = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json') && VOICE_ID.test(f.slice(0, -5)) && fs.existsSync(path.join(dir, `${f.slice(0, -5)}.wav`))).map((f) => ({ id: f.slice(0, -5), mine: true })) : [];
  return [...stock.sort((a, b) => a.id.localeCompare(b.id)), ...mine.sort((a, b) => a.id.localeCompare(b.id))];
}

/**
 * Adds a voice from a recording (16-bit mono samples). The model copies the speaker from the first 12 seconds, so it wants
 * 8 to 60 seconds of one person talking. `consent` must be true: the person adding it says it is their own voice or that
 * they have the speaker's written permission, and that statement is kept beside the recording.
 */
export function addVoice(name: string, pcm: Int16Array, sampleRate: number, consent: boolean): string {
  const id = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!VOICE_ID.test(id)) throw new Error('Give the voice a short name that starts with a letter.');
  if (!consent) throw new Error('A voice can only be added when it is your own or the speaker gave written permission.');
  if (id in STOCK || fs.existsSync(voiceFile(id))) throw new Error(`There is already a voice called "${id}". Remove it first or pick another name.`);
  const seconds = pcm.length / sampleRate;
  if (!(sampleRate >= 8000 && sampleRate <= 48000) || seconds < 8 || seconds > 60) throw new Error('The recording should be 8 to 60 seconds of one person talking.');
  const samples = Float32Array.from(pcm, (v) => v / 32768);
  if (Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length) < 0.005) throw new Error('That recording is silent. Check the microphone and try again.');
  fs.mkdirSync(path.dirname(voiceFile(id)), { recursive: true });
  sherpa().writeWave(voiceFile(id), { samples, sampleRate });
  fs.writeFileSync(voiceFile(id).replace(/\.wav$/, '.json'), JSON.stringify({ added_at: new Date().toISOString(), consent: 'Added by the operator, who confirmed it is their own voice or that the speaker gave written permission.' }, null, 2));
  references.delete(id);
  return id;
}

/** Removes a voice and everything spoken in it. */
export function removeVoice(id: string): void {
  if (!VOICE_ID.test(id) || id in STOCK) return; // the built-in voices are part of the model
  for (const f of [voiceFile(id), voiceFile(id).replace(/\.wav$/, '.json'), path.join(voiceDir(), 'cache', id)]) fs.rmSync(f, { recursive: true, force: true });
  references.delete(id);
}

/** The voice and first name for one call: the ones chosen in settings, otherwise picked at random from what this device has. */
export function persona(voice = config.CALLER_VOICE, name = config.CALLER_NAME): { voice: string | null; name: string } {
  const all = listVoices().map((v) => v.id);
  const pick = <T>(a: readonly T[]): T | undefined => a[Math.floor(Math.random() * a.length)];
  return { voice: voice && all.includes(voice) ? voice : (pick(all) ?? null), name: name || pick(CALLER_NAMES)! };
}

// ---- Speaking ---------------------------------------------------------------------------------------------------

let mouth: Promise<Sherpa> | null = null;
const tts = () =>
  (mouth ??= sherpa().OfflineTts.createAsync({
    model: {
      pocket: { lmFlow: model(MOUTH, 'lm_flow.onnx'), lmMain: model(MOUTH, 'lm_main.onnx'), encoder: model(MOUTH, 'encoder.onnx'), decoder: model(MOUTH, 'decoder.onnx'), textConditioner: model(MOUTH, 'text_conditioner.onnx'), vocabJson: model(MOUTH, 'vocab.json'), tokenScoresJson: model(MOUTH, 'token_scores.json'), voiceEmbeddingCacheCapacity: 50 },
      numThreads: 4,
      provider: 'cpu',
    },
    maxNumSentences: 1,
  }));
let steady: Promise<Sherpa> | null = null;
const fixedVoices = () =>
  (steady ??= sherpa().OfflineTts.createAsync({
    model: {
      kokoro: { model: model(STEADY, 'model.onnx'), voices: model(STEADY, 'voices.bin'), tokens: model(STEADY, 'tokens.txt'), lexicon: model(STEADY, 'lexicon-us-en.txt') },
      numThreads: Math.max(4, Math.min(16, os.cpus().length - 4)), // 16 threads made a line in 1.5 s here, 4 in 4 s
      provider: 'cpu',
    },
    maxNumSentences: 1,
  }));
const references = new Map<string, { samples: Float32Array; sampleRate: number }>();
const reference = (voice: string) => references.get(voice) ?? references.set(voice, sherpa().readWave(voiceFile(voice))).get(voice)!;

const NUMBER: Record<string, string> = { zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', dot: '' };
const squash = (t: string) => t.toLowerCase().replace(/[a-z]+/g, (w) => NUMBER[w] ?? w).replace(/[^a-z0-9]/g, '');
/** How alike two sentences are once spacing, punctuation and the spelling of digits are set aside: 1 is the same, 0 nothing in common. */
export function closeness(a: string, b: string): number {
  const [s, t] = [squash(a), squash(b)];
  if (!s.length || !t.length) return s === t ? 1 : 0;
  let row = Array.from({ length: t.length + 1 }, (_, i) => i);
  for (let i = 1; i <= s.length; i++) {
    const next = [i];
    for (let j = 1; j <= t.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (s[i - 1] === t[j - 1] ? 0 : 1));
    row = next;
  }
  return 1 - row[t.length]! / Math.max(s.length, t.length);
}
/**
 * A clip is good when it is heard back as the words it was given and starts with the right word: this model sometimes
 * swallows or smears the first word. The bar is not 1 because the listener spells names its own way ("Bent" for "Bint").
 */
export const heardRight = (text: string, heard: string) => closeness(text, heard) >= 0.9 && squash(heard).startsWith(squash(text).slice(0, 4));

// The variation setting is part of the name, so a change remakes the lines (the default keeps the older names).
const clipFile = (voice: string, text: string) => path.join(voiceDir(), 'cache', voice, `${createHash('sha1').update(config.CALLER_VARIATION === 0.7 ? text : `${config.CALLER_VARIATION}\n${text}`).digest('hex').slice(0, 20)}.wav`);
/** This line is already spoken in this voice: it will play at once. */
export const spoken = (voice: string, text: string) => fs.existsSync(clipFile(voice, text));
// One clip at a time (the model uses every core it is given), but a line someone is waiting to hear goes ahead of lines
// being prepared in the background: otherwise a new call's first line waits behind a whole call's worth of warm-up.
type Job = { run: () => Promise<void>; urgent: boolean };
const jobs: Job[] = [];
let working = false;
const ahead = (job: Job) => {
  const at = jobs.findIndex((j) => !j.urgent);
  if (at === -1) jobs.push(job);
  else jobs.splice(at, 0, job);
};
async function work(): Promise<void> {
  if (working) return;
  working = true;
  while (jobs.length) await jobs.shift()!.run();
  working = false;
}
const making = new Map<string, { made: Promise<Buffer>; job: Job }>();

/**
 * One line spoken in a voice, as a WAV file (24 kHz). Kept on disk, so each line is only ever made once per voice.
 * A whole line at a time: the model is at its worst on a few words alone. A new clip is listened to before it is kept:
 * if it is not heard back as the words it was given, it is made again (up to four tries, the best one wins), so a
 * garbled clip is not what a business owner hears.
 */
export function speak(voice: string, text: string, urgent = true): Promise<Buffer> {
  const file = clipFile(voice, text);
  if (fs.existsSync(file)) return fs.promises.readFile(file);
  const key = `${voice}\n${text}`;
  const running = making.get(key);
  if (running) {
    // Asked for now while it waits in the background queue: move it to the front.
    const at = jobs.indexOf(running.job);
    if (urgent && !running.job.urgent && at !== -1) {
      jobs.splice(at, 1);
      running.job.urgent = true;
      ahead(running.job);
    }
    return running.made;
  }
  let run!: () => Promise<Buffer>;
  let job!: Job;
  const made = new Promise<Buffer>((resolve, reject) => {
    job = { urgent, run: () => run().then(resolve, reject) };
    making.set(key, { made: null as never, job });
    if (urgent) ahead(job);
    else jobs.push(job);
  });
  making.get(key)!.made = made;
  run = async () => {
    if (voice in STOCK) {
      // A fixed voice says a line the same way every time: one take, nothing to choose between.
      const audio = await (await fixedVoices()).generateAsync({ text, enableExternalBuffer: false, generationConfig: new (sherpa().GenerationConfig)({ sid: STOCK[voice], speed: 1.0 }) });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      sherpa().writeWave(`${file}.part`, { samples: audio.samples, sampleRate: audio.sampleRate });
      fs.renameSync(`${file}.part`, file);
      return fs.promises.readFile(file);
    }
    const engine = await tts();
    const ref = reference(voice);
    let best: { samples: Float32Array; sampleRate: number; score: number } | null = null;
    // Someone waiting gets two tries at most: an unusual business name is often misheard by the check, not misspoken.
    for (const seed of job.urgent ? [42, 7] : [42, 7, 1234, 99]) {
      const audio = await engine.generateAsync({ text, enableExternalBuffer: false, generationConfig: new (sherpa().GenerationConfig)({ speed: 1.0, referenceAudio: ref.samples, referenceSampleRate: ref.sampleRate, numSteps: 5, extra: { max_reference_audio_len: 12, seed, temperature: config.CALLER_VARIATION } }) });
      // Listened to with a little quiet in front, as a person would hear it: a stray sound before the first word shows up.
      const pcm: Float32Array = new (sherpa().LinearResampler)(audio.sampleRate, 16000).resample(audio.samples, true);
      const padded = new Float32Array(pcm.length + 9600);
      padded.set(pcm, 4800);
      const heard = await hear(padded);
      const score = closeness(text, heard) + (heardRight(text, heard) ? 1 : 0);
      if (!best || score > best.score) best = { samples: audio.samples, sampleRate: audio.sampleRate, score };
      if (score > 1) break;
      logger.debug({ voice, text, heard }, 'voice: a clip did not come out right, trying again');
    }
    if (best!.score <= 1) logger.warn({ voice, text }, 'voice: this line did not come out clearly in this voice');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    sherpa().writeWave(`${file}.part`, { samples: best!.samples, sampleRate: best!.sampleRate });
    fs.renameSync(`${file}.part`, file);
    return fs.promises.readFile(file);
  };
  void made.catch(() => {}).finally(() => making.delete(key));
  void work();
  return made;
}

/** Nobody is waiting for this line any more (the call was started over or closed): it goes back behind the lines someone is. */
export function notNeeded(voice: string, text: string): void {
  const job = making.get(`${voice}\n${text}`)?.job;
  const at = job ? jobs.indexOf(job) : -1;
  if (!job || at === -1 || !job.urgent) return;
  jobs.splice(at, 1);
  job.urgent = false;
  jobs.push(job);
}

let warming = 0;
/**
 * Speaks lines ahead of time, in the background, so they play at once when they are needed. One at a time, behind any
 * line someone is waiting for; a newer call's warm-up replaces this one (Start over picks a new voice each time).
 */
export async function warm(voice: string, lines: string[]): Promise<void> {
  const me = ++warming;
  try {
    for (const l of lines) {
      if (me !== warming) return;
      await speak(voice, l, false);
    }
  } catch (err) {
    logger.warn({ voice, err: errMsg(err) }, 'voice: could not prepare the lines ahead of time');
  }
}

// ---- Hearing ----------------------------------------------------------------------------------------------------

let recognizer: Sherpa = null;
/** What was said in a stretch of 16 kHz audio. */
export async function hear(samples: Float32Array): Promise<string> {
  recognizer ??= new (sherpa().OfflineRecognizer)({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: { transducer: { encoder: model(EAR, 'encoder.int8.onnx'), decoder: model(EAR, 'decoder.int8.onnx'), joiner: model(EAR, 'joiner.int8.onnx') }, tokens: model(EAR, 'tokens.txt'), numThreads: 4, provider: 'cpu', modelType: 'nemo_transducer' },
  });
  const stream = recognizer.createStream();
  stream.acceptWaveform({ samples, sampleRate: 16000 });
  await recognizer.decodeAsync(stream);
  return String(recognizer.getResult(stream).text ?? '').trim();
}

const WINDOW = 512; // samples the voice detector takes at a time (32 ms at 16 kHz)

/**
 * Listens to one side of a live conversation. Feed it 16 kHz audio as it arrives; it says whether someone is talking
 * right now (to stop the caller's own voice when it is talked over) and returns what they said once they stop:
 * after half a second of quiet, or longer when `patient` (an email address being spelled out).
 */
export function newEar() {
  const vad = new (sherpa().Vad)({ sileroVad: { model: model('silero_vad.onnx'), threshold: config.CALLER_HEARING, minSpeechDuration: config.CALLER_INTERRUPT_MS / 1000, minSilenceDuration: config.CALLER_WAIT_MS / 1000, windowSize: WINDOW }, sampleRate: 16000, numThreads: 1 }, 30);
  let rest = new Float32Array(0);
  let parts: string[] = [];
  let quietMs = 0;
  return {
    async feed(pcm: Int16Array, patient = false): Promise<{ speaking: boolean; heard: string | null }> {
      const all = new Float32Array(rest.length + pcm.length);
      all.set(rest);
      for (let i = 0; i < pcm.length; i++) all[rest.length + i] = pcm[i]! / 32768;
      let at = 0;
      for (; at + WINDOW <= all.length; at += WINDOW) vad.acceptWaveform(all.subarray(at, at + WINDOW));
      rest = all.slice(at);
      while (!vad.isEmpty()) {
        const text = await hear(vad.front(false).samples);
        vad.pop();
        if (text) parts.push(text);
      }
      const speaking = Boolean(vad.isDetected());
      quietMs = speaking ? 0 : quietMs + (pcm.length / 16000) * 1000;
      if (!parts.length || speaking || (patient && quietMs < config.CALLER_EMAIL_WAIT_MS)) return { speaking, heard: null };
      const heard = parts.join(' ');
      parts = [];
      return { speaking, heard };
    },
  };
}
