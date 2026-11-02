//! Нейроголос в духе Джарвиса: синтез через бесплатный сервис Microsoft Edge TTS.
//! Голоса: en-GB-RyanNeural (британский мужской), ru-RU-DmitryNeural (русский мужской).
//! DRM-токен Sec-MS-GEC v2 портирован из эталонной реализации edge-tts (Python, MIT).
//! WebSocket-клиент написан вручную (с permessage-deflate — сервис его требует).

use base64::Engine as _;
use rand::random;

use crate::{tr, trf};
use std::io::{Read, Write};

const TRUSTED_TOKEN: &str = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const WSS_HOST: &str = "speech.platform.bing.com";
const WSS_PATH: &str = "/consumer/speech/synthesize/readaloud/edge/v1";
const GEC_VERSION: &str = "2-143.0.3650.75";
const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0";

const VOICE_EN: &str = "Microsoft Server Speech Text to Speech Voice (en-GB, RyanNeural)";
const VOICE_RU: &str = "Microsoft Server Speech Text to Speech Voice (ru-RU, DmitryNeural)";

fn random_hex(bytes: usize) -> String {
    (0..bytes).map(|_| format!("{:02x}", random::<u8>())).collect()
}

// ── DRM v2: Sec-MS-GEC ────────────────────────────────────────────
const WIN_EPOCH: u64 = 11_644_473_600;
const S_TO_100NS: u64 = 10_000_000;

const K: [u32; 64] = [
    0x428A2F98, 0x71374491, 0xB5C0FBCF, 0xE9B5DBA5, 0x3956C25B, 0x59F111F1, 0x923F82A4, 0xAB1C5ED5,
    0xD807AA98, 0x12835B01, 0x243185BE, 0x550C7DC3, 0x72BE5D74, 0x80DEB1FE, 0x9BDC06A7, 0xC19BF174,
    0xE49B69C1, 0xEFBE4786, 0x0FC19DC6, 0x240CA1CC, 0x2DE92C6F, 0x4A7484AA, 0x5CB0A9DC, 0x76F988DA,
    0x983E5152, 0xA831C66D, 0xB00327C8, 0xBF597FC7, 0xC6E00BF3, 0xD5A79147, 0x06CA6351, 0x14292967,
    0x27B70A85, 0x2E1B2138, 0x4D2C6DFC, 0x53380D13, 0x650A7354, 0x766A0ABB, 0x81C2C92E, 0x92722C85,
    0xA2BFE8A1, 0xA81A664B, 0xC24B8B70, 0xC76C51A3, 0xD192E819, 0xD6990624, 0xF40E3585, 0x106AA070,
    0x19A4C116, 0x1E376C08, 0x2748774C, 0x34B0BCB5, 0x391C0CB3, 0x4ED8AA4A, 0x5B9CCA4F, 0x682E6FF3,
    0x748F82EE, 0x78A5636F, 0x84C87814, 0x8CC70208, 0x90BEFFFA, 0xA4506CEB, 0xBEF9A3F7, 0xC67178F2,
];
const SHA256_ADJUSTMENT: u32 = 0xC9DC06A7;
const SIGMA0_ADJ: u32 = 0x059C0B80;
const SIGMA1_ADJ: u32 = 0x000B92C0;

const SHA256_INITIAL: [u32; 8] = [
    0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A, 0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19,
];
const SHA256_STATE: [u32; 8] = [
    0xFD9FBEA2, 0x91243CE7, 0xBE499094, 0xCD2E1E0A, 0x6C006F49, 0x04BD35AB, 0xFEB0A7E4, 0x03EFFBD2,
];
const SHA256_SCHEDULE: [u32; 14] = [
    0xEB24BF9E, 0x1558691F, 0xA0C09EE2, 0x0CFA32BA, 0xA622EE8C, 0xD1DD9491, 0xC0DD25A0,
    0xF9E70AB6, 0xF0C31573, 0x7058CE4E, 0x7188E606, 0x00E5AB33, 0xD258B060, 0x72766564,
];

const CS64_COEFFICIENTS: [(u32, u32); 14] = [
    (0xE82E91B1, 0xB32700D0), (0x44DE24C6, 0x88DFF51D), (0x3BEB65BC, 0x29514038),
    (0xC89C5933, 0xB328CBDF), (0x8D1EC211, 0xD405B4D5), (0x314EF5D5, 0x26E55F3C),
    (0xE92491B1, 0x607801C6), (0xF0A5B9D5, 0x82B2C1FB), (0x06064CF3, 0xFA51A3DA),
    (0xDA79FA60, 0x207CC464), (0xBED20560, 0x3C3C74F3), (0x89F9C9F8, 0xD2D14B61),
    (0x35FA38C6, 0xBB04A2C1), (0xCB49E3C6, 0xC5626167),
];
const CS64_FACTOR: u32 = 0x82893933;
const CS64_ADJ0: u32 = 0xF2F90B1A;
const CS64_ADJ1: u32 = 0x0B1A0000;

#[inline]
fn rol16(v: u32) -> u32 {
    v.rotate_left(16)
}

#[inline]
fn sig0(v: u32) -> u32 {
    (v >> 7) ^ (v << 25) ^ (v >> 18) ^ (v << 14) ^ (v >> 3)
}

#[inline]
fn sig1(v: u32) -> u32 {
    (v >> 17) ^ (v << 15) ^ (v >> 19) ^ (v << 13) ^ (v >> 10)
}

fn expand_schedule(words: &mut [u32; 64], first_word: usize) {
    for i in first_word..64 {
        let x = words[i - 2];
        let y = words[i - 15];
        let s1 = (x >> 17) ^ (x << 15) ^ (x >> 19) ^ (x << 13) ^ (x >> 10);
        let s0 = (y >> 7) ^ (y << 25) ^ (y >> 18) ^ (y << 14) ^ (y >> 3);
        words[i] = s1
            .wrapping_add(words[i - 7])
            .wrapping_add(s0)
            .wrapping_add(words[i - 16]);
    }
}

fn rounds(state: [u32; 8], words: &[u32; 64], first_round: usize) -> [u32; 8] {
    let (mut a, mut b, mut c, mut d) = (state[0], state[1], state[2], state[3]);
    let (mut e, mut f, mut g, mut h) = (state[4], state[5], state[6], state[7]);
    let use_block_k = first_round == 14;
    let kk = |i: usize| if use_block_k && i == 14 { SHA256_ADJUSTMENT } else { K[i] };
    let aligned = std::cmp::min(64, ((first_round + 7) / 8) * 8);

    let mut i = first_round;
    while i < aligned {
        let rot_e = e as u64 * 0x1_0000_0001;
        let rot_a = a as u64 * 0x1_0000_0001;
        let t1 = h as u64
            + ((rot_e >> 6) ^ (rot_e >> 11) ^ (rot_e >> 25)) as u32 as u64
            + (g ^ (e & (f ^ g))) as u64
            + kk(i) as u64
            + words[i] as u64;
        let t2 = ((rot_a >> 2) ^ (rot_a >> 13) ^ (rot_a >> 22)) as u32 as u64
            + ((a & b) | (c & (a | b))) as u64;
        let new_a = ((t1 + t2) & 0xFFFF_FFFF) as u32;
        let new_e = (d as u64 + t1 & 0xFFFF_FFFF) as u32;
        h = g; g = f; f = e; e = new_e;
        d = c; c = b; b = a; a = new_a;
        i += 1;
    }

    let mut i = aligned;
    while i < 64 {
        let rot_e = e as u64 * 0x1_0000_0001;
        let rot_a = a as u64 * 0x1_0000_0001;
        let t1 = h as u64
            + ((rot_e >> 6) ^ (rot_e >> 11) ^ (rot_e >> 25)) as u32 as u64
            + (g ^ (e & (f ^ g))) as u64
            + kk(i) as u64
            + words[i] as u64;
        d = d.wrapping_add(t1 as u32);
        h = (t1 as u32)
            .wrapping_add(((rot_a >> 2) ^ (rot_a >> 13) ^ (rot_a >> 22)) as u32)
            .wrapping_add((a & b) | (c & (a | b)));

        let rot_e = d as u64 * 0x1_0000_0001;
        let rot_a = h as u64 * 0x1_0000_0001;
        let t1 = g as u64
            + ((rot_e >> 6) ^ (rot_e >> 11) ^ (rot_e >> 25)) as u32 as u64
            + (f ^ (d & (e ^ f))) as u64
            + kk(i + 1) as u64
            + words[i + 1] as u64;
        c = c.wrapping_add(t1 as u32);
        g = (t1 as u32)
            .wrapping_add(((rot_a >> 2) ^ (rot_a >> 13) ^ (rot_a >> 22)) as u32)
            .wrapping_add((h & a) | (b & (h | a)));

        let rot_e = c as u64 * 0x1_0000_0001;
        let rot_a = g as u64 * 0x1_0000_0001;
        let t1 = f as u64
            + ((rot_e >> 6) ^ (rot_e >> 11) ^ (rot_e >> 25)) as u32 as u64
            + (e ^ (c & (d ^ e))) as u64
            + kk(i + 2) as u64
            + words[i + 2] as u64;
        b = b.wrapping_add(t1 as u32);
        f = (t1 as u32)
            .wrapping_add(((rot_a >> 2) ^ (rot_a >> 13) ^ (rot_a >> 22)) as u32)
            .wrapping_add((g & h) | (a & (g | h)));

        let rot_e = b as u64 * 0x1_0000_0001;
        let rot_a = f as u64 * 0x1_0000_0001;
        let t1 = e as u64
            + ((rot_e >> 6) ^ (rot_e >> 11) ^ (rot_e >> 25)) as u32 as u64
            + (d ^ (b & (c ^ d))) as u64
            + kk(i + 3) as u64
            + words[i + 3] as u64;
        a = a.wrapping_add(t1 as u32);
        e = (t1 as u32)
            .wrapping_add(((rot_a >> 2) ^ (rot_a >> 13) ^ (rot_a >> 22)) as u32)
            .wrapping_add((f & g) | (h & (f | g)));

        let rot_e = a as u64 * 0x1_0000_0001;
        let rot_a = e as u64 * 0x1_0000_0001;
        let t1 = d as u64
            + ((rot_e >> 6) ^ (rot_e >> 11) ^ (rot_e >> 25)) as u32 as u64
            + (c ^ (a & (b ^ c))) as u64
            + kk(i + 4) as u64
            + words[i + 4] as u64;
        h = h.wrapping_add(t1 as u32);
        d = (t1 as u32)
            .wrapping_add(((rot_a >> 2) ^ (rot_a >> 13) ^ (rot_a >> 22)) as u32)
            .wrapping_add((e & f) | (g & (e | f)));

        let rot_e = h as u64 * 0x1_0000_0001;
        let rot_a = d as u64 * 0x1_0000_0001;
        let t1 = c as u64
            + ((rot_e >> 6) ^ (rot_e >> 11) ^ (rot_e >> 25)) as u32 as u64
            + (b ^ (h & (a ^ b))) as u64
            + kk(i + 5) as u64
            + words[i + 5] as u64;
        g = g.wrapping_add(t1 as u32);
        c = (t1 as u32)
            .wrapping_add(((rot_a >> 2) ^ (rot_a >> 13) ^ (rot_a >> 22)) as u32)
            .wrapping_add((d & e) | (f & (d | e)));

        let rot_e = g as u64 * 0x1_0000_0001;
        let rot_a = c as u64 * 0x1_0000_0001;
        let t1 = b as u64
            + ((rot_e >> 6) ^ (rot_e >> 11) ^ (rot_e >> 25)) as u32 as u64
            + (a ^ (g & (h ^ a))) as u64
            + kk(i + 6) as u64
            + words[i + 6] as u64;
        f = f.wrapping_add(t1 as u32);
        b = (t1 as u32)
            .wrapping_add(((rot_a >> 2) ^ (rot_a >> 13) ^ (rot_a >> 22)) as u32)
            .wrapping_add((c & d) | (e & (c | d)));

        let rot_e = f as u64 * 0x1_0000_0001;
        let rot_a = b as u64 * 0x1_0000_0001;
        let t1 = a as u64
            + ((rot_e >> 6) ^ (rot_e >> 11) ^ (rot_e >> 25)) as u32 as u64
            + (h ^ (f & (g ^ h))) as u64
            + kk(i + 7) as u64
            + words[i + 7] as u64;
        e = e.wrapping_add(t1 as u32);
        a = (t1 as u32)
            .wrapping_add(((rot_a >> 2) ^ (rot_a >> 13) ^ (rot_a >> 22)) as u32)
            .wrapping_add((b & c) | (d & (b | c)));
        i += 8;
    }
    [a, b, c, d, e, f, g, h]
}

fn sha256_init(data7: &[u8; 7]) -> [u32; 8] {
    let mut words = [0u32; 64];
    words[14] = ((data7[0] as u32) << 16) | ((data7[1] as u32) << 8) | data7[2] as u32;
    words[15] = u32::from_be_bytes([data7[3], data7[4], data7[5], data7[6]]);
    for index in 16..30 {
        let mut value = SHA256_SCHEDULE[index - 16];
        // index - 2 >= 14 всегда верно (index >= 16)
        let s1 = sig1(words[index - 2]);
        value = value.wrapping_add(if index == 16 { s1 ^ SIGMA1_ADJ } else { s1 });
        if index >= 21 {
            value = value.wrapping_add(words[index - 7]);
        }
        if index >= 29 {
            let s0 = sig0(words[index - 15]);
            value = value.wrapping_add(if index == 29 { s0 ^ SIGMA0_ADJ } else { s0 });
        }
        words[index] = value;
    }
    words[30] = sig1(words[28])
        .wrapping_add(words[23])
        .wrapping_add(sig0(words[15]))
        .wrapping_add(words[14])
        .wrapping_add(SHA256_ADJUSTMENT)
        .wrapping_sub(K[14]);
    expand_schedule(&mut words, 31);
    let working = rounds(SHA256_STATE, &words, 14);
    let mut out = [0u32; 8];
    for i in 0..8 {
        out[i] = SHA256_INITIAL[i].wrapping_add(working[i]);
    }
    out
}

fn sha256_digest(data: &[u8]) -> [u8; 32] {
    let length = 57 + data.len();
    let mut padded: Vec<u8> = data[7..].to_vec();
    padded.push(0x80);
    let pad = ((55i64 - length as i64).rem_euclid(64)) as usize;
    padded.extend(std::iter::repeat_n(0u8, pad));
    padded.extend_from_slice(&((length as u64) * 8).to_be_bytes());

    let mut state = sha256_init(&[data[0], data[1], data[2], data[3], data[4], data[5], data[6]]);
    for block in padded.chunks(64) {
        let mut words = [0u32; 64];
        for i in 0..16 {
            words[i] = u32::from_be_bytes([block[i * 4], block[i * 4 + 1], block[i * 4 + 2], block[i * 4 + 3]]);
        }
        expand_schedule(&mut words, 16);
        let working = rounds(state, &words, 0);
        for i in 0..8 {
            state[i] = state[i].wrapping_add(working[i]);
        }
    }
    let mut out = [0u8; 32];
    for i in 0..8 {
        out[i * 4..i * 4 + 4].copy_from_slice(&state[i].to_be_bytes());
    }
    out
}

fn cs64_digest(data: &[u8], digest: &[u8; 32]) -> (u32, u32) {
    let key_a = u32::from_le_bytes([digest[0], digest[1], digest[2], digest[3]]) | 1;
    let key_b = u32::from_le_bytes([digest[4], digest[5], digest[6], digest[7]]) | 1;
    let factors = [key_a.wrapping_mul(CS64_FACTOR), key_b.wrapping_mul(CS64_FACTOR)];

    let mut terms: Vec<u32> = CS64_COEFFICIENTS
        .iter()
        .enumerate()
        .map(|(i, &(lo, _))| lo.wrapping_mul(factors[i % 2]))
        .collect();
    let mut offsets: Vec<u32> = CS64_COEFFICIENTS.iter().map(|&(_, hi)| hi).collect();

    let mut input = Vec::with_capacity(data.len() + 5);
    input.push(0u8);
    input.extend_from_slice(data);
    while input.len() % 4 != 0 {
        input.push(0);
    }
    let mut words: Vec<u32> = input
        .chunks(4)
        .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect();
    if words.len() % 2 == 1 {
        words.push(0);
    }
    for (index, &word) in words.iter().enumerate() {
        let even = index % 2 == 0;
        let mut term = word.wrapping_mul(if even { key_a } else { key_b });
        let mut offset = rol16(word).wrapping_mul(if even { 0xEF0569FB } else { 0xC31713DB });
        if index == 0 {
            term = term.wrapping_add(CS64_ADJ0.wrapping_mul(factors[0]));
            offset = offset.wrapping_add(CS64_ADJ1);
        }
        terms.push(term);
        offsets.push(offset);
    }

    let (mut swap_acc, mut swap_last, mut state, mut acc) = (0u32, 0u32, 0u32, 0u32);
    let mut i = 0;
    while i < terms.len() {
        let (x, y) = (terms[i], terms[i + 1]);
        let t = rol16(offsets[i].wrapping_add(x));
        let q = t.wrapping_mul(0x76F50F34);
        swap_acc = swap_acc.wrapping_add(rol16(q).wrapping_mul(0xC3EFEA97).wrapping_add(q));
        let t2 = rol16(offsets[i + 1].wrapping_add(y));
        let q2 = t2.wrapping_mul(0x1881CE3C);
        swap_last = rol16(q2).wrapping_mul(0x35BD1EC9).wrapping_add(q2);
        swap_acc = swap_acc.wrapping_add(swap_last);

        state = state.wrapping_mul(key_a).wrapping_add(x);
        state = rol16(state).wrapping_mul(0xCF98B111);
        state = rol16(state).wrapping_mul(0x87085B9F);
        state = rol16(state).wrapping_mul(0x12CEB96D);
        state = rol16(state).wrapping_mul(0x257E1D83);
        acc = acc.wrapping_add(state);

        let mut t3 = state.wrapping_mul(key_b).wrapping_add(y);
        t3 = rol16(t3).wrapping_mul(0xA27416F5);
        t3 = rol16(t3).wrapping_mul(0xD38396FF);
        state = rol16(rol16(t3).wrapping_mul(0x7C932B89)).wrapping_mul(0xBFA49F69);
        acc = acc.wrapping_add(state);
        i += 2;
    }
    (swap_last ^ state, swap_acc ^ acc)
}

fn generate_sec_ms_gec() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let ticks = ((secs + WIN_EPOCH) / 300) * 300 * S_TO_100NS;
    let data = format!("{ticks}{TRUSTED_TOKEN}").into_bytes();
    let digest = sha256_digest(&data);
    let (w0, w1) = cs64_digest(&data, &digest);
    let cs64 = format!("{:08X}{:08X}", w0.swap_bytes(), w1.swap_bytes());
    let sha_hex: String = digest.iter().map(|b| format!("{b:02X}")).collect();
    format!("{cs64}-{sha_hex}")
}

// ── Синтез речи ───────────────────────────────────────────────────
fn weekday_name(days: u64) -> &'static str {
    ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"][(days % 7) as usize]
}

fn http_timestamp() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = secs / 86400;
    let rem = secs % 86400;
    let (h, m, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let (y, mo, d) = crate::meta::civil_from_days(days as i64);
    let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    format!(
        "{} {} {:02} {} {:02}:{:02}:{:02} GMT+0000 (Coordinated Universal Time)",
        weekday_name(days),
        months[(mo - 1) as usize],
        d,
        y,
        h,
        m,
        s
    )
}

fn escape_xml(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

// ── Минимальный WebSocket-клиент с permessage-deflate ────────────
trait Stream: Read + Write {}
impl<T: Read + Write> Stream for T {}

struct WsClient {
    stream: Box<dyn Stream + Send>,
    inflater: flate2::Decompress,
}

enum WsMessage {
    Text(String),
    Binary(Vec<u8>),
}

impl WsClient {
    /// TLS + HTTP Upgrade рукопожатие с предложением permessage-deflate.
    fn connect(host: &str, path_and_query: &str, extra_headers: &[(String, String)]) -> Result<Self, String> {
        let connector = native_tls::TlsConnector::new().map_err(|e| e.to_string())?;
        let tcp = std::net::TcpStream::connect((host, 443)).map_err(|e| format!("tcp: {e}"))?;
        tcp.set_nodelay(true).ok();
        // Не зависаем навсегда, если сервис молчит.
        tcp.set_read_timeout(Some(std::time::Duration::from_secs(20))).ok();
        tcp.set_write_timeout(Some(std::time::Duration::from_secs(20))).ok();
        let mut tls = connector
            .connect(host, tcp)
            .map_err(|e| format!("tls: {e}"))?;

        let key = base64::engine::general_purpose::STANDARD.encode(random::<[u8; 16]>());
        let mut req = format!(
            "GET {path_and_query} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\
             Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\
             Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits\r\n"
        );
        for (k, v) in extra_headers {
            req.push_str(&format!("{k}: {v}\r\n"));
        }
        req.push_str("\r\n");
        tls.write_all(req.as_bytes()).map_err(|e| format!("write: {e}"))?;

        // Читаем ответ до конца заголовков
        let mut buf = Vec::with_capacity(2048);
        let mut byte = [0u8; 1];
        loop {
            let n = tls.read(&mut byte).map_err(|e| format!("read: {e}"))?;
            if n == 0 {
                return Err(tr!("соединение закрыто при рукопожатии", "connection closed during the handshake").into());
            }
            buf.push(byte[0]);
            if buf.ends_with(b"\r\n\r\n") {
                break;
            }
        }
        let head = String::from_utf8_lossy(&buf);
        if !head.starts_with("HTTP/1.1 101") {
            let status = head.lines().next().unwrap_or("");
            return Err(trf!("рукопожатие отклонено: {status}", "handshake rejected: {status}"));
        }
        Ok(Self {
            stream: Box::new(tls),
            inflater: flate2::Decompress::new(false),
        })
    }

    /// Отправить текстовый кадр (без сжатия — RFC 7692 это разрешает).
    fn send_text(&mut self, text: &str) -> Result<(), String> {
        let payload = text.as_bytes();
        let mask: [u8; 4] = random();
        let mut frame = Vec::with_capacity(payload.len() + 14);
        frame.push(0x81); // FIN + text
        let len = payload.len();
        if len < 126 {
            frame.push(0x80 | len as u8);
        } else if len <= 0xFFFF {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(len as u16).to_be_bytes());
        } else {
            frame.push(0x80 | 127);
            frame.extend_from_slice(&(len as u64).to_be_bytes());
        }
        frame.extend_from_slice(&mask);
        for (i, b) in payload.iter().enumerate() {
            frame.push(b ^ mask[i % 4]);
        }
        self.stream.write_all(&frame).map_err(|e| format!("write: {e}"))
    }

    fn read_exact(&mut self, n: usize) -> Result<Vec<u8>, String> {
        let mut buf = vec![0u8; n];
        std::io::Read::read_exact(&mut self.stream, &mut buf).map_err(|e| format!("read: {e}"))?;
        Ok(buf)
    }

    /// Прочитать одно сообщение (сборка фрагментов, распаковка deflate).
    fn read_message(&mut self) -> Result<WsMessage, String> {
        let mut acc: Vec<u8> = Vec::new();
        let mut compressed = false;
        let mut first = true;
        loop {
            let hdr = self.read_exact(2)?;
            let fin = hdr[0] & 0x80 != 0;
            let rsv1 = hdr[0] & 0x40 != 0;
            let opcode = hdr[0] & 0x0F;
            let masked = hdr[1] & 0x80 != 0;
            let mut len = (hdr[1] & 0x7F) as usize;
            if len == 126 {
                let ext = self.read_exact(2)?;
                len = u16::from_be_bytes([ext[0], ext[1]]) as usize;
            } else if len == 127 {
                let ext = self.read_exact(8)?;
                len = u64::from_be_bytes([ext[0], ext[1], ext[2], ext[3], ext[4], ext[5], ext[6], ext[7]]) as usize;
            }
            let mask = if masked { self.read_exact(4)? } else { Vec::new() };
            let mut payload = self.read_exact(len)?;
            if masked {
                for (i, b) in payload.iter_mut().enumerate() {
                    *b ^= mask[i % 4];
                }
            }

            match opcode {
                0x8 => return Err(tr!("соединение закрыто сервером", "connection closed by the server").into()),
                0x9 => {
                    // ping → pong
                    let mask: [u8; 4] = random();
                    let mut frame = vec![0x8A, 0x80 | payload.len() as u8];
                    frame.extend_from_slice(&mask);
                    for (i, b) in payload.iter().enumerate() {
                        frame.push(b ^ mask[i % 4]);
                    }
                    self.stream.write_all(&frame).map_err(|e| e.to_string())?;
                    continue;
                }
                0x1 | 0x2 | 0x0 => {
                    if first {
                        compressed = rsv1;
                        first = false;
                    }
                    acc.extend_from_slice(&payload);
                    if fin {
                        break;
                    }
                }
                _ => continue,
            }
        }
        if compressed {
            let inflated = inflate_message(&mut self.inflater, &acc)?;
            Ok(match String::from_utf8(inflated) {
                Ok(s) => WsMessage::Text(s),
                Err(e) => WsMessage::Binary(e.into_bytes()),
            })
        } else {
            Ok(match String::from_utf8(acc) {
                Ok(s) => WsMessage::Text(s),
                Err(e) => WsMessage::Binary(e.into_bytes()),
            })
        }
    }
}

/// Распаковка одного сжатого сообщения: payload + tail 00 00 FF FF, персистентный контекст.
fn inflate_message(dec: &mut flate2::Decompress, input: &[u8]) -> Result<Vec<u8>, String> {
    let mut input_owned = input.to_vec();
    input_owned.extend_from_slice(&[0, 0, 0xFF, 0xFF]);
    let mut out = Vec::with_capacity(input.len() * 4 + 1024);
    let mut pos = 0usize;
    loop {
        let before_in = dec.total_in() as usize;
        let status = dec
            .decompress_vec(&input_owned[pos..], &mut out, flate2::FlushDecompress::Sync)
            .map_err(|e| format!("deflate: {e}"))?;
        pos += dec.total_in() as usize - before_in;
        let consumed_all = pos >= input_owned.len();
        if consumed_all && status != flate2::Status::Ok {
            break;
        }
        if consumed_all && out.len() < out.capacity() {
            break;
        }
        if out.len() == out.capacity() {
            out.reserve(4096);
        }
        if consumed_all {
            break;
        }
    }
    Ok(out)
}

// ── Синтез речи ───────────────────────────────────────────────────
/// Кэш фраз: повторяющиеся ответы («Громче», «Готов»…) не ходят в сеть.
fn tts_cache() -> &'static std::sync::Mutex<std::collections::HashMap<String, Vec<u8>>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, Vec<u8>>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// Синтез речи → mp3 (байты). Блокирующий сетевой код — вызывать через spawn_blocking.
pub fn synthesize_blocking(text: &str, rate: f64) -> Result<Vec<u8>, String> {
    let has_cyrillic = text.chars().any(|c| ('\u{0400}'..='\u{04FF}').contains(&c));
    let voice = if has_cyrillic { VOICE_RU } else { VOICE_EN };
    let rate_pct = ((rate.clamp(0.5, 3.0) - 1.0) * 100.0).round();
    let rate_str = if rate_pct >= 0.0 { format!("+{rate_pct}%") } else { format!("{rate_pct}%") };
    let cache_key = format!("{voice}|{rate_str}|{text}");

    if let Ok(cache) = tts_cache().lock() {
        if let Some(hit) = cache.get(&cache_key) {
            return Ok(hit.clone());
        }
    }

    let gec = generate_sec_ms_gec();
    let path = format!(
        "{WSS_PATH}?TrustedClientToken={TRUSTED_TOKEN}&ConnectionId={}&Sec-MS-GEC={gec}&Sec-MS-GEC-Version={GEC_VERSION}",
        random_hex(16)
    );
    let headers: Vec<(String, String)> = vec![
        ("Pragma".into(), "no-cache".into()),
        ("Cache-Control".into(), "no-cache".into()),
        ("Origin".into(), "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold".into()),
        ("User-Agent".into(), USER_AGENT.into()),
        ("Cookie".into(), format!("muid={};", random_hex(16).to_uppercase())),
    ];

    // Сервис периодически капризничает — до 4 попыток с нарастающей паузой.
    let mut last_err = String::new();
    for attempt in 0..4 {
        match synthesize_once(&path, &headers, voice, text, &rate_str) {
            Ok(mp3) => {
                if let Ok(mut cache) = tts_cache().lock() {
                    if cache.len() >= 128 {
                        cache.clear();
                    }
                    cache.insert(cache_key, mp3.clone());
                }
                return Ok(mp3);
            }
            Err(e) => {
                last_err = e;
                let delay_ms = [500u64, 1200, 2500][attempt.min(2)];
                std::thread::sleep(std::time::Duration::from_millis(delay_ms));
            }
        }
    }
    Err(last_err)
}

fn synthesize_once(path: &str, headers: &[(String, String)], voice: &str, text: &str, rate: &str) -> Result<Vec<u8>, String> {
    let mut ws = WsClient::connect(WSS_HOST, path, headers)?;

    let ts = http_timestamp();
    let config = format!(
        "X-Timestamp:{ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n\
         {{\"context\":{{\"synthesis\":{{\"audio\":{{\"metadataoptions\":{{\"sentenceBoundaryEnabled\":\"true\",\"wordBoundaryEnabled\":\"false\"}},\"outputFormat\":\"audio-24khz-48kbitrate-mono-mp3\"}}}}}}}}"
    );
    ws.send_text(&config)?;

    let ssml = format!(
        "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>\
         <voice name='{voice}'><prosody pitch='+0Hz' rate='{rate}' volume='+0%'>{}</prosody></voice></speak>",
        escape_xml(text)
    );
    let ssml_msg = format!(
        "X-RequestId:{}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:{ts}Z\r\nPath:ssml\r\n\r\n{ssml}",
        random_hex(16)
    );
    ws.send_text(&ssml_msg)?;

    let mut audio: Vec<u8> = Vec::new();
    loop {
        match ws.read_message()? {
            WsMessage::Text(t) => {
                if t.contains("Path:turn.end") {
                    break;
                }
            }
            WsMessage::Binary(data) => {
                if data.len() < 2 {
                    continue;
                }
                let header_len = u16::from_be_bytes([data[0], data[1]]) as usize;
                if data.len() <= header_len + 2 {
                    continue;
                }
                let headers_str = String::from_utf8_lossy(&data[2..2 + header_len]);
                if headers_str.contains("Path:audio") {
                    audio.extend_from_slice(&data[2 + header_len..]);
                }
            }
        }
    }

    if audio.is_empty() {
        return Err(tr!("сервис вернул пустой аудиопоток", "the service returned an empty audio stream").into());
    }
    Ok(audio)
}

#[tauri::command]
pub async fn tts_speak(text: &str, rate: Option<f64>) -> Result<String, String> {
    let text = text.to_string();
    let mp3 = tokio::task::spawn_blocking(move || synthesize_blocking(&text, rate.unwrap_or(1.0)))
        .await
        .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))??;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&mp3);
    Ok(format!("data:audio/mpeg;base64,{b64}"))
}

#[cfg(test)]
mod tests {
    #[test]
    fn token_format() {
        let token = super::generate_sec_ms_gec();
        println!("RUST TOKEN: {token}");
        // формат: 16 hex - 64 hex
        let parts: Vec<&str> = token.split('-').collect();
        assert_eq!(parts.len(), 2, "токен: {token}");
        assert_eq!(parts[0].len(), 16);
        assert_eq!(parts[1].len(), 64);
        assert!(token.chars().all(|c| c.is_ascii_hexdigit() || c == '-'));
    }

    #[tokio::test]
    async fn synthesize_smoke() {
        let res = tokio::task::spawn_blocking(|| super::synthesize_blocking("Привет, сэр. Система на связи.", 1.0)).await;
        match res {
            Ok(Ok(bytes)) => assert!(bytes.len() > 1000, "mp3 слишком короткий: {}", bytes.len()),
            Ok(Err(e)) => panic!("синтез не удался: {e}"),
            Err(e) => panic!("join: {e}"),
        }
    }
}
