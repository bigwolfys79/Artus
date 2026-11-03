/**
 * Глобальная подготовка тестового окружения (vitest setupFiles).
 * Выполняется ДО импорта тестируемых модулей: tts.ts при загрузке модуля
 * вешает хук на speechSynthesis, который в jsdom отсутствует.
 */
// jsdom не умеет speechSynthesis — минимальная заглушка
(globalThis as Record<string, unknown>).speechSynthesis = {
  onvoiceschanged: null,
  getVoices: () => [],
};
