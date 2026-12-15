use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::{Emitter, Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use tempfile::TempDir;

#[derive(Default)]
struct Process {
    child: Option<Child>,
    paused: bool,
    canceled: bool,
}
struct Task {
    dir: TempDir,
    source_times: Option<fs::Metadata>,
    process: Mutex<Process>,
}
type Key = (String, String);
#[derive(Default)]
pub struct Tasks(Mutex<HashMap<Key, Arc<Task>>>);

impl Tasks {
    fn get(&self, window: &WebviewWindow, id: &str) -> Result<Arc<Task>, String> {
        self.0
            .lock()
            .unwrap()
            .get(&(window.label().into(), id.into()))
            .cloned()
            .ok_or_else(|| "任务已结束".into())
    }
    pub fn close(&self, window: &str) {
        self.0.lock().unwrap().retain(|(label, _), task| {
            if label != window {
                return true;
            }
            let mut process = task.process.lock().unwrap();
            process.canceled = true;
            if let Some(child) = process.child.as_mut() {
                let _ = child.kill();
                let _ = child.wait();
            }
            // The last window may terminate the application before the
            // blocking worker releases its final TempDir reference.
            let _ = fs::remove_dir_all(task.dir.path());
            false
        });
    }
}

#[tauri::command]
pub async fn batch_files(app: tauri::AppHandle) -> Vec<String> {
    app.dialog()
        .file()
        .add_filter(
            "Video",
            &[
                "mp4", "mov", "mkv", "m4v", "avi", "webm", "ts", "flv", "wmv", "m2ts", "mpg",
                "mpeg", "mxf",
            ],
        )
        .blocking_pick_files()
        .unwrap_or_default()
        .into_iter()
        .map(|p| p.to_string())
        .collect()
}

#[tauri::command]
pub async fn batch_folder(app: tauri::AppHandle) -> Option<String> {
    app.dialog()
        .file()
        .blocking_pick_folder()
        .map(|p| p.to_string())
}

#[tauri::command]
pub async fn batch_codecs(app: tauri::AppHandle) -> Result<String, String> {
    let output = super::tool_command(super::require_tools(&app)?.ffmpeg)
        .args(["-hide_banner", "-encoders"])
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).into());
    }
    Ok(String::from_utf8_lossy(&output.stdout).into())
}

#[tauri::command]
pub async fn batch_begin(
    window: WebviewWindow,
    id: String,
    file_path: String,
    trial: bool,
    preserve_times_from: Option<String>,
) -> Result<String, String> {
    let mut builder = tempfile::Builder::new();
    builder.prefix(".quick-trim-");
    let dir = if trial {
        builder.tempdir()
    } else {
        builder.tempdir_in(Path::new(&file_path).parent().ok_or("无效路径")?)
    }
    .map_err(|e| e.to_string())?;
    let path = dir.path().to_string_lossy().into_owned();
    let source_times = preserve_times_from
        .filter(|_| !trial)
        .and_then(|source| fs::metadata(source).ok());
    let state = window.state::<Tasks>();
    let mut tasks = state.0.lock().unwrap();
    let key = (window.label().into(), id);
    if tasks.contains_key(&key) {
        return Err("重复任务".into());
    }
    tasks.insert(
        key,
        Arc::new(Task {
            dir,
            source_times,
            process: Mutex::default(),
        }),
    );
    Ok(path)
}

#[cfg(unix)]
fn pause_child(child: &Child, pause: bool) -> Result<(), String> {
    let result = unsafe {
        libc::kill(
            child.id() as i32,
            if pause { libc::SIGSTOP } else { libc::SIGCONT },
        )
    };
    if result != 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    Ok(())
}

#[cfg(windows)]
fn pause_child(child: &Child, pause: bool) -> Result<(), String> {
    use std::os::windows::io::AsRawHandle;
    #[link(name = "ntdll")]
    extern "system" {
        fn NtSuspendProcess(process: *mut std::ffi::c_void) -> i32;
        fn NtResumeProcess(process: *mut std::ffi::c_void) -> i32;
    }
    let status = unsafe {
        if pause {
            NtSuspendProcess(child.as_raw_handle())
        } else {
            NtResumeProcess(child.as_raw_handle())
        }
    };
    if status < 0 {
        return Err(format!("Windows process control: {status:#x}"));
    }
    Ok(())
}

#[tauri::command]
pub async fn batch_control(
    window: WebviewWindow,
    id: String,
    action: String,
) -> Result<(), String> {
    let task = window.state::<Tasks>().get(&window, &id)?;
    let mut p = task.process.lock().unwrap();
    match action.as_str() {
        "cancel" => {
            p.canceled = true;
            if let Some(c) = p.child.as_mut() {
                let _ = c.kill();
            }
        }
        "pause" | "resume" => {
            let pause = action == "pause";
            if p.paused != pause {
                if let Some(c) = p.child.as_mut() {
                    if c.try_wait().map_err(|e| e.to_string())?.is_none() {
                        pause_child(c, pause)?;
                    }
                }
                p.paused = pause;
            }
        }
        _ => return Err("未知操作".into()),
    }
    Ok(())
}

#[derive(Serialize)]
pub struct StepResult {
    bytes: u64,
    image: Option<String>,
}

fn step(
    task: &Task,
    ffmpeg: PathBuf,
    args: Vec<String>,
    progress: impl Fn(&HashMap<String, String>),
) -> Result<StepResult, String> {
    let output = Path::new(args.last().ok_or("缺少输出路径")?);
    if output.parent() != Some(task.dir.path()) {
        return Err("临时目录无效".into());
    }
    let (stdout, stderr) = {
        let mut p = task.process.lock().unwrap();
        if p.canceled || p.child.is_some() {
            return Err("任务已取消或正在执行".into());
        }
        let mut child = super::tool_command(ffmpeg)
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())?;
        if p.paused {
            if let Err(e) = pause_child(&child, true) {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
        }
        let pipes = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
        p.child = Some(child);
        pipes
    };
    let log = std::thread::spawn(move || {
        let mut reader = stderr;
        let mut bytes = Vec::new();
        let mut buf = [0u8; 4096];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 {
                break;
            }
            bytes.extend_from_slice(&buf[..n]);
            if bytes.len() > 8192 {
                bytes.drain(..bytes.len() - 8192);
            }
        }
        String::from_utf8_lossy(&bytes).into_owned()
    });
    let mut stats = HashMap::new();
    for line in BufReader::new(stdout).lines().map_while(Result::ok) {
        if let Some((k, v)) = line.split_once('=') {
            stats.insert(k.to_owned(), v.trim().to_owned());
            if k == "progress" {
                progress(&stats);
                stats.clear();
            }
        }
    }
    let message = log.join().unwrap_or_default();
    let mut p = task.process.lock().unwrap();
    let status = p.child.take().unwrap().wait().map_err(|e| e.to_string())?;
    if p.canceled {
        return Err("已取消".into());
    }
    if !status.success() {
        return Err(if message.is_empty() {
            format!("FFmpeg {status}")
        } else {
            message
        });
    }
    use base64::Engine;
    let image = if output.extension().is_some_and(|e| e == "png") {
        Some(
            base64::engine::general_purpose::STANDARD
                .encode(fs::read(output).map_err(|e| e.to_string())?),
        )
    } else {
        None
    };
    Ok(StepResult {
        bytes: fs::metadata(output).map_err(|e| e.to_string())?.len(),
        image,
    })
}

#[tauri::command]
pub async fn batch_step(
    window: WebviewWindow,
    id: String,
    args: Vec<String>,
) -> Result<StepResult, String> {
    let task = window.state::<Tasks>().get(&window, &id)?;
    let ffmpeg = super::require_tools(window.app_handle())?.ffmpeg;
    tauri::async_runtime::spawn_blocking(move || {
        step(&task, ffmpeg, args, |stats| {
            let _ = window.emit_to(
                window.label(),
                "batch-progress",
                serde_json::json!({"id":id,"stats":stats}),
            );
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn publish(output: &Path, target: &Path) -> Result<String, String> {
    let stem = target.file_stem().ok_or("缺少文件名")?.to_string_lossy();
    let ext = target.extension().ok_or("缺少扩展名")?.to_string_lossy();
    for index in 1.. {
        let path = if index == 1 {
            target.to_owned()
        } else {
            target.with_file_name(format!("{stem} ({index}).{ext}"))
        };
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(file) => drop(file),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.to_string()),
        }
        if let Err(e) = fs::rename(output, &path) {
            let _ = fs::remove_file(&path);
            return Err(e.to_string());
        }
        return Ok(path.to_string_lossy().into_owned());
    }
    unreachable!()
}

#[tauri::command]
pub async fn batch_end(
    window: WebviewWindow,
    id: String,
    target: Option<String>,
) -> Result<Option<String>, String> {
    let state = window.state::<Tasks>();
    let task = state.get(&window, &id)?;
    let canceled = {
        let p = task.process.lock().unwrap();
        if p.child.is_some() {
            return Err("FFmpeg 正在运行".into());
        }
        p.canceled
    };
    state.0.lock().unwrap().remove(&(window.label().into(), id));
    if let Some(target) = target.filter(|_| !canceled) {
        let target = Path::new(&target);
        let ext = target.extension().ok_or("缺少扩展名")?;
        let output = task.dir.path().join("output").with_extension(ext);
        let published = publish(&output, target)?;
        if let Some(meta) = &task.source_times {
            super::preserve_file_times(&published, meta);
        }
        return Ok(Some(published));
    }
    Ok(None)
}
