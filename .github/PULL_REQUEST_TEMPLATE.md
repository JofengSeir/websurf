## 描述

简要说明本次改动的内容和动机。

## 关联 Issue

Fixes #(issue number)

## 改动类型

- [ ] Bug 修复
- [ ] 新功能
- [ ] 重构
- [ ] 文档

## 影响范围

- [ ] debug（`apps/debug`）
- [ ] game（`apps/game`）
- [ ] viewer（`apps/viewer`）
- [ ] 共享层（`src/`，请同时勾选实际受影响的工程）

涉及功能或设置时，说明 debug 复现模式与操作步骤、game / viewer 新增或收回的开放项、旧偏好或存点如何处理。

## 注释

- [ ] 涉及源码改动时，新增或修改的注释只描述当前契约、原因和影响面，通过 `npm run check:comments`（见 [AGENTS.md §3.2](../AGENTS.md#32-注释卫生)）

## 测试（按改动选择，注明结果和跳过项）

- [ ] TS / 配置 / 脚本通过 `npm run verify:fast` 或 `npm run verify:ts`，涉及打包边界时用后者
- [ ] Rust / 物理 / WASM 通过 `npm run verify:full`（含 `verify:rust` 的宿主单测和三端 API 检查）
- [ ] 已用 `npm run dev:check` 检查本地产物和端口
- [ ] 已在浏览器中验证相关入口和操作
- [ ] 分支为 `dev`（非直接提交 `main`），`.githooks/pre-commit` 机械检查通过

## 截图（可选）
