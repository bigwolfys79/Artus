// Диагностика: пик каждого канала микрофона отдельно за 5 секунд.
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
    let device = device;
    println!("Устройство: {}", device.name().unwrap_or_default());
    let cfg = device.default_input_config().expect("конфиг");
    println!(
        "Формат: {:?} {} Гц, {} кан.",
        cfg.sample_format(),
        cfg.sample_rate().0,
        cfg.channels()
    );

    let ch = cfg.channels() as usize;
    let (tx, rx) = mpsc::channel::<Vec<f32>>();
    let stream = device
        .build_input_stream(
            &cfg.clone().into(),
            move |d: &[f32], _: &_| {
                let _ = tx.send(d.to_vec());
            },
            |e| eprintln!("ошибка: {e}"),
            None,
        )
        .expect("поток");
    stream.play().expect("play");

    let mut peak = vec![0.0f32; ch];
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(5) {
        if let Ok(d) = rx.recv_timeout(Duration::from_millis(200)) {
            for (i, &s) in d.iter().enumerate() {
                peak[i % ch] = peak[i % ch].max(s.abs());
            }
        }
    }
    for (i, p) in peak.iter().enumerate() {
        println!("канал {}: пик {:.2}%", i, p * 100.0);
    }
}
