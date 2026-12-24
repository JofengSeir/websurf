/**
 * 渲染层实现到共享基座宿主端口的类型绑定与编译期兼容断言。
 *
 * 只含类型：ts-shared 不引用 RenderSession / BrushEntityVisibility；由这里把具体实现登记到
 * `RendererHostBindings`，并断言它们满足 base 实际使用的最小宿主端口，任何签名漂移都会在 tsc 报错。
 */
import type { BrushEntityVisibility } from './brush-entity-visibility.js';
import type { RenderSession } from './render-session.js';
import type {
  RendererBrushVisibilityHost,
  RendererSessionHost,
} from '../../ts-shared/app/renderer-host.js';

declare module '../../ts-shared/app/renderer-host.js' {
  interface RendererHostBindings {
    session: RenderSession;
    brushVisibility: BrushEntityVisibility;
  }
}

type Compatible<T extends true> = T;

/** RenderSession 必须满足共享基座的最小宿主端口（方法签名/参数/返回值不一致即 tsc 失败）。 */
export type RenderSessionHostCompatible = Compatible<RenderSession extends RendererSessionHost ? true : false>;

/** BrushEntityVisibility 必须满足共享基座的最小宿主端口。 */
export type BrushVisibilityHostCompatible = Compatible<BrushEntityVisibility extends RendererBrushVisibilityHost ? true : false>;
