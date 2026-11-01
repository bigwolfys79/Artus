// Тест захвата микрофона тем же движком (cpal/WASAPI), что и в АРТУС.
// Пишет пик/RMS за N секунд с устройства по умолчанию или по имени (аргумент).
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::sync::mpsc;
use std::time::{Duration, Instant};

fn main() {
    let dev_name = std::env::args().nth(1);
    let host = cpal::default_host();
    let device = match dev_name.as_deref().filter(|s| !s.is_empty()) {
        Some(n) => host
            .input_devices()
            .expect("нет устройств ввода")
            .find(|d| d.name().map(|dn| dn.contains(n)).unwrap_or(false))
            .expect("устройство не найдено"),
        None => host.default_input_device().expect("микрофон не найден"),
    };
    println!("Устройство: {}", device.name().unwrap_or_default());
    let cfg = device.default_input_config().expect("конфиг");
    println!("Формат: {:?} {} Гц, {} кан.", cfg.sample_format(), cfg.sample_rate().0, cfg.channels());

    let (tx, rx) = mpsc::channel::<f32>();
    let err = |e| eprintln!("ошибка потока: {e}");
    let stream = match cfg.sample_format() {
        cpal::SampleFormat::F32 => device
            .build_input_stream(&cfg.into(), move |d: &[f32], _| { for &s in d { let _ = tx.send(s); } }, err, None)
            .unwrap(),
        cpal::SampleFormat::I16 => device
            .build_input_stream(&cfg.into(), move |d: &[i16], _| { for &s in d { let _ = tx.send(s as f32 / 32768.0); } }, err, None)
            .unwrap(),
        f => panic!("формат не поддерживается: {f:?}"),
    };
    stream.play().expect("не удалось запустить поток");

    let start = Instant::now();
    let mut peak = 0.0f32;
    let mut sum = 0.0f64;
    let mut n = 0u64;
    while start.elapsed() < Duration::from_secs(6) {
        match rx.recv_timeout(Duration::from_millis(200)) {
            Ok(s) => {
                peak = peak.max(s.abs());
                sum += (s as f64) * (s as f64);
                n += 1;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => println!("… нет данных ({:.1}s)", start.elapsed().as_secs_f32()),
            Err(_) => break,
        }
    }
    drop(stream);
    println!("ПИК: {:.1}%  RMS: {:.2}%  сэмплов: {}", peak * 100.0, (sum / n as f64).sqrt() * 100.0, n);
}
