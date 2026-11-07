import { loadSettings } from "./settings";
import { getSecret } from "./secrets";
import { L, getLang } from "./i18n";
import { LANG_CODES } from "./tts";

/**
 * Голосовой ввод через Whisper-совместимый API (OpenAI / локальный сервер).
 * Запись: MediaRecorder → webm → POST /v1/audio/transcriptions.
 */
export class SpeechInput {
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private stream: MediaStream | null = null;
  // Поколение сессии: любой stop/cancel/повторный start увеличивает счётчик,
  // и стрим, открытый ПОСЛЕ этого, признаёт себя устаревшим и гасится.
  // Без этого «стоп» во время полёта getUserMedia оставлял живой трек микрофона.
  private generation = 0;
  private starting: Promise<void> | null = null;

  async start(device?: string): Promise<void> {
    if (this.recorder || this.starting) this.cancel(); // повторный start без stop — гасим прежний трек (утечка микрофона)
    const gen = ++this.generation;
    const starting = (async () => {
      // device — микрофон из настроек; без него WebView берёт системный по умолчанию
      // (который может быть виртуальным, например NVIDIA Broadcast)
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: device ? { deviceId: { exact: device } } : true,
      });
      if (gen !== this.generation) {
        // пока стрим открывался, пришёл stop/cancel/новый start — гасим его
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      this.stream = stream;
      this.chunks = [];
      this.recorder = new MediaRecorder(stream);
      this.recorder.ondataavailable = (e) => {
        if (e.data.size > 0) this.chunks.push(e.data);
      };
      this.recorder.start();
    })();
    this.starting = starting.finally(() => {
      if (this.starting === starting) this.starting = null;
    });
    await this.starting;
  }

  /** Остановить запись и распознать. Возвращает текст или null. */
  async stop(): Promise<string | null> {
    this.generation++;
    if (this.starting) {
      // start() ещё в полёте: когда getUserMedia завершится, стрим погаснет сам
      await this.starting.catch(() => {});
      return null;
    }
    const { sttUrl } = loadSettings();
    const sttKey = getSecret("sttKey"); // ключ — из DPAPI-хранилища, не из localStorage
    const rec = this.recorder;
    if (!rec) return null;

    const blob: Blob = await new Promise((resolve) => {
      rec.onstop = () => resolve(new Blob(this.chunks, { type: "audio/webm" }));
      rec.stop();
    });
    this.stream?.getTracks().forEach((t) => t.stop());
    this.recorder = null;
    this.stream = null;

    if (!sttUrl) return null;
    if (blob.size < 2000) return null;

    const base = sttUrl.replace(/\/+$/, "");
    const form = new FormData();
    form.append("file", blob, "speech.webm");
    form.append("model", "whisper-1");
    // язык распознавания — из настроек, не хардкод: при answerLang="English"
    // захардкоженное "ru" превращало английскую речь в русскую транслитерацию
    const s = loadSettings();
    const lang = LANG_CODES[s.answerLang] ?? (getLang() === "en" ? "en" : "ru");
    form.append("language", lang);
    const headers: Record<string, string> = {};
    if (sttKey) headers["Authorization"] = `Bearer ${sttKey}`;

    // таймаут обязателен: зависший сервер — вечное «думаю» и мёртвый статус
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15_000);
    let resp: Response;
    try {
      resp = await fetch(`${base}/v1/audio/transcriptions`, {
        method: "POST",
        headers,
        body: form,
        signal: ctrl.signal,
      });
    } catch (e) {
      if (ctrl.signal.aborted)
        throw new Error(L("распознавание не ответило за 15 секунд", "recognition did not respond within 15 seconds"));
      throw e;
    } finally {
      clearTimeout(timer);
    }
    if (!resp.ok) throw new Error(`STT ${resp.status}: ${await resp.text()}`);
    const data = (await resp.json()) as { text?: string };
    const text = data.text?.trim() ?? "";
    return text || null;
  }

  cancel(): void {
    this.generation++;
    this.recorder?.stop();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.recorder = null;
    this.stream = null;
  }
}
