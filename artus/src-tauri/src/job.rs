//! Windows Job Object со флагом KILL_ON_JOB_CLOSE: если АРТУС упадёт (паника,
//! abort, убийство из диспетчера), ядро Windows гарантированно убьёт всех
//! привязанных детей (llama-server, whisper-server, демон Silero, piper).
//! Graceful shutdown при штатном выходе остаётся как был — он аккуратнее.
//!
//! Без внешних крейтов: три функции kernel32 объявлены напрямую.

#[cfg(windows)]
mod imp {
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;
    use std::sync::OnceLock;

    type Handle = isize;

    // ── Структуры Win32 (важна только раскладка байт) ──
    #[repr(C)]
    struct BasicLimitInformation {
        per_process_user_time_limit: i64,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: i64,
        peak_job_memory_used: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    struct ExtendedLimitInformation {
        basic: BasicLimitInformation,
        io: IoCounters,
    }

    unsafe extern "system" {
        fn CreateJobObjectW(lp_attributes: *mut core::ffi::c_void, lp_name: *const u16) -> Handle;
        fn SetInformationJobObject(
            job: Handle,
            class: i32,
            info: *mut ExtendedLimitInformation,
            size: u32,
        ) -> i32;
        fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
    }

    const JOBOBJECT_EXTENDED_LIMIT_INFORMATION: i32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;

    static JOB: OnceLock<Handle> = OnceLock::new();

    /// Создать Job при старте приложения. Не критично, если не выйдет —
    /// остаётся graceful shutdown в RunEvent::Exit.
    pub fn init() {
        let job = unsafe { CreateJobObjectW(std::ptr::null_mut(), std::ptr::null()) };
        if job == 0 {
            eprintln!("job: CreateJobObjectW не удался");
            return;
        }
        let mut info: ExtendedLimitInformation = unsafe { std::mem::zeroed() };
        info.basic.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = unsafe {
            SetInformationJobObject(
                job,
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
                &mut info,
                std::mem::size_of::<ExtendedLimitInformation>() as u32,
            )
        };
        if ok == 0 {
            eprintln!("job: SetInformationJobObject не удался");
            return;
        }
        let _ = JOB.set(job);
    }

    /// Привязать уже запущенный дочерний процесс к Job.
    /// Вызывать сразу после spawn() — до первого await/ожидания.
    pub fn assign(child: &Child) {
        let Some(&job) = JOB.get() else { return };
        let handle = child.as_raw_handle() as Handle;
        // неуспех не фатален (например, процесс уже умер) — молча пропускаем
        let _ = unsafe { AssignProcessToJobObject(job, handle) };
    }
}

#[cfg(not(windows))]
mod imp {
    use std::process::Child;

    pub fn init() {}
    pub fn assign(_child: &Child) {}
}

pub use imp::{assign, init};
