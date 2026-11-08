/**
 * Окно выбора с нумерованным списком (тема АРТУСА): «открой канал на твиче
 * самойлов» → список кандидатов. Выбор — клик по пункту или отмена (Esc /
 * «Отмена»). Выбор уходит главному окну событием picker-choice { index } —
 * там он исполняется как обычное намерение. Данные приходят через
 * localStorage (общий для всех окон приложения): artus.picker.title/items.
 * Голосовой выбор («1», «первый») обслуживает главное окно — оно само
 * закроет это окно командой picker_close.
 */
import { emit } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

const title = document.getElementById("pickerTitle") as HTMLElement;
const list = document.getElementById("pickerList") as HTMLElement;

title.textContent = localStorage.getItem("artus.picker.title") ?? "Выберите вариант";

let items: string[] = [];
try {
  items = JSON.parse(localStorage.getItem("artus.picker.items") ?? "[]") as string[];
} catch {
  items = [];
}

function choose(index: number): void {
  // событие должно уйти ДО закрытия окна — закрываем после отправки
  void emit("picker-choice", { index }).finally(() => {
    void getCurrentWindow().close();
  });
}

items.forEach((label, i) => {
  const b = document.createElement("button");
  b.className = "picker-item";
  const num = document.createElement("span");
  num.className = "picker-num";
  num.textContent = `${i + 1}`;
  // текст пункта — textContent: имена каналов приходят из внешнего API
  b.appendChild(num);
  b.appendChild(document.createTextNode(label));
  b.addEventListener("click", () => choose(i));
  list.appendChild(b);
});

document.getElementById("pickerCancel")?.addEventListener("click", () => {
  void getCurrentWindow().close();
});
window.addEventListener("keydown", (e) => {
  // Esc — отмена; цифры и порядковые слова — выбор прямо из окна
  if (e.key === "Escape") {
    void getCurrentWindow().close();
    return;
  }
  const num = e.key.match(/^[1-9]$/);
  if (num) {
    const idx = Number(num[1]) - 1;
    if (idx >= 0 && idx < items.length) choose(idx);
  }
});
