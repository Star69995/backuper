//! The content check of a quick full backup (`Task.verify_content`). A quick full backup updates the
//! previous full in place and leaves alone every file whose size and modified time match the
//! source, so a copy that was damaged on its way to the disk (or later, on the disk) with the right
//! size and time would stay damaged for good. Before the update, the files it would leave alone are
//! read from both sides and compared byte by byte; a copy that differs or can't be read is removed
//! (or, when it can't be, given a modified time that makes it differ), so the update copies it again.
//!
//! The two sides are usually two drives, so they are read at the same time: a second thread reads
//! the backup copies ahead (a few chunks, across files, so small files overlap too) while this one
//! reads the source and compares. The backup side is read with FILE_FLAG_NO_BUFFERING on a local
//! drive: what Windows still holds in memory from the copy would otherwise be compared instead of
//! what is on the disk.
//!
//! `Task.verify_parts` splits the files into parts by a stable hash of their path (`in_part`), and
//! each run checks one part, so a big backup is checked over several runs instead of one long one.

use crate::engine::ListedFile;
use crate::model::{VerifyPart, VerifyReport};
use std::alloc::{alloc, dealloc, Layout};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::time::Instant;

/// Read size. A multiple of every sector size, as unbuffered reads need.
const CHUNK: usize = 4 << 20;
/// Chunks the backup side may read ahead of the comparison.
const AHEAD: usize = 4;
/// Unbuffered reads need a buffer aligned to the sector size (4096 covers 512e and 4Kn drives).
const ALIGN: usize = 4096;
const FILE_FLAG_NO_BUFFERING: u32 = 0x2000_0000;
const FILE_FLAG_SEQUENTIAL_SCAN: u32 = 0x0800_0000;
/// Offline / cloud placeholders (OneDrive "online only"): reading them downloads the file.
const ATTR_OFFLINE: u32 = 0x1000;
const ATTR_RECALL_ON_OPEN: u32 = 0x4_0000;
const ATTR_RECALL_ON_DATA_ACCESS: u32 = 0x40_0000;
/// How many mismatched paths a report keeps.
const MAX_PATHS: usize = 100;

/// Whether the file at `rel` (relative to the source) belongs to `part`. FNV-1a of the lowercase
/// path: stable across runs and versions (std's hasher isn't), so a file is in the same part every
/// time and the parts together cover every file.
pub fn in_part(rel: &str, part: VerifyPart) -> bool {
    if part.parts <= 1 {
        return true;
    }
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in rel.to_lowercase().bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h % part.parts as u64 == part.index as u64
}

/// A heap buffer aligned for unbuffered reads.
struct Buffer {
    ptr: *mut u8,
    layout: Layout,
}

impl Buffer {
    fn new() -> Self {
        let layout = Layout::from_size_align(CHUNK, ALIGN).expect("buffer layout");
        let ptr = unsafe { alloc(layout) };
        if ptr.is_null() {
            std::alloc::handle_alloc_error(layout);
        }
        Self { ptr, layout }
    }

    fn get(&mut self) -> &mut [u8] {
        unsafe { std::slice::from_raw_parts_mut(self.ptr, CHUNK) }
    }

    fn bytes(&self, n: usize) -> &[u8] {
        unsafe { std::slice::from_raw_parts(self.ptr, n.min(CHUNK)) }
    }
}

impl Drop for Buffer {
    fn drop(&mut self) {
        unsafe { dealloc(self.ptr, self.layout) }
    }
}

// The buffer is owned by one thread at a time (handed over through channels).
unsafe impl Send for Buffer {}

/// Fills `buf` unless the file ends first (a shorter count = the end of the file).
fn read_full(f: &mut File, buf: &mut [u8]) -> io::Result<usize> {
    let mut n = 0;
    while n < buf.len() {
        match f.read(&mut buf[n..]) {
            Ok(0) => break,
            Ok(k) => n += k,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(n)
}

/// One read of the backup copy. Unbuffered, a read returns the whole chunk unless the file ends,
/// and a second read from the unaligned end would fail, so it reads only once.
fn read_target(f: &mut File, buf: &mut [u8], unbuffered: bool) -> io::Result<usize> {
    if !unbuffered {
        return read_full(f, buf);
    }
    loop {
        match f.read(buf) {
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            r => return r,
        }
    }
}

fn open_source(path: &Path) -> io::Result<File> {
    OpenOptions::new().read(true).custom_flags(FILE_FLAG_SEQUENTIAL_SCAN).open(path)
}

fn open_target(path: &Path, unbuffered: bool) -> io::Result<(File, bool)> {
    if unbuffered {
        if let Ok(f) = OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_NO_BUFFERING | FILE_FLAG_SEQUENTIAL_SCAN)
            .open(path)
        {
            return Ok((f, true));
        }
    }
    Ok((open_source(path)?, false))
}

/// What the backup side sends for file number `file`, in order.
enum Piece {
    /// The next `n` bytes of the copy; `last` = the copy ends here.
    Data { file: usize, buf: Buffer, n: usize, last: bool },
    /// The copy couldn't be opened: not checked.
    Unopened { file: usize },
    /// Reading the copy failed (a bad sector): as bad as different content.
    Failed { file: usize },
}

impl Piece {
    fn file(&self) -> usize {
        match self {
            Piece::Data { file, .. } | Piece::Unopened { file } | Piece::Failed { file } => *file,
        }
    }
}

/// The backup side: reads each copy in order into buffers from `free` and sends them. A copy the
/// comparison has already decided on (`decided` = how many files are done) is left unread.
fn read_targets(
    target: &Path,
    files: &[ListedFile],
    unbuffered: bool,
    decided: &AtomicUsize,
    stop: &AtomicBool,
    free: Receiver<Buffer>,
    out: SyncSender<Piece>,
) {
    for (i, f) in files.iter().enumerate() {
        if stop.load(Ordering::SeqCst) {
            return;
        }
        if decided.load(Ordering::SeqCst) > i {
            continue;
        }
        let Ok((mut dst, unbuffered)) = open_target(&target.join(&f.rel), unbuffered) else {
            if out.send(Piece::Unopened { file: i }).is_err() {
                return;
            }
            continue;
        };
        loop {
            if stop.load(Ordering::SeqCst) {
                return;
            }
            if decided.load(Ordering::SeqCst) > i {
                break;
            }
            let Ok(mut buf) = free.recv() else { return };
            let piece = match read_target(&mut dst, buf.get(), unbuffered) {
                Ok(n) => Piece::Data { file: i, buf, n, last: n < CHUNK },
                Err(_) => Piece::Failed { file: i },
            };
            let end = !matches!(piece, Piece::Data { last: false, .. });
            if out.send(piece).is_err() {
                return;
            }
            if end {
                break;
            }
        }
    }
}

enum Compared {
    Same,
    Differs,
    /// Not checked: the source (or the copy) couldn't be opened or read, or the source changed.
    Skipped,
    Cancelled,
}

/// The comparison side's end of the pipeline.
struct Pipe {
    pieces: Receiver<Piece>,
    free: SyncSender<Buffer>,
}

impl Pipe {
    /// The next piece of file `want`, dropping what is left of earlier files.
    fn next(&self, want: usize) -> Option<Piece> {
        loop {
            let p = self.pieces.recv().ok()?;
            if p.file() >= want {
                return Some(p);
            }
            self.give_back(p);
        }
    }

    fn give_back(&self, p: Piece) {
        if let Piece::Data { buf, .. } = p {
            let _ = self.free.send(buf);
        }
    }
}

/// Compares one file: the source read here, the copy's pieces from the pipe.
fn compare(
    src: &mut File,
    file: usize,
    pipe: &Pipe,
    own: &mut Buffer,
    cancel: &AtomicBool,
    on_bytes: &mut dyn FnMut(u64),
) -> Compared {
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Compared::Cancelled;
        }
        let Ok(n) = read_full(src, own.get()) else { return Compared::Skipped };
        let Some(piece) = pipe.next(file) else { return Compared::Cancelled };
        let (m, last, same) = match &piece {
            Piece::Data { buf, n: m, last, .. } => (*m, *last, n == *m && own.bytes(n) == buf.bytes(*m)),
            Piece::Unopened { .. } => return Compared::Skipped,
            Piece::Failed { .. } => return Compared::Differs,
        };
        pipe.give_back(piece);
        if !same {
            return Compared::Differs;
        }
        on_bytes(n as u64);
        if n < CHUNK {
            // Same length read on both sides, so both ended here.
            return if last || m < CHUNK { Compared::Same } else { Compared::Differs };
        }
    }
}

/// Makes sure the update copies `path` again: removes it, or when that fails, gives it a modified
/// time no source file has, so it no longer counts as up to date.
fn replace_later(path: &Path) -> bool {
    crate::tasklist::set_attributes(path, crate::tasklist::NORMAL);
    if fs::remove_file(path).is_ok() {
        return true;
    }
    OpenOptions::new()
        .write(true)
        .open(path)
        .and_then(|f| f.set_modified(std::time::UNIX_EPOCH))
        .is_ok()
}

/// Compares each of `files` (relative to both roots, listed in the source with the size and time
/// the backup copy has too) between `source` and `target`. Copies that differ are dealt with by
/// `replace_later`. `on_progress(file, files_done, bytes_done)`. Past `deadline` it stops before
/// the next file (`VerifyReport.limited`; at least one file is checked, and the one in progress is
/// finished). None = cancelled.
pub fn check(
    source: &Path,
    target: &Path,
    files: &[ListedFile],
    deadline: Option<Instant>,
    cancel: &AtomicBool,
    on_progress: &mut dyn FnMut(&str, u64, u64),
) -> Option<VerifyReport> {
    let started = Instant::now();
    let unbuffered = crate::engine::native::is_local_path(target);
    let decided = AtomicUsize::new(0);
    let stop = AtomicBool::new(false);
    let (piece_tx, piece_rx) = sync_channel::<Piece>(AHEAD);
    let (free_tx, free_rx) = sync_channel::<Buffer>(AHEAD);
    for _ in 0..AHEAD {
        let _ = free_tx.send(Buffer::new());
    }
    let pipe = Pipe { pieces: piece_rx, free: free_tx };
    let mut damaged = Vec::new();
    let result = std::thread::scope(|scope| {
        let (decided_ref, stop_ref) = (&decided, &stop);
        scope.spawn(move || read_targets(target, files, unbuffered, decided_ref, stop_ref, free_rx, piece_tx));
        let result = compare_all(source, files, &pipe, &decided, deadline, cancel, &mut damaged, on_progress);
        // Ends the reader wherever it waits: the flag between reads, the dropped channels in a send / receive.
        stop.store(true, Ordering::SeqCst);
        drop(pipe);
        result
    });
    // Only now that the reader has closed every copy (a copy still open can't be replaced cleanly),
    // and also after a cancel: what was found damaged is copied again either way.
    let unfixed = damaged.iter().filter(|rel| !replace_later(&target.join(rel))).count() as u64;
    result.map(|mut r| {
        r.unfixed = unfixed;
        r.seconds = started.elapsed().as_secs();
        r.total_files = files.len() as u64;
        r.total_bytes = files.iter().map(|f| f.size).sum();
        r
    })
}

/// `damaged` gets the copies to replace (relative paths).
#[allow(clippy::too_many_arguments)]
fn compare_all(
    source: &Path,
    files: &[ListedFile],
    pipe: &Pipe,
    decided: &AtomicUsize,
    deadline: Option<Instant>,
    cancel: &AtomicBool,
    damaged: &mut Vec<String>,
    on_progress: &mut dyn FnMut(&str, u64, u64),
) -> Option<VerifyReport> {
    let mut own = Buffer::new();
    let mut report = VerifyReport::default();
    let (mut files_done, mut bytes_done) = (0u64, 0u64);
    for (i, f) in files.iter().enumerate() {
        if cancel.load(Ordering::SeqCst) {
            return None;
        }
        if files_done > 0 && deadline.is_some_and(|d| Instant::now() >= d) {
            report.limited = true;
            break;
        }
        on_progress(&f.rel, files_done, bytes_done);
        let src_path = source.join(&f.rel);
        let base = bytes_done;
        let outcome = (|| {
            let Ok(mut src) = open_source(&src_path) else { return Compared::Skipped };
            let Ok(meta) = src.metadata() else { return Compared::Skipped };
            if meta.file_attributes() & (ATTR_OFFLINE | ATTR_RECALL_ON_OPEN | ATTR_RECALL_ON_DATA_ACCESS) != 0 {
                return Compared::Skipped;
            }
            // Changed since the listing: the update copies it anyway.
            if meta.file_size() != f.size || meta.last_write_time() != f.modified {
                return Compared::Skipped;
            }
            let r = compare(&mut src, i, pipe, &mut own, cancel, &mut |n| {
                bytes_done += n;
                on_progress(&f.rel, files_done, bytes_done);
            });
            // Written to while it was read: not a damaged copy.
            if matches!(r, Compared::Differs)
                && src.metadata().is_ok_and(|m| m.file_size() != f.size || m.last_write_time() != f.modified)
            {
                return Compared::Skipped;
            }
            r
        })();
        // The reader skips the rest of this copy.
        decided.store(i + 1, Ordering::SeqCst);
        match outcome {
            Compared::Same => {
                report.files += 1;
                report.bytes += f.size;
            }
            Compared::Differs => {
                report.files += 1;
                report.bytes += f.size;
                report.mismatched += 1;
                if report.paths.len() < MAX_PATHS {
                    report.paths.push(src_path.to_string_lossy().to_string());
                }
                damaged.push(f.rel.clone());
            }
            Compared::Skipped => report.skipped += 1,
            Compared::Cancelled => return None,
        }
        report.last = Some(f.rel.to_lowercase());
        files_done += 1;
        bytes_done = base + f.size;
    }
    on_progress("", files_done, bytes_done);
    Some(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Sizes around the sector and chunk boundaries (unbuffered reads end differently there), one
    /// byte flipped in the copy of each: every one is found, and the untouched ones pass.
    #[test]
    fn finds_a_flipped_byte_at_every_boundary_size() {
        let root = std::env::temp_dir().join(format!("backuper-verify-{}", uuid::Uuid::new_v4()));
        let (src, dst) = (root.join("src"), root.join("dst"));
        fs::create_dir_all(&src).unwrap();
        fs::create_dir_all(&dst).unwrap();
        let sizes = [0usize, 1, 511, 512, 4095, 4096, 4097, CHUNK - 1, CHUNK, CHUNK + 1, 2 * CHUNK];
        let mut files = Vec::new();
        for (i, size) in sizes.iter().enumerate() {
            let rel = format!("f{i}.bin");
            let data: Vec<u8> = (0..*size).map(|n| (n * 31 + i) as u8).collect();
            fs::write(src.join(&rel), &data).unwrap();
            fs::write(dst.join(&rel), &data).unwrap();
            let time = fs::metadata(src.join(&rel)).unwrap().modified().unwrap();
            File::options().write(true).open(dst.join(&rel)).unwrap().set_modified(time).unwrap();
            let meta = fs::metadata(src.join(&rel)).unwrap();
            files.push(ListedFile { rel, size: *size as u64, modified: meta.last_write_time() });
        }
        let cancel = AtomicBool::new(false);
        let clean = check(&src, &dst, &files, None, &cancel, &mut |_, _, _| {}).unwrap();
        assert_eq!((clean.files, clean.mismatched, clean.skipped), (sizes.len() as u64, 0, 0), "{clean:?}");

        let mut flipped = 0;
        for (i, size) in sizes.iter().enumerate().filter(|(_, s)| **s > 0) {
            let path = dst.join(format!("f{i}.bin"));
            let time = fs::metadata(&path).unwrap().modified().unwrap();
            let mut data = fs::read(&path).unwrap();
            data[size - 1] ^= 0xff;
            fs::write(&path, data).unwrap();
            File::options().write(true).open(&path).unwrap().set_modified(time).unwrap();
            flipped += 1;
        }
        let r = check(&src, &dst, &files, None, &cancel, &mut |_, _, _| {}).unwrap();
        assert_eq!((r.mismatched, r.unfixed), (flipped, 0), "{r:?}");
        assert!(!dst.join("f10.bin").exists() && dst.join("f0.bin").exists(), "damaged copies are removed");
        let _ = fs::remove_dir_all(&root);
    }
}
