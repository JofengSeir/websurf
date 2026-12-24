# WebSurf 文档索引

这里只列随仓库发布的文档。本机未入库的历史方案、排障交接和 `.tmp` 证据不在本索引中，fresh clone 不依赖它们。

## 当前文档（current）

| 文档 | 用途 |
|---|---|
| [渲染归属与同机位对照](render-parity.md) | 三端渲染共享边界、静态检查与同机位看图方法 |
| [WebSurf 架构索引](architecture.md) | Cargo/npm 工作区、地图数据流、渲染与物理主链路 |
| [多 Agent 工作流](agent-workflow.md) | 角色、卡片状态、派单/交接最小包与唯一卡片模板 |

## 仓库级入口

- [README](../README.md)：产品入口、基本操作与从源码启动。
- [贡献指南](../CONTRIBUTING.md)：复现反馈、构建排查、偏好兼容和提交前验证。
- [AGENTS](../AGENTS.md)：Agent 工程规则、分层红线、三端归属与验证门禁。

## 历史设计（archived-design，非当前任务清单）

| 文档 | 保留理由 |
|---|---|
| [三端功能与设置裁剪原始方案](archive/app-capability-plan.md) | 追溯三端白名单与 debug 复现模式的设计动机；其中数量与分批任务属于旧方案 |

> 当前行为始终以源码、调用点和测试为准；历史方案中的“建议”“本轮”“P0/P1”不得直接转化为新任务。
