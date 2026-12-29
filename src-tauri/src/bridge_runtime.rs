use std::{
    env,
    io::{Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{atomic::AtomicBool, Mutex},
    thread,
    time::{Duration, Instant},
};

use tauri::{AppHandle, Manager};

pub struct DesktopRuntime {
    pub minimize_to_tray: AtomicBool,
    child: Mutex<Option<OwnedBridge>>,
    pub bridge_port: u16,
}

struct OwnedBridge {
    process: Child,
    #[cfg(windows)]
    _tree: windows_tree::Job,
}

#[cfg(windows)]
mod windows_tree {
    use std::{io, mem::size_of_val, os::windows::io::AsRawHandle, process::Child, ptr::null};
    use windows_sys::Win32::{
        Foundation::{CloseHandle, HANDLE},
        System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
    };

    // Kernel handles are process-wide. Store this owned handle as a value
    // so it can be dropped on the thread running the desktop shutdown.
    pub struct Job(usize);

    impl Job {
        pub fn attach(child: &Child) -> io::Result<Self> {
            // These calls use an unnamed non-inheritable handle and a borrowed
            // process handle. The kernel copies the C-layout limits structure.
            unsafe {
                let handle = CreateJobObjectW(null(), null());
                if handle.is_null() {
                    return Err(io::Error::last_os_error());
                }
                let job = Self(handle as usize);
                let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
                limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                if SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    std::ptr::from_ref(&limits).cast(),
                    size_of_val(&limits) as u32,
                ) == 0 || AssignProcessToJobObject(handle, child.as_raw_handle()) == 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(job)
            }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // This is the only owned reference to the unnamed Job Object.
            unsafe { CloseHandle(self.0 as HANDLE) };
        }
    }
}

impl Default for DesktopRuntime {
    fn default() -> Self {
        Self {
            minimize_to_tray: AtomicBool::new(true),
            child: Mutex::new(None),
            bridge_port: env::var("MATTIE_BRIDGE_PORT")
                .ok()
                .and_then(|value| value.parse::<u16>().ok())
                .filter(|port| *port > 0)
                .unwrap_or(4190),
        }
    }
}

fn node_program() -> Option<PathBuf> {
    let binary = if cfg!(windows) { "node.exe" } else { "node" };
    env::split_paths(&env::var_os("PATH")?)
        .filter(|directory| directory.is_absolute())
        .map(|directory| directory.join(binary))
        .find(|path| path.is_file())
}

fn bridge_entry(app: &AppHandle) -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    {
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../bridge/mattie-bridge.mjs");
        if source.is_file() {
            return Some(source);
        }
    }
    let bundled = app.path().resource_dir().ok()?.join("bridge-runtime/bridge/mattie-bridge.mjs");
    bundled.is_file().then_some(bundled)
}

impl DesktopRuntime {
    // Only the managed child's inherited pipe can designate a desk socket.
    // An unrelated local server must never receive the window's projection.
    pub fn confirm_desk(&self, port: u16, nonce: &str) -> bool {
        if port != self.bridge_port || nonce.len() != 32 || !nonce.bytes().all(|b| b.is_ascii_hexdigit()) {
            return false;
        }
        let Ok(mut slot) = self.child.lock() else { return false };
        let Some(pipe) = slot.as_mut().and_then(|child| child.process.stdin.as_mut()) else {
            return false;
        };
        writeln!(pipe, "{nonce}").is_ok()
    }

    fn connect(&self) -> std::io::Result<TcpStream> {
        let address = SocketAddr::from((Ipv4Addr::LOCALHOST, self.bridge_port));
        let timeout = Duration::from_millis(250);
        let stream = TcpStream::connect_timeout(&address, timeout)?;
        stream.set_read_timeout(Some(timeout))?;
        stream.set_write_timeout(Some(timeout))?;
        Ok(stream)
    }

    fn request(&self, method: &str, path: &str, body: &str) -> std::io::Result<String> {
        let mut stream = self.connect()?;
        write!(
            stream,
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            self.bridge_port,
            body.len()
        )?;
        let mut reply = String::new();
        stream.take(8192).read_to_string(&mut reply)?;
        Ok(reply)
    }

    fn healthy(&self) -> bool {
        self.request("GET", "/health", "").is_ok_and(|reply| {
            reply.starts_with("HTTP/1.1 200 ") && reply.lines().any(|line| line.eq_ignore_ascii_case("x-mattie-bridge: 1"))
        })
    }

    pub fn start(&self, app: &AppHandle) -> Result<(), String> {
        if self.connect().is_ok() {
            return Ok(());
        }
        let entry = bridge_entry(app).ok_or("Mattie Bridge resources are missing.")?;
        let node = node_program().ok_or("Node.js 24 is required to start Mattie Bridge.")?;
        let mut command = Command::new(node);
        command
            .arg(&entry)
            .arg("--desktop-managed")
            .env("MATTIE_BRIDGE_PORT", self.bridge_port.to_string())
            .current_dir(entry.parent().and_then(Path::parent).ok_or("Invalid bridge path.")?)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        let mut child = self.child.lock().map_err(|error| error.to_string())?;
        #[allow(unused_mut)]
        let mut process = command.spawn().map_err(|error| error.to_string())?;
        #[cfg(windows)]
        let tree = windows_tree::Job::attach(&process).map_err(|error| {
            let _ = process.kill();
            let _ = process.wait();
            format!("Could not manage the Bridge process tree: {error}")
        })?;
        *child = Some(OwnedBridge {
            process,
            #[cfg(windows)]
            _tree: tree,
        });
        Ok(())
    }

    pub fn status(&self) -> &'static str {
        let managed = self.child.lock().ok().is_some_and(|mut slot| {
            let running = slot.as_mut().is_some_and(|child| matches!(child.process.try_wait(), Ok(None)));
            if !running {
                *slot = None;
            }
            running
        });
        match (managed, self.healthy()) {
            (true, true) => "managed",
            (true, false) => "starting",
            (false, true) => "external",
            (false, false) => "offline",
        }
    }

    pub fn stop(&self) {
        let child = self.child.lock().ok().and_then(|mut child| child.take());
        let Some(mut owned) = child else { return };
        let child = &mut owned.process;
        drop(child.stdin.take());
        let deadline = Instant::now() + Duration::from_secs(8);
        while matches!(child.try_wait(), Ok(None)) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(25));
        }
        if matches!(child.try_wait(), Ok(None)) {
            let _ = child.kill();
        }
        let _ = child.wait();
    }
}

impl Drop for DesktopRuntime {
    fn drop(&mut self) {
        self.stop();
    }
}
