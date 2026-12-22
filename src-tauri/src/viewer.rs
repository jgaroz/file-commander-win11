//! Data for the viewer (F3) and the editor (F4).

use crate::model::*;
use crate::search::decode_text;
use crate::vfs;
use base64::Engine;
use serde::Serialize;
use std::io::{self, Read, Write};

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct View {
    /// "text", "image", "pdf" or "binary".
    pub kind: &'static str,
    pub name: String,
    pub size: u64,
    pub text: String,
    pub encoding: &'static str,
    pub crlf: bool,
    pub data: String,
    pub mime: &'static str,
    pub truncated: bool,
    pub editable: bool,
    /// The version that was read, to notice changes made by others.
    pub stamp: String,
    /// Both kinds of line endings: saving leaves only one.
    pub mixed: bool,
}

/// Identifies a version of a file without reading it.
pub fn version(e: &Entry) -> String {
    format!("{}-{}", e.size, e.modified)
}

fn mixed_endings(text: &str) -> bool {
    let pairs = text.matches("\r\n").count();
    pairs > 0 && text.matches('\n').count() > pairs || text.matches('\r').count() > pairs
}

const TEXT_LIMIT: u64 = 3 * 1024 * 1024;
const MEDIA_LIMIT: u64 = 30 * 1024 * 1024;
const HEX_LIMIT: usize = 32 * 1024;

struct Head(Vec<u8>, usize);

impl Write for Head {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let room = self.1.saturating_sub(self.0.len());
        self.0.extend_from_slice(&buf[..buf.len().min(room)]);
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn media_type(name: &str) -> Option<&'static str> {
    let ext = name.rsplit_once('.')?.1.to_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        _ => return None,
    })
}

pub fn view(uri: &str) -> Res<View> {
    let loc = Loc::parse(uri)?;
    let entry = vfs::stat(&loc)?.ok_or_else(|| tr!("The file no longer exists", "El archivo ya no existe"))?;
    if entry.is_dir {
        return Err(tr!("It is a folder", "Es una carpeta"));
    }
    let mime = media_type(&entry.name);
    let limit = if mime.is_some() { MEDIA_LIMIT } else { TEXT_LIMIT };
    let data = if let Loc::Local(p) = &loc {
        let mut data = Vec::new();
        std::fs::File::open(p)
            .and_then(|f| f.take(limit + 1).read_to_end(&mut data))
            .ctx(tr!("Cannot read", "No se puede leer"))?;
        data
    } else {
        // Aborting a download midway breaks the connection: discard the rest.
        if entry.size > MEDIA_LIMIT {
            return Err(tr!(
                "Too large to view here: copy it to your disk first",
                "Demasiado grande para verlo aquí: cópialo primero a tu disco"
            ));
        }
        let mut head = Head(Vec::new(), limit as usize + 1);
        vfs::read_to(&loc, &mut head)?;
        head.0
    };
    let truncated = data.len() as u64 > limit;
    let data = &data[..data.len().min(limit as usize)];
    let mut view = View {
        name: entry.name.clone(),
        size: entry.size,
        stamp: version(&entry),
        truncated,
        ..Default::default()
    };
    let b64 = |d: &[u8]| base64::engine::general_purpose::STANDARD.encode(d);
    if let Some(mime) = mime.filter(|_| !truncated) {
        view.kind = if mime == "application/pdf" { "pdf" } else { "image" };
        view.mime = mime;
        view.data = b64(data);
        // SVG files can also be edited as text.
        if mime == "image/svg+xml" {
            let (text, encoding, bad) = decode_text(data);
            view.editable = !bad;
            view.crlf = text.contains("\r\n");
            view.mixed = mixed_endings(&text);
            view.text = text;
            view.encoding = encoding;
        }
        return Ok(view);
    }
    let utf16 = data.starts_with(&[0xFF, 0xFE]) || data.starts_with(&[0xFE, 0xFF]);
    if !utf16 && data.iter().take(8192).any(|&b| b == 0) {
        view.kind = "binary";
        view.truncated = data.len() > HEX_LIMIT || truncated;
        view.data = b64(&data[..data.len().min(HEX_LIMIT)]);
        return Ok(view);
    }
    let (text, encoding, bad) = decode_text(data);
    view.kind = "text";
    view.editable = !truncated && !bad;
    view.crlf = text.contains("\r\n");
    view.mixed = mixed_endings(&text);
    view.text = text;
    view.encoding = encoding;
    Ok(view)
}

pub fn encode(text: &str, encoding: &str, crlf: bool) -> Res<Vec<u8>> {
    let mut text = text.replace("\r\n", "\n");
    if crlf {
        text = text.replace('\n', "\r\n");
    }
    let utf16 = |le: bool| {
        let mut out = if le { vec![0xFF, 0xFE] } else { vec![0xFE, 0xFF] };
        for u in text.encode_utf16() {
            out.extend(if le { u.to_le_bytes() } else { u.to_be_bytes() });
        }
        out
    };
    Ok(match encoding {
        "utf-8-bom" => [&[0xEF, 0xBB, 0xBF][..], text.as_bytes()].concat(),
        "utf-16le" => utf16(true),
        "utf-16be" => utf16(false),
        "windows-1252" => {
            let (bytes, _, unmappable) = encoding_rs::WINDOWS_1252.encode(&text);
            if unmappable {
                return Err(tr!(
                    "Some characters do not exist in Windows-1252: save as UTF-8",
                    "Hay caracteres que no existen en Windows-1252: guarda como UTF-8"
                ));
            }
            bytes.into_owned()
        }
        _ => text.into_bytes(),
    })
}
