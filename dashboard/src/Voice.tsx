import React from "react";
import { elevenLabsTts, DEFAULT_VOICE_ID } from "../../offchain/src/voice.ts";

export interface VoiceSettings { elevenKey: string; voiceId: string; alerts: boolean }
const KEY = "runway.voice";

export function loadSettings(): VoiceSettings {
  try { const s = localStorage.getItem(KEY); if (s) return { voiceId: DEFAULT_VOICE_ID, alerts: true, elevenKey: "", ...JSON.parse(s) }; } catch { /* storage unavailable */ }
  return { elevenKey: "", voiceId: DEFAULT_VOICE_ID, alerts: true };
}
function save(v: VoiceSettings) { try { localStorage.setItem(KEY, JSON.stringify(v)); } catch { /* ignore */ } }

let current: HTMLAudioElement | null = null;

function browserSpeak(text: string) {
  try {
    if (!("speechSynthesis" in window)) return false;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 1.02;
    window.speechSynthesis.speak(u);
    return true;
  } catch { return false; }
}

/** ElevenLabs if a key is set, else (or on error) the browser's free speech engine. */
export async function speak(text: string, v: VoiceSettings): Promise<{ via: string; error?: string }> {
  current?.pause();
  if (v.elevenKey) {
    try {
      const mp3 = await elevenLabsTts(text, v.elevenKey, v.voiceId || DEFAULT_VOICE_ID);
      const url = URL.createObjectURL(new Blob([mp3], { type: "audio/mpeg" }));
      current = new Audio(url);
      await current.play();
      return { via: "elevenlabs" };
    } catch (e) {
      browserSpeak(text);
      return { via: "browser", error: String((e as Error).message ?? e).slice(0, 120) };
    }
  }
  return { via: browserSpeak(text) ? "browser" : "none" };
}

export function Settings({ value, onChange, onTest }: { value: VoiceSettings; onChange: (v: VoiceSettings) => void; onTest: () => void }) {
  const set = (patch: Partial<VoiceSettings>) => { const n = { ...value, ...patch }; save(n); onChange(n); };
  return (
    <section className="panel settings" aria-labelledby="set-h">
      <h2 id="set-h">Voice settings</h2>
      <div className="form">
        <label>ElevenLabs API key (optional, free tier works)
          <input type="password" autoComplete="off" value={value.elevenKey} onChange={(e) => set({ elevenKey: e.target.value.trim() })} placeholder="Leave empty to use your browser's built-in voice" />
        </label>
        <label>Voice ID
          <input value={value.voiceId} onChange={(e) => set({ voiceId: e.target.value.trim() })} />
        </label>
        <label className="check"><input type="checkbox" checked={value.alerts} onChange={(e) => set({ alerts: e.target.checked })} /> Speak alerts when a line is frozen or defaults</label>
        <div className="controls"><button className="btn" onClick={onTest}>Test voice</button></div>
        <p className="footnote">Your key stays in this browser and is sent only to ElevenLabs.</p>
      </div>
    </section>
  );
}
