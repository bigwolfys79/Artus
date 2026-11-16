/**
 * Сборка всех модулей АРТУСА: импорт регистрирует каждый в реестре.
 * Порядок импортов = приоритет матчеров (кто первый распознал — тот и прав).
 */

import "./userCommands"; // 8: свои команды — первыми, их триггеры главнее
import "./dictation"; // 7: диктовка («диктуй» не должен уйти в «открой программу»)
import "./winmouse"; // 12: окна и мышь
import "./remotemic"; // 10: пульт с телефона
import "./alarms"; // 13: будильники и рутины
import "./facts"; // 5: постоянная память
import "./briefing"; // 14: проактивная сводка («что на сегодня», «сводка»)
import "./voicepolite"; // 18: вежливый голос — шёпот, «говори тише/громче»
import "./multilang"; // 32: язык ответов — «говори по-английски»
import "./maint"; // 39: обслуживание — диск на ошибки, sfc/dism, очистка, удаление программ (ДО sysmon: «проверь диск на ошибки» не должно уйти в «место на диске»; само голое «проверь диск» остаётся sysmon'у)
import "./sysmon"; // 22: контроль системы — диск, температура, выключение через N
import "./screen"; // 15: контекст экрана — OCR, «прочитай/переведи выделенное», буфер (25)
import "./computeruse"; // 27: клик по надписи — OCR-координаты + подтверждение
import "./companion"; // 28: «найди телефон» по USB
import "./translator"; // 24: переводчик с явным текстом (после screen — «выделенное» не перехватываем)
import "./notifs"; // 16: уведомления Windows — чтение, озвучка новых, «не беспокоить»
import "./hass"; // 20: умный дом Home Assistant — свет, сцены, климат, сенсоры
import "./docs"; // 9: библиотека документов
import "./radio"; // 40: интернет-радио radiopotok — ПЕРЕД musiclib («включи радио …» играем из каталога, закладки — фолбэком)
import "./musiclib"; // 21: локальная музыка и радио — ПЕРЕД ytplay («следующий трек»)
import "./ytplay"; // YouTube: «включи музыку на ютубе» — играет ролик
import "./word"; // Word: создать/записать/прочитать/сохранить документ через COM
import "./excel"; // Excel: формулы и значения через COM + диапазоны/книги/листы/CSV
import "./browser"; // Firefox: вкладки, чтение страницы, ввод текста (WebDriver BiDi)
import "./webanswer"; // ответы из интернета голосом: счёт матчей, факты — без браузера
import "./mail"; // 23: почта — «прочитай почту», отправка с подтверждением
import "./streams"; // 36: «кто стримит» — Twitch/YouTube по списку каналов из ⚙
import "./chains"; // 6: исполнитель цепочек (без матчеров, только exec)

export { isSkillOn, setSkillOn, allSkills, skillMatch, skillTools, skillExecutor, skillActions, skillPromptBlocks } from "./registry";
export { reloadTomlSkills, listTomlSkills } from "./tomlSkills";
export { runStartupCommands, allCommands, setStartup, deleteCommand } from "./userCommands";
export type { SkillContext } from "./types";
