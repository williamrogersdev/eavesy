/**
 * Fetches public recordings that come with human transcripts, as `--cases`
 * folders for compare.ts, so engines can be compared without anyone's own
 * recordings: AMI meetings (CC BY 4.0), each from the headsets and from one
 * microphone across the room, and FLEURS read sentences (CC BY 4.0) in
 * several languages. Needs ffmpeg and unzip.
 *
 *   bun bench/engines/public.ts <folder> [--minutes 10]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { RATE, readWav, writeWav } from '../common';
import { amiReference, fleursRows } from './references';

const AMI = 'https://groups.inf.ed.ac.uk/ami';
/** One meeting from each site of AMI's usual test set: Edinburgh, Idiap, TNO and an unscripted one. */
const MEETINGS = ['ES2004a', 'IS1009a', 'TS3003a', 'EN2002a'];
const MICS = { headsets: 'Mix-Headset', room: 'Array1-01' };
const FLEURS = 'https://huggingface.co/datasets/google/fleurs/resolve/main/data';
const LANGUAGES = { en: 'en_us', es: 'es_419', fr: 'fr_fr', de: 'de_de', pt: 'pt_br' };
const PAUSE = new Float32Array(RATE / 2);

const { values, positionals } = parseArgs({ allowPositionals: true, options: { minutes: { type: 'string', default: '10' } } });
const seconds = Number(values.minutes) * 60;
if (!positionals[0] || !(seconds > 0)) {
  console.error('Usage: bun bench/engines/public.ts <folder> [--minutes 10]');
  process.exit(1);
}
const root = resolve(positionals[0]);
const temp = mkdtempSync(join(tmpdir(), 'eavesy-public-'));

const run = (command: string, args: string[]) => execFileSync(command, args, { stdio: ['ignore', 'ignore', 'inherit'] });

/** Saves a URL to a file and returns the path. */
function download(url: string): string {
  const file = join(temp, String(Bun.hash(url)));
  if (!existsSync(file)) run('curl', ['-sSfL', '--retry', '4', '--max-time', '900', '-o', file, url]);
  return file;
}

function save(name: string, language: string, reference: string, writeAudio: (path: string) => void) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeAudio(join(dir, 'audio.wav'));
  writeFileSync(join(dir, 'reference.txt'), `${reference}\n`);
  writeFileSync(join(dir, 'language.txt'), `${language}\n`);
  console.log(`${name}: ${reference.split(/\s+/).length} words`);
}

function ami() {
  const annotations = join(temp, 'ami');
  run('unzip', ['-q', '-o', download(`${AMI}/AMICorpusAnnotations/ami_public_manual_1.6.2.zip`), 'words/*', '-d', annotations]);
  for (const meeting of MEETINGS) {
    const tracks = ['A', 'B', 'C', 'D', 'E']
      .map((speaker) => ({ speaker, file: join(annotations, 'words', `${meeting}.${speaker}.words.xml`) }))
      .filter(({ file }) => existsSync(file))
      .map(({ speaker, file }) => ({ speaker, xml: readFileSync(file, 'latin1') }));
    const reference = amiReference(tracks, seconds).map((turn) => `${turn.speaker}: ${turn.text}`).join('\n');
    for (const [mic, track] of Object.entries(MICS)) {
      const source = download(`${AMI}/AMICorpusMirror/amicorpus/${meeting}/audio/${meeting}.${track}.wav`);
      save(`ami-${meeting}-${mic}`, 'en', reference, (path) =>
        run('ffmpeg', ['-v', 'error', '-y', '-i', source, '-t', String(seconds), '-ac', '1', '-ar', String(RATE), '-sample_fmt', 's16', path]));
    }
  }
}

/** Test sentences joined with half a second between them, up to the length asked for. */
function fleurs() {
  for (const [language, config] of Object.entries(LANGUAGES)) {
    const clips = join(temp, config);
    mkdirSync(clips, { recursive: true });
    run('tar', ['-xzf', download(`${FLEURS}/${config}/audio/test.tar.gz`), '-C', clips]);
    const audio: Float32Array[] = [];
    const lines: string[] = [];
    let length = 0;
    for (const row of fleursRows(readFileSync(download(`${FLEURS}/${config}/test.tsv`), 'utf8'))) {
      if (length >= seconds * RATE) break;
      const wav = join(temp, 'clip.wav');
      run('ffmpeg', ['-v', 'error', '-y', '-i', join(clips, 'test', row.file), '-ac', '1', '-ar', String(RATE), '-sample_fmt', 's16', wav]);
      const samples = Float32Array.from(readWav(readFileSync(wav)), (s) => s / 32768);
      audio.push(samples, PAUSE);
      lines.push(row.text);
      length += samples.length + PAUSE.length;
    }
    const joined = new Float32Array(length);
    let at = 0;
    for (const part of audio) {
      joined.set(part, at);
      at += part.length;
    }
    save(`fleurs-${language}`, language, lines.join('\n'), (path) => writeFileSync(path, writeWav(joined)));
  }
}

try {
  ami();
  fleurs();
} finally {
  rmSync(temp, { recursive: true, force: true });
}
