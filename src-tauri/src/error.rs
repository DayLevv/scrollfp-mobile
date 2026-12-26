use serde::Serialize;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum AppError {
    #[error("indeks feed di luar batas: {0}")]
    IndexOutOfRange(usize),
    #[allow(dead_code)]
    #[error("item tidak ditemukan: {0}")]
    ItemNotFound(String),
    #[error("gagal resolving URL video: {0}")]
    ResolveFailed(String),
    #[error("kesalahan HTTP prefetch: {0}")]
    Http(#[from] reqwest::Error),
    #[error("kesalahan player libmpv: {0}")]
    Player(String),
    #[error("kesalahan jendela/viewport: {0}")]
    Viewport(String),
    #[allow(dead_code)]
    #[error("kesalahan bridge extension: {0}")]
    Bridge(String),
}

impl Serialize for AppError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

pub type AppResult<T> = Result<T, AppError>;
