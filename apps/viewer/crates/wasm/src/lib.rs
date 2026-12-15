//! viewer 工程的 WASM 包装层：导出实现由共享 crate `websurf-wasm-bindings` 提供
//! （feature：core / viewer-export）。
//!
//! 本文件只做 re-export；pkg basename 由本 crate 包名 `websurf-viewer-wasm` 决定。
//! 实现与 feature 分组见 `src/wasm-bindings/src/`（三端唯一实现源）。

pub use websurf_wasm_bindings::*;
