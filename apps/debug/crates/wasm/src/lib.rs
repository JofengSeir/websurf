//! debug 工程的 WASM 包装层：导出实现由共享 crate `websurf-wasm-bindings` 提供
//! （feature：core / phys / glb / debug-tools）。
//!
//! 本文件只做 re-export；`apps/debug/package.json` 的 `wasm-pack --out-name websurf_wasm`
//! 把产物名固定为 websurf_wasm.*，crate 包名 `websurf-debug-wasm` 不决定产物名。
//! 实现与 feature 分组见 `src/wasm-bindings/src/`（三端唯一实现源）。

pub use websurf_wasm_bindings::*;
