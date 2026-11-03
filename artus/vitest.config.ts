import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // jsdom: скиллы импортируют модули с window/localStorage (tts, settings, core)
    environment: "jsdom",
    // заглушки браузерных API до загрузки модулей (см. src/test-setup.ts)
    setupFiles: ["src/test-setup.ts"],
    include: ["src/**/*.test.ts"],
  },
});
