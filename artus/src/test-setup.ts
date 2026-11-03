/**
 * Глобальная подготовка тестового окружения (vitest setupFiles).
 * Выполняется ДО импорта тестируемых модулей: tts.ts при загрузке модуля
 * вешает хук на speechSynthesis, который в jsdom отсутствует.
 */
// jsdom не умеет speechSynthesis — заглушка с методами, которые дёргает tts.ts
// (stopSpeaking вызывает cancel; без него — unhandled rejection в CI),
// плюс класс SpeechSynthesisUtterance, который speak() создаёт
class SpeechSynthesisUtteranceStub {
  text = "";
  lang = "";
  voice: unknown = null;
  rate = 1;
  volume = 1;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(text?: string) {
    if (text) this.text = text;
  }
}
(globalThis as Record<string, unknown>).SpeechSynthesisUtterance = SpeechSynthesisUtteranceStub;
(globalThis as Record<string, unknown>).speechSynthesis = {
  onvoiceschanged: null,
  getVoices: () => [],
  cancel: () => {},
  pause: () => {},
  resume: () => {},
  speak: () => {},
  speaking: false,
  pending: false,
};
