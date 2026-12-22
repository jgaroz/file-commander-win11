use super::*;
use std::sync::atomic::AtomicU32;

struct TestUi {
    answer: Action,
    asked: u32,
}

impl Ui for TestUi {
    fn progress(&mut self, _p: &Progress) {}
    fn conflict(&mut self, _c: &Conflict) -> Answer {
        self.asked += 1;
        Answer {
            action: self.answer,
            all: false,
        }
    }
}

struct Sandbox(PathBuf);

impl Sandbox {
    fn new() -> Self {
        static N: AtomicU32 = AtomicU32::new(0);
        let n = N.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("cmdr-test-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Sandbox(dir)
    }
    fn path(&self, rel: &str) -> String {
        self.0.join(rel).to_string_lossy().into_owned()
    }
    fn write(&self, rel: &str, text: &str) {
        let p = self.0.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, text).unwrap();
    }
    fn read(&self, rel: &str) -> String {
        fs::read_to_string(self.0.join(rel)).unwrap()
    }
    fn exists(&self, rel: &str) -> bool {
        self.0.join(rel).exists()
    }
    fn dir(&self, rel: &str) -> String {
        fs::create_dir_all(self.0.join(rel)).unwrap();
        self.path(rel)
    }
    fn zip(&self, rel: &str, inner: &str) -> String {
        format!("zip:{}|{inner}", self.path(rel))
    }
    fn leftovers(&self) -> bool {
        fn walk(p: &Path) -> bool {
            fs::read_dir(p)
                .unwrap()
                .flatten()
                .any(|e| e.file_name().to_string_lossy().starts_with("~cmdr") || (e.path().is_dir() && walk(&e.path())))
        }
        walk(&self.0)
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn run(sources: &[String], dest: &str, mv: bool, answer: Action) -> (Outcome, u32) {
    let mut ui = TestUi { answer, asked: 0 };
    let o = copy(1, sources, dest, None, mv, &mut ui, Arc::new(AtomicBool::new(false)));
    (o, ui.asked)
}

fn tree(s: &Sandbox) {
    s.write("src/a.txt", "one");
    s.write("src/sub/b.txt", "two");
    s.dir("src/empty");
}

#[test]
fn copies_and_moves_folders() {
    let s = Sandbox::new();
    tree(&s);
    let (o, _) = run(&[s.path("src")], &s.dir("copy"), false, Action::Skip);
    assert!(o.errors.is_empty(), "{:?}", o.errors);
    assert_eq!(s.read("copy/src/sub/b.txt"), "two");
    assert!(s.exists("copy/src/empty") && s.exists("src/a.txt"));

    let (o, _) = run(&[s.path("src")], &s.dir("moved"), true, Action::Skip);
    assert!(o.errors.is_empty(), "{:?}", o.errors);
    assert_eq!(s.read("moved/src/a.txt"), "one");
    assert!(!s.exists("src"));
    assert!(!s.leftovers());
}

#[test]
fn conflicts_never_lose_data() {
    let s = Sandbox::new();
    s.write("src/f.txt", "new");
    s.write("dst/f.txt", "old");

    let (_, asked) = run(&[s.path("src/f.txt")], &s.path("dst"), true, Action::Skip);
    assert_eq!(asked, 1);
    assert_eq!(s.read("dst/f.txt"), "old");
    assert!(s.exists("src/f.txt"), "skipped items stay in the source");

    run(&[s.path("src/f.txt")], &s.path("dst"), false, Action::Rename);
    assert_eq!(s.read("dst/f (2).txt"), "new");

    run(&[s.path("src/f.txt")], &s.path("dst"), true, Action::Overwrite);
    assert_eq!(s.read("dst/f.txt"), "new");
    assert!(!s.exists("src/f.txt"));
}

#[test]
fn moving_a_folder_with_skipped_items_keeps_the_source() {
    let s = Sandbox::new();
    s.write("src/d/same.txt", "source");
    s.write("src/d/other.txt", "other");
    s.write("dst/d/same.txt", "target");
    run(&[s.path("src/d")], &s.path("dst"), true, Action::Skip);
    assert_eq!(s.read("src/d/same.txt"), "source");
    assert_eq!(s.read("dst/d/same.txt"), "target");
    assert_eq!(s.read("dst/d/other.txt"), "other");
}

#[test]
fn same_place_and_into_itself() {
    let s = Sandbox::new();
    tree(&s);
    // Copying into the same folder duplicates; moving does nothing.
    run(&[s.path("src/a.txt")], &s.path("src"), false, Action::Cancel);
    assert_eq!(s.read("src/a (2).txt"), "one");
    let (o, asked) = run(&[s.path("src/a.txt")], &s.path("SRC"), true, Action::Overwrite);
    assert!(o.errors.is_empty() && asked == 0);
    assert_eq!(s.read("src/a.txt"), "one");
    let (o, _) = run(&[s.path("src")], &s.path("src/sub"), false, Action::Skip);
    assert_eq!(o.errors.len(), 1);
    assert!(!s.exists("src/sub/src"));
}

#[test]
fn zip_behaves_like_a_folder() {
    let s = Sandbox::new();
    tree(&s);
    let (o, _) = run(&[s.path("src")], &s.zip("p.zip", ""), false, Action::Skip);
    assert!(o.errors.is_empty(), "{:?}", o.errors);
    let names: Vec<_> = vfs::list(&Loc::parse(&s.zip("p.zip", "src")).unwrap())
        .unwrap()
        .into_iter()
        .map(|e| e.name)
        .collect();
    assert_eq!(names, ["a.txt", "empty", "sub"]);

    // Extract
    let (o, _) = run(&[s.zip("p.zip", "src")], &s.dir("out"), false, Action::Skip);
    assert!(o.errors.is_empty(), "{:?}", o.errors);
    assert_eq!(s.read("out/src/sub/b.txt"), "two");

    // Rename, create, edit and delete inside the ZIP
    rename(&s.zip("p.zip", "src/a.txt"), "z.txt").unwrap();
    make_dir(&s.zip("p.zip", "src"), "fresh").unwrap();
    save_bytes(&s.zip("p.zip", "src/z.txt"), b"edited").unwrap();
    let mut ui = TestUi {
        answer: Action::Skip,
        asked: 0,
    };
    let o = delete(
        2,
        &[s.zip("p.zip", "src/sub")],
        true,
        &mut ui,
        Arc::new(AtomicBool::new(false)),
    );
    assert!(o.errors.is_empty(), "{:?}", o.errors);

    let (o, _) = run(&[s.zip("p.zip", "src/z.txt")], &s.dir("out2"), true, Action::Skip);
    assert!(o.errors.is_empty(), "{:?}", o.errors);
    assert_eq!(s.read("out2/z.txt"), "edited");
    let names: Vec<_> = vfs::list(&Loc::parse(&s.zip("p.zip", "src")).unwrap())
        .unwrap()
        .into_iter()
        .map(|e| e.name)
        .collect();
    assert_eq!(names, ["empty", "fresh"]);
    assert!(!s.leftovers());
}

#[test]
fn move_into_zip_and_overwrite() {
    let s = Sandbox::new();
    s.write("src/f.txt", "v1");
    run(&[s.path("src/f.txt")], &s.zip("p.zip", ""), false, Action::Skip);
    s.write("src/f.txt", "v2");
    let (_, asked) = run(&[s.path("src/f.txt")], &s.zip("p.zip", ""), true, Action::Overwrite);
    assert_eq!(asked, 1);
    assert!(!s.exists("src/f.txt"));
    let mut out = Vec::new();
    vfs::read_to(&Loc::parse(&s.zip("p.zip", "f.txt")).unwrap(), &mut out).unwrap();
    assert_eq!(out, b"v2");
}

#[test]
fn a_zip_cannot_be_added_to_itself() {
    let s = Sandbox::new();
    s.write("d/f.txt", "x");
    run(&[s.path("d/f.txt")], &s.zip("d/p.zip", ""), false, Action::Skip);
    let (o, _) = run(&[s.path("d")], &s.zip("d/p.zip", ""), true, Action::Skip);
    assert_eq!(o.errors.len(), 1);
    assert!(s.exists("d/f.txt") && s.exists("d/p.zip"));
}

#[test]
fn dangerous_zip_names_are_ignored() {
    assert_eq!(zipfs::clean_name("a/b.txt").as_deref(), Some("a/b.txt"));
    assert_eq!(zipfs::clean_name("../../evil.exe"), None);
    assert_eq!(zipfs::clean_name("..\\evil.exe"), None);
    assert_eq!(zipfs::clean_name("C:/evil.exe"), None);
    assert!(rename(r"C:\x\y", "..").is_err());
}

#[test]
fn permanent_delete_includes_read_only_files() {
    let s = Sandbox::new();
    tree(&s);
    let f = s.0.join("src/a.txt");
    let mut perms = fs::metadata(&f).unwrap().permissions();
    perms.set_readonly(true);
    fs::set_permissions(&f, perms).unwrap();
    let mut ui = TestUi {
        answer: Action::Skip,
        asked: 0,
    };
    let o = delete(3, &[s.path("src")], true, &mut ui, Arc::new(AtomicBool::new(false)));
    assert!(o.errors.is_empty(), "{:?}", o.errors);
    assert!(!s.exists("src"));
}

#[test]
fn delete_does_not_follow_junctions() {
    let s = Sandbox::new();
    s.write("outside/important.txt", "do not touch");
    s.dir("inside");
    let link = s.path(r"inside\junction");
    let made = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J", &link, &s.path("outside")])
        .output()
        .unwrap();
    assert!(made.status.success());
    let mut ui = TestUi {
        answer: Action::Skip,
        asked: 0,
    };
    let o = delete(4, &[s.path("inside")], true, &mut ui, Arc::new(AtomicBool::new(false)));
    assert!(o.errors.is_empty(), "{:?}", o.errors);
    assert_eq!(s.read("outside/important.txt"), "do not touch");
}

/// Presses "cancel" right when the transfer is about to start.
struct CancelOnStart(Arc<AtomicBool>);

impl Ui for CancelOnStart {
    fn progress(&mut self, _p: &Progress) {}
    fn conflict(&mut self, _c: &Conflict) -> Answer {
        self.0.store(true, Ordering::SeqCst);
        Answer {
            action: Action::Overwrite,
            all: true,
        }
    }
}

#[test]
fn cancel_leaves_no_debris_and_keeps_the_destination() {
    let s = Sandbox::new();
    s.write("dst/big.bin", "original");
    fs::create_dir_all(s.0.join("src")).unwrap();
    fs::write(s.0.join("src/big.bin"), vec![7u8; 8 * 1024 * 1024]).unwrap();
    let cancel = Arc::new(AtomicBool::new(false));
    let mut ui = CancelOnStart(cancel.clone());
    let o = copy(5, &[s.path("src/big.bin")], &s.path("dst"), None, false, &mut ui, cancel);
    assert!(o.cancelled && o.errors.is_empty(), "{:?}", o.errors);
    assert!(fs::read(s.0.join("dst/big.bin")).unwrap() == b"original");
    assert!(s.exists("src/big.bin"));
    assert!(!s.leftovers());
}

#[test]
fn move_over_a_read_only_file() {
    let s = Sandbox::new();
    s.write("src/f.txt", "new");
    s.write("dst/f.txt", "old");
    let f = s.0.join("dst/f.txt");
    let mut perms = fs::metadata(&f).unwrap().permissions();
    perms.set_readonly(true);
    fs::set_permissions(&f, perms).unwrap();
    let (o, _) = run(&[s.path("src/f.txt")], &s.path("dst"), true, Action::Overwrite);
    assert!(o.errors.is_empty(), "{:?}", o.errors);
    assert_eq!(s.read("dst/f.txt"), "new");
}

fn zip_names(s: &Sandbox, zip: &str) -> Vec<String> {
    let mut names: Vec<_> = zipfs::items(&s.0.join(zip)).unwrap().iter().map(|i| i.path.clone()).collect();
    names.sort();
    names
}

fn junction(s: &Sandbox, link: &str, target: &str) {
    let made = Command::new("cmd")
        .args(["/C", "mklink", "/J", &s.path(link), &s.path(target)])
        .output()
        .unwrap();
    assert!(made.status.success());
}

#[test]
fn a_zip_with_encrypted_files_is_never_damaged() {
    use zip::unstable::write::FileOptionsExt;
    let s = Sandbox::new();
    s.write("f.txt", "x");
    let zip = s.0.join("p.zip");
    let mut w = zip::ZipWriter::new(fs::File::create(&zip).unwrap());
    let options = zip::write::SimpleFileOptions::default();
    w.start_file("secret.txt", options.with_deprecated_encryption(b"key"))
        .unwrap();
    w.write_all(b"hidden").unwrap();
    w.start_file("open.txt", options).unwrap();
    w.finish().unwrap();
    let before = fs::read(&zip).unwrap();

    let (o, _) = run(&[s.path("f.txt")], &s.zip("p.zip", ""), false, Action::Skip);
    assert_eq!(o.errors.len(), 1);
    assert!(rename(&s.zip("p.zip", "open.txt"), "other.txt").is_err());
    assert!(fs::read(&zip).unwrap() == before && !s.leftovers());

    // Once the encrypted file is gone, nothing prevents changing the rest.
    let change = zipfs::Change {
        remove: vec!["secret.txt".into()],
        ..Default::default()
    };
    zipfs::rewrite(&zip, &change, &mut |_| true).unwrap();
    assert_eq!(zip_names(&s, "p.zip"), ["open.txt"]);
}

#[test]
fn changing_a_zip_keeps_its_comment() {
    let s = Sandbox::new();
    let zip = s.0.join("p.zip");
    let mut w = zip::ZipWriter::new(fs::File::create(&zip).unwrap());
    w.set_comment("made by me");
    w.finish().unwrap();
    make_dir(&s.zip("p.zip", ""), "folder").unwrap();
    let archive = zip::ZipArchive::new(fs::File::open(&zip).unwrap()).unwrap();
    assert_eq!(archive.comment(), b"made by me");
}

#[test]
fn copying_into_itself_through_a_junction_is_detected() {
    let s = Sandbox::new();
    tree(&s);
    junction(&s, "door", r"src\sub");
    let (o, _) = run(&[s.path("src")], &s.path("door"), false, Action::Skip);
    assert_eq!(o.errors.len(), 1);
    assert!(!s.exists("src/sub/src"));
}

#[test]
fn copy_with_another_name() {
    let s = Sandbox::new();
    tree(&s);
    let go = |source: String, dest: String, name: &str| {
        let mut ui = TestUi {
            answer: Action::Skip,
            asked: 0,
        };
        copy(6, &[source], &dest, Some(name), false, &mut ui, Default::default())
    };
    assert!(go(s.path("src/a.txt"), s.path("src"), "copy of a.txt").errors.is_empty());
    assert_eq!(s.read("src/copy of a.txt"), "one");
    assert!(go(s.path("src/sub"), s.zip("p.zip", ""), "renamed").errors.is_empty());
    assert_eq!(zip_names(&s, "p.zip"), ["renamed", "renamed/b.txt"]);
    // Inside the same ZIP, copying to the same place duplicates, as on disk.
    let (o, _) = run(
        &[s.zip("p.zip", "renamed/b.txt")],
        &s.zip("p.zip", "renamed"),
        false,
        Action::Cancel,
    );
    assert!(o.errors.is_empty() && zip_names(&s, "p.zip").contains(&"renamed/b (2).txt".to_string()));
    assert_eq!(go(s.path("src/a.txt"), s.path("src"), r"..\out.txt").errors.len(), 1);
}

#[test]
fn the_internet_mark_survives_extraction() {
    let s = Sandbox::new();
    s.write("f.txt", "x");
    run(&[s.path("f.txt")], &s.zip("p.zip", ""), false, Action::Skip);
    fs::write(s.path("p.zip:Zone.Identifier"), "[ZoneTransfer]\r\nZoneId=3\r\n").unwrap();
    run(&[s.zip("p.zip", "f.txt")], &s.dir("out"), false, Action::Skip);
    assert!(s.read("out/f.txt:Zone.Identifier").contains("ZoneId=3"));
    // Dates come from the ZIP, with its 2-second resolution.
    let date = |f: &str| millis(fs::metadata(s.0.join(f)).unwrap().modified().unwrap());
    assert!((date("out/f.txt") - date("f.txt")).abs() <= 2000);
}

#[test]
fn renaming_many_files_at_once() {
    let s = Sandbox::new();
    for n in ["a", "b", "c", "d"] {
        s.write(n, n);
    }
    let many = |pairs: &[(&str, &str)]| {
        let items: Vec<NewName> = pairs
            .iter()
            .map(|(from, to)| NewName {
                path: s.path(from),
                name: to.to_string(),
            })
            .collect();
        rename_many(&items)
    };
    // A swap and a chain in the same batch.
    let r = many(&[("a", "b"), ("b", "a"), ("c", "d"), ("d", "e")]);
    assert!(r.iter().all(|x| x.error.is_none()));
    assert_eq!(["a", "b", "d", "e"].map(|n| s.read(n)), ["b", "a", "c", "d"]);
    // An invalid name does not stop the others, and nothing is left half renamed.
    s.write("taken", "t");
    let r = many(&[("a", "b"), ("b", "taken"), ("d", "x?y"), ("e", "f")]);
    assert_eq!(r.iter().filter(|x| x.error.is_some()).count(), 3);
    assert_eq!(["a", "b", "d", "f", "taken"].map(|n| s.read(n)), ["b", "a", "c", "d", "t"]);
    assert!(!s.leftovers());
}

#[test]
fn synchronizing_two_folders() {
    use crate::compare::{differences, Options, State};
    let s = Sandbox::new();
    s.write("l/same.txt", "same");
    fs::create_dir_all(s.0.join("r")).unwrap();
    win::copy_file(&s.0.join("l/same.txt"), &s.0.join("r/same.txt"), &mut |_| true).unwrap();
    s.write("l/deep/new.txt", "from the left");
    s.write("r/deep/other.txt", "from the right");
    s.write("l/only/x.txt", "x");
    s.write("r/extra.txt", "extra");
    s.write("l/edit.txt", "newer");
    s.write("r/edit.txt", "older version");
    let past = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
    let edit = fs::File::options().write(true).open(s.0.join("r/edit.txt")).unwrap();
    edit.set_modified(past).unwrap();
    drop(edit);

    let o = Options {
        content: false,
        recursive: true,
    };
    let compare = |right: &str| {
        let (l, r) = (Loc::parse(&s.path("l")).unwrap(), Loc::parse(right).unwrap());
        differences(&l, &r, o, &AtomicBool::new(false), &mut |_| {}).unwrap()
    };
    let found = compare(&s.path("r"));
    let seen: Vec<_> = found.items.iter().map(|d| (d.relative.as_str(), d.state)).collect();
    assert_eq!(
        seen,
        [
            ("deep/new.txt", State::LeftOnly),
            ("deep/other.txt", State::RightOnly),
            ("edit.txt", State::NewerLeft),
            ("extra.txt", State::RightOnly),
            ("only", State::LeftOnly),
        ]
    );
    assert_eq!(found.same, 1);

    // Mirror left to right.
    let actions = |right: &str| -> Vec<SyncAction> {
        let seen = |e: &Entry| Seen {
            size: e.size,
            modified: e.modified,
        };
        compare(right)
            .items
            .iter()
            .map(|d| match (&d.left, &d.right) {
                (Some(l), r) => SyncAction::Copy {
                    source: l.path.clone(),
                    dir: d.right_dir.clone(),
                    name: l.name.clone(),
                    target: r.as_ref().map(seen),
                },
                (None, Some(r)) => SyncAction::Delete {
                    path: r.path.clone(),
                    seen: seen(r),
                    permanent: true,
                },
                _ => unreachable!(),
            })
            .collect()
    };
    let mut ui = TestUi {
        answer: Action::Cancel,
        asked: 0,
    };
    let approved = actions(&s.path("r"));
    // Someone changes a file between the comparison and the synchronization.
    s.write("r/extra.txt", "changed at the last moment");
    let o = sync(7, &approved, &mut ui, Default::default());
    assert_eq!((o.errors.len(), ui.asked), (1, 0), "{:?}", o.errors);
    assert_eq!(s.read("r/extra.txt"), "changed at the last moment");
    assert_eq!(s.read("r/edit.txt"), "newer");
    assert_eq!(s.read("r/only/x.txt"), "x");
    assert!(s.exists("r/deep/new.txt") && !s.exists("r/deep/other.txt"));
    assert!(sync(8, &actions(&s.path("r")), &mut ui, Default::default()).errors.is_empty());
    assert!(compare(&s.path("r")).items.is_empty());

    // The same against a ZIP.
    make_dir(&s.zip("p.zip", ""), "old").unwrap();
    let o = sync(9, &actions(&s.zip("p.zip", "")), &mut ui, Default::default());
    assert!(o.errors.is_empty(), "{:?}", o.errors);
    assert!(compare(&s.zip("p.zip", "")).items.is_empty());
}

#[test]
fn other_archives_are_extracted_like_a_copy() {
    let s = Sandbox::new();
    tree(&s);
    for name in ["p.tar.gz", "p.7z"] {
        let made = Command::new(r"C:\Windows\System32\tar.exe")
            .args(["-a", "-cf", &s.path(name), "-C", &s.path("src"), "a.txt", "sub"])
            .status()
            .unwrap();
        assert!(made.success());
        let _ = fs::remove_dir_all(s.0.join("out"));
        s.write("out/a.txt", "keep me");
        let mut ui = TestUi {
            answer: Action::Skip,
            asked: 0,
        };
        let o = unpack(10, &s.path(name), &s.path("out"), &mut ui, Default::default());
        assert!(o.errors.is_empty(), "{name}: {:?}", o.errors);
        assert_eq!((ui.asked, s.read("out/a.txt")), (1, "keep me".to_string()));
        assert_eq!(s.read("out/sub/b.txt"), "two");
        assert!(!s.leftovers());
    }
    s.write("bad.7z", "this is not an archive");
    let mut ui = TestUi {
        answer: Action::Skip,
        asked: 0,
    };
    let o = unpack(11, &s.path("bad.7z"), &s.path("out"), &mut ui, Default::default());
    assert!(o.errors.len() == 1 && !s.leftovers());
}

#[test]
fn missing_folders_are_created_on_the_way() {
    let s = Sandbox::new();
    ensure_dir(&s.path(r"a\b\c")).unwrap();
    ensure_dir(&s.path(r"a\b\c")).unwrap();
    assert!(s.exists("a/b/c"));
    s.write("file", "x");
    assert!(ensure_dir(&s.path(r"file\d")).is_err());
}

/// A network path to this same disk behaves as another drive.
#[test]
fn moving_to_another_drive_copies_and_then_deletes() {
    let s = Sandbox::new();
    let there = s.dir("there").replacen("C:", r"\\localhost\c$", 1);
    if fs::read_dir(&there).is_err() {
        return; // Administrative shares are not available here.
    }
    tree(&s);
    let (o, _) = run(&[s.path("src")], &there, true, Action::Skip);
    assert!(o.errors.is_empty(), "{:?}", o.errors);
    assert_eq!(s.read("there/src/sub/b.txt"), "two");
    assert!(!s.exists("src") && !s.leftovers());
}

#[test]
fn measuring_a_folder_does_not_follow_links() {
    let s = Sandbox::new();
    tree(&s);
    s.write("big/huge.bin", &"x".repeat(5000));
    junction(&s, r"src\door", "big");
    let measured = |cancelled| measure(&Loc::parse(&s.path("src")).unwrap(), &AtomicBool::new(cancelled));
    let m = measured(false);
    let expected = (s.read("src/a.txt").len() + s.read("src/sub/b.txt").len()) as u64;
    assert_eq!((m.size, m.files), (expected, 2));
    assert_eq!(measured(true), Measure::default());
}
