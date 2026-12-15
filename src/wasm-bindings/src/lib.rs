//! WebSurf wasm-bindings：三端共享 wasm-bindgen 导出层（单一 crate，按 features 划分导出面）。
//!
//! 本 crate 是三端共享绑定的唯一实现源，可直接修改（feature 分组见 `Cargo.toml`）。

#[cfg(feature = "core")]
mod texture;
#[cfg(feature = "core")]
pub use texture::*;

#[cfg(feature = "core")]
mod bsp;
#[cfg(feature = "core")]
pub use bsp::*;

#[cfg(feature = "phys")]
pub mod phys;
#[cfg(feature = "phys")]
pub use phys::*;
