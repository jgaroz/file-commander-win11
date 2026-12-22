#[macro_use]
pub mod i18n;

pub mod commands;
pub mod compare;
pub mod console;
pub mod edits;
pub mod github;
pub mod model;
pub mod ops;
pub mod props;
pub mod remote;
pub mod search;
pub mod vfs;
pub mod viewer;
pub mod win;
pub mod zipfs;

pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            commands::list_dir,
            commands::describe,
            commands::resolve,
            commands::drives,
            commands::places,
            commands::start_job,
            commands::answer_conflict,
            commands::cancel_job,
            commands::make_dir,
            commands::new_file,
            commands::rename_item,
            commands::rename_many,
            commands::ensure_dir,
            commands::exists,
            commands::measure,
            commands::folder_stamp,
            commands::details,
            commands::set_attributes,
            commands::checksums,
            commands::view_file,
            commands::save_file,
            commands::open_file,
            commands::changed_copies,
            commands::save_copy,
            commands::ignore_copy,
            commands::start_search,
            commands::compare_dirs,
            commands::find_differences,
            commands::clipboard_text,
            commands::clipboard_set,
            commands::clipboard_get,
            commands::run_command,
            commands::kill_command,
            commands::open_terminal,
            commands::connect,
            commands::disconnect,
            commands::exit_app,
            commands::set_language,
            commands::github_status,
            commands::github_connect,
            commands::github_disconnect,
            commands::refresh_location,
        ])
        .build(tauri::generate_context!())
        .expect("Commander could not start")
        .run(|_, event| match event {
            tauri::RunEvent::Ready => {
                std::thread::spawn(edits::clean);
            }
            tauri::RunEvent::Exit => console::kill_all(),
            _ => {}
        });
}
