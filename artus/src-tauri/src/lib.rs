mod apps;
mod audio;
mod browser;
mod dictation;
mod dl;
mod docs;
mod excel;
mod facts;
mod files;
mod hass;
mod inputctl;
mod job;
mod llm;
mod mail;
mod memory;
mod meta;
mod music;
mod notifs;
mod pc;
mod piper;
mod phone;
mod remote;
mod secrets;
mod silero;
mod skills;
mod stt;
mod streams;
mod tts;
mod util;
mod weather;
mod web;
mod whisper;
mod word;
mod yt;
use tauri::Manager;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        let key = shortcut.into_string();
                        if key == "ctrl+alt+m" || key == "ctrl+alt+shift+m" {
                            stt::toggle_muted(app);
                        } else if key == "ctrl+alt+d" {
                            dictation::hotkey_toggle(app);
                        } else if let Some(win) = app.get_webview_window("main") {
                            if win.is_visible().unwrap_or(false) {
                                let _ = win.hide();
                            } else {
                                let _ = win.show();
                                let _ = win.unminimize();
                                let _ = win.set_focus();
                            }
                        }
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            // ПК
            pc::open_app,
            pc::web_search,
            pc::volume,
            pc::media_key,
            pc::brightness,
            pc::screenshot,
            pc::list_processes,
            pc::kill_process,
            pc::power_action,
            pc::system_info,
            pc::sys_disk,
            pc::sys_temp,
            pc::ocr_screen,
            pc::ocr_screen_words,
            // Программы (индекс меню Пуск)
            apps::get_apps_permission,
            apps::set_apps_permission,
            apps::scan_apps,
            apps::search_apps,
            apps::list_apps,
            apps::apps_names,
            apps::open_app_smart,
            apps::launch_app,
            // Телефон
            phone::phone_status,
            phone::phone_call,
            phone::phone_sms,
            phone::phone_open_app,
            phone::phone_screenshot,
            phone::phone_mirror,
            phone::phone_screen,
            phone::phone_send_text,
            phone::phone_tap,
            phone::phone_list_packages,
            phone::phone_install,
            phone::phone_wifi_pair,
            phone::phone_wifi_connect,
            phone::phone_wifi_disconnect,
            phone::phone_wifi_devices,
            // Файлы
            files::find_files,
            files::open_path,
            files::create_dir,
            files::delete_path,
            files::list_dir,
            // Заметки, лог, буфер, уведомления
            meta::log_command,
            meta::get_log,
            meta::clear_log,
            meta::append_note,
            meta::read_notes,
            meta::notify,
            meta::clipboard_write,
            meta::clipboard_read,
            notifs::notifications_list,
            audio::play_wav_data,
            audio::stop_wav,
            music::music_scan,
            piper::piper_download_voice,
            phone::phone_find,
            hass::hass_states,
            hass::hass_call,
            meta::open_settings,
            meta::open_help,
            meta::close_help,
            // Нейроголос
            tts::tts_speak,
            silero::silero_speak,
            // Точная громкость
            pc::volume_get,
            pc::volume_set,
            pc::volume_delta,
            // Погода
            weather::get_weather,
            // «Включи музыку на ютубе/на твиче» — сразу играет первый результат
            yt::yt_play,
            yt::twitch_play,
            // Локальный голос Piper
            piper::piper_speak,
            piper::piper_available,
            piper::piper_voices,
            // Распознавание речи (whisper.cpp: push-to-talk + wake word)
            stt::stt_start,
            stt::stt_stop,
            stt::stt_set_paused,
            stt::stt_set_barge,
            stt::stt_status,
            stt::stt_devices,
            stt::stt_test,
            // Локальный голосовой ввод (push-to-talk без Whisper-API)
            stt::stt_press_start,
            stt::stt_press_stop,
            whisper::stt_models_status,
            whisper::stt_download_model,
            // Умный режим: встроенный llama.cpp / Ollama
            llm::llm_status,
            llm::llm_prepare,
            llm::llm_decide,
            llm::ollama_status,
            llm::llm_list_custom,
            llm::llm_open_dir,
            // Память выученных действий (лайки/дизлайки)
            memory::memory_append,
            memory::memory_read,
            memory::memory_clear,
            // Этап 5: постоянная память — факты
            facts::facts_append,
            facts::facts_search,
            facts::facts_list,
            facts::facts_delete,
            facts::facts_clear,
            facts::facts_count,
            // Этап 7: диктовка в активное окно
            dictation::dictation_start,
            dictation::dictation_stop,
            inputctl::type_text,
            // Этап 9: библиотека документов (локальный RAG)
            docs::docs_reindex,
            docs::docs_index_clear,
            docs::docs_status,
            docs::docs_search,
            docs::docs_open_dir,
            // Этап 10: пульт с телефона
            remote::remote_start,
            remote::remote_stop,
            remote::remote_status,
            remote::remote_qr,
            // Этап 11: пользовательские навыки TOML
            skills::skills_list,
            skills::skills_open_dir,
            skills::skills_create_sample,
            // Этап 12: окна и мышь
            inputctl::window_action,
            inputctl::focus_window,
            inputctl::video_click_focus,
            inputctl::mouse_click,
            inputctl::mouse_scroll,
            inputctl::read_selected,
            // Excel: формулы и значения через COM
            excel::excel_write,
            excel::excel_read,
            excel::excel_sheets,
            excel::excel_save,
            excel::excel_read_range,
            excel::excel_write_range,
            excel::excel_create,
            excel::excel_add_sheet,
            excel::excel_rename_sheet,
            excel::excel_append_row,
            excel::excel_export_csv,
            // Word: документы через COM
            word::word_write,
            word::word_read,
            word::word_create,
            word::word_save,
            word::word_save_as,
            word::word_stats,
            // Браузер: Firefox через WebDriver BiDi
            browser::browser_status,
            browser::browser_open,
            browser::browser_tabs,
            browser::browser_close_tab,
            browser::browser_switch_tab,
            browser::browser_read_page,
            browser::browser_type,
            browser::browser_press_key,
            browser::browser_video_control,
            browser::browser_seek,
            browser::browser_close_browser,
            // Ответы из интернета голосом (без открытия сайта)
            web::web_answer,
            web::geo_ip,
            web::exchange_rate,
            // Этап 23: почта (IMAP-чтение / SMTP-отправка, пароль — параметром)
            mail::mail_unread,
            mail::mail_send,
            // Этап 36: стримы — Twitch Helix (батч) + YouTube /live-трюк
            streams::twitch_streams,
            streams::youtube_live,
            // Секреты: ключи вне WebView, шифрование DPAPI
            secrets::secret_get_all,
            secrets::secret_set,
            secrets::secret_delete,
            secrets::secret_exists,
            secrets::secret_names,
            // Язык интерфейса для пользовательских строк Rust-команд
            util::set_ui_lang,
        ])
        .setup(|app| {
            // Закрыли главное окно (виджет) → закрываем ВСЁ приложение:
            // окна справки/настроек не должны переживать виджет и всплывать
            // при следующем запуске как «зомби»
            if let Some(main) = app.get_webview_window("main") {
                let handle = app.handle().clone();
                main.on_window_event(move |event| {
                    if matches!(event, tauri::WindowEvent::CloseRequested { .. }) {
                        handle.exit(0);
                    }
                });
            }
            // Job Object: при падении АРТУСА дети (llama-server, whisper-server,
            // демон Silero, piper) убьются ядром Windows автоматически
            job::init();
            // брошенный Firefox с отладочным портом прошлой сессии сбивает
            // BiDi и фокус окна — гасим до первого «разверни видео»
            browser::kill_stale_debug_firefox();
            // отладка: ARTUS_DEBUG_SETTINGS=1 — открыть окно настроек при старте
            if std::env::var("ARTUS_DEBUG_SETTINGS").as_deref() == Ok("1") {
                let _ = meta::open_settings(app.handle().clone());
            }
            app.global_shortcut().register("ctrl+alt+a")?;
            // Ctrl+Alt+M может быть занят другой программой — берём ближайший свободный
            let mut mute_registered = false;
            for combo in ["ctrl+alt+m", "ctrl+alt+shift+m"] {
                if app.global_shortcut().register(combo).is_ok() {
                    mute_registered = true;
                    break;
                }
            }
            if !mute_registered {
                eprintln!("не удалось зарегистрировать горячую клавишу мьюта");
            }
            // Ctrl+Alt+D — диктовка (если занят, голосовые команды остаются)
            if app.global_shortcut().register("ctrl+alt+d").is_err() {
                eprintln!("горячая клавиша диктовки Ctrl+Alt+D занята другой программой");
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("ошибка запуска приложения ARTUS")
        .run(|_app, event| {
            // При выходе гасим все дочерние процессы: llama-server,
            // whisper-server и python-демон Silero
            if matches!(
                event,
                tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. }
            ) {
                llm::shutdown();
                whisper::shutdown();
                silero::shutdown();
            }
        });
}
