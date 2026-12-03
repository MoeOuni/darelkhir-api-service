import { getJsonSecret } from '@libs/secrets';

/**
 * Voice notes into words, for the assistant.
 *
 * Claude has no ears, so listening is bought separately, from whoever hears
 * Tunisian Derja best for the money. It is Fish Audio's speech recognition, the
 * one Dar El Khir already uses: the language is left for it to detect, because a
 * sentence here is Derja and French at once.
 *
 * The key lives in Secrets Manager — {"apiKey": "…"} under SPEECH_SECRET_NAME —
 * and is read when first needed, never at deploy.
 */

type SpeechSecret = { apiKey?: string; baseUrl?: string; language?: string };

export class SpeechNotConfiguredError extends Error {}

let secret: SpeechSecret | undefined;

async function speechSecret(): Promise<SpeechSecret> {
  if (secret?.apiKey) return secret;
  try {
    secret = await getJsonSecret<SpeechSecret>(process.env.SPEECH_SECRET_NAME ?? '');
  } catch {
    secret = undefined;
  }
  if (!secret?.apiKey) throw new SpeechNotConfiguredError('The speech key is missing');
  return secret;
}

export async function transcribe(audio: Uint8Array, mime: string, fileName: string): Promise<{ text: string; seconds: number }> {
  const { apiKey, baseUrl, language } = await speechSecret();

  const form = new FormData();
  // Copied into a plain ArrayBuffer: a Node Buffer can be a view onto a shared pool.
  const bytes = new Uint8Array(audio.byteLength);
  bytes.set(audio);
  form.append('audio', new Blob([bytes], { type: mime }), fileName);
  if (language) form.append('language', language);
  // Timestamps are for subtitles; only the words matter here.
  form.append('ignore_timestamps', 'true');

  const response = await fetch(`${baseUrl || 'https://api.fish.audio'}/v1/asr`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    throw new Error(`Transcription refused: ${response.status} ${(await response.text()).slice(0, 300)}`);
  }

  const heard = (await response.json()) as { text?: string; duration?: number };
  const seconds = heard.duration ?? 0;
  console.log(JSON.stringify({
    level: 'INFO',
    message: 'Heard a voice note',
    bytes: audio.byteLength,
    seconds: Math.round(seconds * 10) / 10,
    chars: heard.text?.length ?? 0,
    // Their published rate.
    usd: Math.round((seconds / 60) * 0.006 * 10000) / 10000,
  }));
  return { text: (heard.text ?? '').trim(), seconds };
}
