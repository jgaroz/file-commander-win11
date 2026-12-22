//! Language of the messages produced by the engine.
//!
//! The interface chooses the language (`set_language`); every user-facing string
//! in Rust is written with `tr!`, which keeps both translations side by side.

use std::sync::atomic::{AtomicBool, Ordering};

static SPANISH: AtomicBool = AtomicBool::new(false);

/// `"es"` selects Spanish; any other code selects English.
pub fn set_language(code: &str) {
    SPANISH.store(code == "es", Ordering::Relaxed);
}

pub fn spanish() -> bool {
    SPANISH.load(Ordering::Relaxed)
}

/// `tr!("English text {}", "Texto en español {}", value)` returns a `String`.
macro_rules! tr {
    ($en:literal, $es:literal $(, $arg:expr)* $(,)?) => {
        if $crate::i18n::spanish() {
            format!($es $(, $arg)*)
        } else {
            format!($en $(, $arg)*)
        }
    };
}

#[cfg(test)]
mod tests {
    #[test]
    fn switches_language_without_touching_arguments() {
        // Names that look like Spanish words or placeholders must pass through unchanged.
        let name = "Carpeta {x}";
        super::set_language("es");
        assert_eq!(tr!("Already exists: {name}", "Ya existe: {name}"), "Ya existe: Carpeta {x}");
        super::set_language("en");
        assert_eq!(
            tr!("Already exists: {}", "Ya existe: {}", name),
            "Already exists: Carpeta {x}"
        );
    }
}
