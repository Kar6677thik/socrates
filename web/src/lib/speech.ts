/**
 * Voice in and out, all in the browser. Speaking text uses the device's own voices. Recordings stay in this tab and are
 * never uploaded. Turning speech into text is optional and off until switched on, because most browsers send the audio
 * to their maker's speech service to do it (Chrome can also do it on the device, which is used when available).
 */

export const canSpeak = () => typeof window !== 'undefined' && 'speechSynthesis' in window;

const voicesReady = () => new Promise<SpeechSynthesisVoice[]>((res) => {
  const now = speechSynthesis.getVoices();
  if (now.length) return res(now);
  const done = () => { clearTimeout(t); speechSynthesis.removeEventListener('voiceschanged', done); res(speechSynthesis.getVoices()); };
  const t = setTimeout(done, 1500);
  speechSynthesis.addEventListener('voiceschanged', done);
});

function pickVoice(voices: SpeechSynthesisVoice[], lang: string) {
  const l = lang.toLowerCase(), base = l.split('-')[0];
  const norm = (v: SpeechSynthesisVoice) => v.lang.toLowerCase().replace('_', '-');
  // Device voices first: nothing leaves the machine and they start at once.
  const by = (f: (v: SpeechSynthesisVoice) => boolean) => voices.find((v) => f(v) && v.localService) ?? voices.find(f);
  return by((v) => norm(v) === l) ?? by((v) => norm(v).startsWith(base)) ?? null;
}

let run = 0;
export function stopSpeaking() { run++; if (canSpeak()) speechSynthesis.cancel(); }

/** Speak text. Resolves true when finished, false when stopped. Rejects when the device has no voice. */
export async function speak(text: string, opts: { lang?: string; rate?: number } = {}): Promise<boolean> {
  if (!canSpeak()) throw new Error('This browser cannot read text aloud.');
  stopSpeaking();
  const mine = run;
  const voices = await voicesReady();
  if (!voices.length) throw new Error('No voice is installed on this device.');
  const lang = opts.lang ?? 'en-IN';
  const voice = pickVoice(voices, lang);
  const plain = text.replace(/[*_`#>|]/g, ' ').replace(/\s+/g, ' ').trim();
  // Sentence by sentence: some browsers cut long utterances off after about 15 seconds.
  for (const part of plain.match(/[^.!?]+[.!?]*\s*/g) ?? [plain]) {
    if (mine !== run) return false;
    await new Promise<void>((res, rej) => {
      const u = new SpeechSynthesisUtterance(part.trim());
      if (voice) u.voice = voice;
      u.lang = voice?.lang ?? lang;
      u.rate = opts.rate ?? 1;
      u.onend = () => res();
      u.onerror = (e) => (e.error === 'canceled' || e.error === 'interrupted' ? res() : rej(new Error(`The voice stopped (${e.error}).`)));
      speechSynthesis.speak(u);
    });
  }
  return mine === run;
}

// ---------------------------------------------------------------- Speech to text

const SR = (): any => (typeof window === 'undefined' ? undefined : (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition);
export const canTranscribe = () => !!SR();

const PREF = 'socrates.transcribe';
export const transcribeOn = () => { try { return localStorage.getItem(PREF) === 'on'; } catch { return false; } };
export const setTranscribe = (on: boolean) => { try { localStorage.setItem(PREF, on ? 'on' : 'off'); } catch {} };

/** Whether this browser can transcribe the language on the device; downloads the language pack when offered. */
export async function onDevice(lang: string): Promise<boolean> {
  const S = SR();
  if (typeof S?.available !== 'function') return false;
  try {
    const o = { langs: [lang], processLocally: true };
    const st = await S.available(o);
    if (st === 'available') return true;
    if (st === 'downloadable' || st === 'downloading') return !!(await S.install(o));
  } catch {}
  return false;
}

/** Live transcription until stop(). onText gets everything heard so far. */
export function transcribe(lang: string, local: boolean, onText: (t: string) => void, onError: (m: string) => void): { stop: () => void } {
  const S = SR();
  const rec = new S();
  let kept = '', current = '', stopped = false;
  rec.lang = lang;
  rec.continuous = true;
  rec.interimResults = true;
  if (local) rec.processLocally = true;
  rec.onresult = (e: any) => {
    current = '';
    for (let i = 0; i < e.results.length; i++) current += e.results[i][0].transcript + ' ';
    onText((kept + current).replace(/\s+/g, ' ').trim());
  };
  rec.onerror = (e: any) => {
    if (e.error === 'no-speech' || e.error === 'aborted') return;
    stopped = true;
    onError(e.error === 'not-allowed' || e.error === 'service-not-allowed' ? 'Transcription is blocked in this browser.' : `Transcription stopped (${e.error}).`);
  };
  // Browsers end a session after a pause; carry on until told to stop.
  rec.onend = () => { kept += current; current = ''; if (!stopped) try { rec.start(); } catch {} };
  rec.start();
  return { stop: () => { stopped = true; try { rec.stop(); } catch {} } };
}
