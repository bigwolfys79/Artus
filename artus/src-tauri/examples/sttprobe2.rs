// Диагностика полной цепочки: микрофон → ресемплинг 16 кГц (как в АРТУС) → Vosk → текст.
// Запуск: cargo run --example sttprobe2 -- ["часть имени микрофона"] [секунды]
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::sync::mpsc;
use std::time::{Duration, Instant};

fn main() {
    let dev_name = std::env::args().nth(1);
    let secs: u64 = std::env::args().nth(2).and_then(|s| s.parse().ok()).unwrap_or(6);

    // ── Vosk ──
    let appdata = std::env::var("APPDATA").unwrap_or_default();
    let dll_path = format!("{appdata}\\com.bigwo.artus\\vosk\\libvosk.dll");
    let models_root = format!("{appdata}\\com.bigwo.artus\\models");
    // как в приложении: полная модель, если есть, иначе маленькая
    let model_path = if std::path::Path::new(&format!("{models_root}\\vosk-model-ru-0.42\\am"))
        .exists()
    {
        format!("{models_root}\\vosk-model-ru-0.42")
    } else {
        format!("{models_root}\\vosk-model-small-ru-0.22")
    };
    println!("модель: {model_path}");
    unsafe {
        let lib = Box::leak(Box::new(libloading::Library::new(&dll_path).expect("нет libvosk.dll")));
        let model_new: libloading::Symbol<unsafe extern "C" fn(*const c_char) -> *mut c_void> =
            lib.get(b"vosk_model_new\0").unwrap();
        let rec_new: libloading::Symbol<unsafe extern "C" fn(*mut c_void, f32) -> *mut c_void> =
            lib.get(b"vosk_recognizer_new\0").unwrap();
        let accept: libloading::Symbol<
            unsafe extern "C" fn(*mut c_void, *const c_char, c_int) -> c_int,
        > = lib.get(b"vosk_recognizer_accept_waveform\0").unwrap();
        let partial: libloading::Symbol<unsafe extern "C" fn(*mut c_void) -> *const c_char> =
            lib.get(b"vosk_recognizer_partial_result\0").unwrap();
        let final_res: libloading::Symbol<unsafe extern "C" fn(*mut c_void) -> *const c_char> =
            lib.get(b"vosk_recognizer_final_result\0").unwrap();
        let free_rec: libloading::Symbol<unsafe extern "C" fn(*mut c_void)> =
            lib.get(b"vosk_recognizer_free\0").unwrap();

        let cmodel = CString::new(model_path).unwrap();
        let model = model_new(cmodel.as_ptr());
        assert!(!model.is_null(), "модель не загрузилась");
        let rec = rec_new(model, 16000.0);
        assert!(!rec.is_null(), "распознаватель не создался");

        // ── Микрофон ──
        let host = cpal::default_host();
        let device = match dev_name.as_deref().filter(|s| !s.is_empty()) {
            Some(n) => host
                .input_devices()
                .expect("нет устройств")
                .find(|d| d.name().map(|dn| dn.contains(n)).unwrap_or(false))
                .expect("устройство не найдено"),
            None => host.default_input_device().expect("нет микрофона"),
        };
        println!("Устройство: {}", device.name().unwrap_or_default());
        let cfg = device.default_input_config().expect("конфиг");
        let native_rate = cfg.sample_rate().0 as f32;
        println!(
            "Формат: {:?} {} Гц, {} кан. — говорите {secs} сек!",
            cfg.sample_format(),
            cfg.sample_rate().0,
            cfg.channels()
        );

        let (tx, rx) = mpsc::channel::<Vec<i16>>();
        let stream = match cfg.sample_format() {
            cpal::SampleFormat::F32 => device
                .build_input_stream(
                    &cfg.clone().into(),
                    move |d: &[f32], _: &_| push(d, native_rate, &tx),
                    |e| eprintln!("поток: {e}"),
                    None,
                )
                .unwrap(),
            cpal::SampleFormat::I16 => device
                .build_input_stream(
                    &cfg.clone().into(),
                    move |d: &[i16], _: &_| {
                        let f: Vec<f32> = d.iter().map(|&s| s as f32 / 32768.0).collect();
                        push(&f, native_rate, &tx);
                    },
                    |e| eprintln!("поток: {e}"),
                    None,
                )
                .unwrap(),
            f => panic!("формат: {f:?}"),
        };
        stream.play().unwrap();

        let start = Instant::now();
        let mut chunks = 0usize;
        let mut samples = 0usize;
        let mut peak = 0.0f32;
        while start.elapsed() < Duration::from_secs(secs) {
            if let Ok(chunk) = rx.recv_timeout(Duration::from_millis(200)) {
                for &s in &chunk {
                    let v = (s as f32 / 32767.0).abs();
                    if v > peak {
                        peak = v;
                    }
                }
                samples += chunk.len();
                unsafe {
                    accept(rec, chunk.as_ptr() as *const c_char, chunk.len() as c_int);
                }
                chunks += 1;
            }
        }
        drop(stream);

        let last = CStr::from_ptr(partial(rec)).to_string_lossy().into_owned();
        let fin = CStr::from_ptr(final_res(rec)).to_string_lossy().into_owned();
        unsafe { free_rec(rec) };
        println!(
            "чанков: {chunks}, сэмплов: {samples} (~{} c @16кГц), пик: {:.1}%",
            samples as f32 / 16000.0,
            peak * 100.0
        );
        println!("partial: {last}");
        println!("final:   {fin}");
    }
}

// Копия push_resampled из stt.rs (без PAUSED и AGC-статик между потоками — упрощённо)
fn push(data: &[f32], native_rate: f32, tx: &mpsc::Sender<Vec<i16>>) {
    thread_local! {
        static FRAC: std::cell::Cell<f32> = const { std::cell::Cell::new(0.0) };
        static PREV: std::cell::Cell<f32> = const { std::cell::Cell::new(0.0) };
        static PEAK: std::cell::Cell<f32> = const { std::cell::Cell::new(0.0) };
        static GAIN: std::cell::Cell<f32> = const { std::cell::Cell::new(1.0) };
    }
    const TARGET: f32 = 16000.0;
    FRAC.with(|frac| {
        PREV.with(|prev| {
            PEAK.with(|peak_c| {
                GAIN.with(|gain_c| {
                    let step = native_rate / TARGET;
                    let mut pos = frac.get();
                    let mut last = prev.get();
                    let mut out: Vec<i16> = Vec::with_capacity(data.len() + 64);
                    for &s in data {
                        while pos < 1.0 {
                            let v = last + (s - last) * pos;
                            let peak = v.abs().max(peak_c.get() * 0.9999).max(1e-4);
                            peak_c.set(peak);
                            let want = (0.45 / peak).clamp(1.0, 12.0);
                            let g = gain_c.get() + (want - gain_c.get()) * 0.002;
                            gain_c.set(g);
                            out.push(((v * g).clamp(-1.0, 1.0) * 32767.0) as i16);
                            pos += step;
                        }
                        pos -= 1.0;
                        last = s;
                    }
                    frac.set(pos);
                    prev.set(last);
                    if !out.is_empty() {
                        let _ = tx.send(out);
                    }
                })
            })
        })
    });
}
