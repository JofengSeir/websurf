/** 三端渲染面板的唯一控件规格表。 */
import type { LightmapStage } from '../shader/lightmap-shader.js';

/** 三端标识（与 `render-prefs.ts` 的作用域一致）。 */
export type RenderPanelApp = 'debug' | 'viewer' | 'game';

/** 生效方式：即时 / 需刷新页面 / 需重新加载地图。 */
export type RenderPanelApply = 'live' | 'reload' | 'rebuild';

/** 控件类型。 */
export type RenderPanelKind = 'slider' | 'toggle' | 'select' | 'text' | 'tags';

/** 面板分组（顺序即渲染顺序）。 */
export const RENDER_PANEL_GROUPS = ['光照', '后处理', '材质与法线', '剔除与相机', '雾', '排查·光照', '排查·材质'] as const;
export type RenderPanelGroup = (typeof RENDER_PANEL_GROUPS)[number];

export interface RenderPanelItem {
  /** 稳定 id（DOM 元素 id 后缀；同一端内唯一）。 */
  id: string;
  label: string;
  /** 悬停提示：说清这项在改什么、什么代价。 */
  title: string;
  group: RenderPanelGroup;
  kind: RenderPanelKind;
  /** slider 用：量程与步进。 */
  min?: number;
  max?: number;
  step?: number;
  /** select 用。 */
  options?: readonly { value: string; label: string }[];
  /** 落到渲染档的路径（`lighting.exposure` / `extras.lightFloor` …）；与 `global` 二选一。 */
  pref?: string;
  /** 落到 globalThis 的键（`__vbspLightFloor` …）；不落档。 */
  global?: string;
  apply: RenderPanelApply;
  /** 读数单位后缀（debug/game 落在读数位、viewer 跟在数字框后）；无单位留空。 */
  unit?: string;
  /** 额外说明（UI 上以小字显示；例如「debug 需重新加载地图」）。 */
  note?: string;
}

/** 排查开关组的统一说明。 */
const SWITCH_NOTE = '已随 debug 本端档保存（刷新后仍是这个值）；材质编译时读取 ⇒ 改完需重新加载地图';

export const RENDER_PANEL_SPEC = [
  // 光照
  {
    id: 'mode',
    label: '光照模式',
    title: '预烘焙 = 每像素采 lightmap + 逐顶点/ambient cube 烘焙光照；纯纹理 = 只上漫反射贴图（每帧开销最小）',
    group: '光照',
    kind: 'select',
    options: [
      { value: 'baked', label: '预烘焙' },
      { value: 'texture', label: '纯纹理' },
    ],
    pref: 'lighting.mode',
    apply: 'live',
  },
  {
    id: 'exposure',
    label: '亮度（曝光）',
    title: '整体曝光（所有材质共享的 uniform），面板改动即时生效',
    group: '光照',
    kind: 'slider',
    min: 0.02,
    max: 40,
    step: 0.01,
    pref: 'lighting.exposure',
    apply: 'live',
  },
  {
    id: 'lightGamma',
    label: '暗部提升（γ）',
    title: '光照项 gamma（shadow-lift）：1 = 不修正；>1 抬高暗部（与早期 (0,1] 语义相反）',
    group: '光照',
    kind: 'slider',
    min: 0.1,
    max: 8,
    step: 0.01,
    pref: 'lighting.lightGamma',
    apply: 'live',
  },
  {
    id: 'ambientScale',
    label: '模型光照',
    title: 'prop 第 2 级（leaf ambient cube）的亮度倍率；0 = 关掉这一级（模型会明显变暗）',
    group: '光照',
    kind: 'slider',
    min: 0,
    max: 10,
    step: 0.01,
    pref: 'lighting.ambientScale',
    apply: 'live',
  },
  {
    id: 'lightFloor',
    label: '暗部下限',
    title: '光照下限（0 = 关闭）：把「全黑面」抬到该下限，避免纯黑',
    group: '光照',
    kind: 'slider',
    min: 0,
    max: 2,
    step: 0.01,
    pref: 'extras.lightFloor',
    apply: 'live',
  },
  {
    id: 'propCubeGain',
    label: 'cube 增益',
    title: '第 2 级 ambient cube 的数据侧增益（WorldLights 生效路径默认 1.0；无 WorldLights 的 raw fallback 2.44）',
    group: '光照',
    kind: 'slider',
    min: 0,
    max: 16,
    step: 0.01,
    pref: 'extras.propCubeGain',
    apply: 'rebuild',
    note: '需重新加载地图',
  },
  // 后处理（仅 debug 开放，全部实时生效）
  {
    id: 'postFxEnabled',
    label: '电影后处理',
    title: '开启或关闭 CinematicPostFx 全链路后处理管线（关闭后直出原始线性/γ2.2 画面）',
    group: '后处理',
    kind: 'toggle',
    pref: 'postFx.enabled',
    apply: 'live',
  },
  {
    id: 'postFxAutoExposure',
    label: '自动曝光',
    title: '按整帧平均亮度动态调整曝光倍率；关闭后曝光直通 1.0×',
    group: '后处理',
    kind: 'toggle',
    pref: 'postFx.autoExposure',
    apply: 'live',
  },
  {
    id: 'postFxKeyValue',
    label: '曝光目标亮度',
    title: '自动曝光目标中灰亮度键值（默认 0.18）；越大画面越亮',
    group: '后处理',
    kind: 'slider',
    min: 0.02,
    max: 0.8,
    step: 0.01,
    pref: 'postFx.keyValue',
    apply: 'live',
  },
  {
    id: 'postFxColorCorrection',
    label: '地图调色 LUT',
    title: '启用或关闭地图内置 color_correction 32³ 调色滤镜（如 white_balance2.raw）',
    group: '后处理',
    kind: 'toggle',
    pref: 'postFx.colorCorrection',
    apply: 'live',
  },
  {
    id: 'postFxBloomGain',
    label: '泛光强度',
    title: '全场景 HDR 泛光倍率（默认 1.0×，叠加在地图 SetBloomScale 上；0 = 关闭泛光）',
    group: '后处理',
    kind: 'slider',
    min: 0,
    max: 4,
    step: 0.05,
    unit: '×',
    pref: 'postFx.bloomGain',
    apply: 'live',
  },
  {
    id: 'postFxSsao',
    label: 'SSAO 接触阴影',
    title: '屏幕空间环境光遮蔽强度（默认 0，贴近 CS:S 原生观感）',
    group: '后处理',
    kind: 'slider',
    min: 0,
    max: 1,
    step: 0.02,
    pref: 'postFx.ssao',
    apply: 'live',
  },
  {
    id: 'postFxVignette',
    label: '暗角强度',
    title: '屏幕边缘光学暗角强度（默认 0，贴近 CS:S 原生观感）',
    group: '后处理',
    kind: 'slider',
    min: 0,
    max: 1,
    step: 0.02,
    pref: 'postFx.vignette',
    apply: 'live',
  },
  {
    id: 'postFxGodRays',
    label: '丁达尔光柱',
    title: '太阳透光光柱强度（仅含 env_sun 的地图生效）',
    group: '后处理',
    kind: 'slider',
    min: 0,
    max: 1.5,
    step: 0.05,
    pref: 'postFx.godRays',
    apply: 'live',
  },
  {
    id: 'postFxMie',
    label: '米氏散射',
    title: '太阳前向大气散射强度（仅含 env_sun 的地图生效）',
    group: '后处理',
    kind: 'slider',
    min: 0,
    max: 0.5,
    step: 0.01,
    pref: 'postFx.mie',
    apply: 'live',
  },
  {
    id: 'postFxAgx',
    label: '高光滚降 (AgX)',
    title: '开启或关闭 AgX 风格高光压缩与退饱和（> 0.80 线性亮度生效）',
    group: '后处理',
    kind: 'toggle',
    pref: 'postFx.agx',
    apply: 'live',
  },
  // 材质与法线
  {
    id: 'textureQuality',
    label: '画质档',
    title: 'original = 原图；mini = mosaic 低清图集（省显存与带宽，观感下降）',
    group: '材质与法线',
    kind: 'select',
    options: [
      { value: 'original', label: '原图' },
      { value: 'mini', label: '低清（mosaic）' },
    ],
    pref: 'textureQuality',
    apply: 'live',
  },
  {
    id: 'bumpStrength',
    label: '法线强度',
    title: '法线贴图的扰动强度（默认 0.35）；调大凹凸更明显、反射更散',
    group: '材质与法线',
    kind: 'slider',
    min: 0,
    max: 4,
    step: 0.01,
    pref: 'extras.bumpStrength',
    apply: 'rebuild',
    note: '需重新加载地图',
  },
  {
    id: 'bumpDetail',
    label: '法线细节',
    title: '细节通道强度（默认 0.6；0 = 关掉细节通道，只留反射扰动）',
    group: '材质与法线',
    kind: 'slider',
    min: 0,
    max: 3,
    step: 0.01,
    pref: 'extras.bumpDetail',
    apply: 'rebuild',
    note: '需重新加载地图',
  },
  // 剔除与相机
  {
    id: 'cullDistance',
    label: '渲染距离',
    title: '0 = 根据 PVS 和地图大小自动设置；单位 ≈ 1 英寸。超出的空间块不渲染',
    group: '剔除与相机',
    kind: 'slider',
    min: 0,
    max: 200000,
    step: 100,
    pref: 'culling.distance',
    unit: 'HU',
    apply: 'live',
  },
  {
    id: 'pvs',
    label: 'PVS 剔除',
    title: '按可见性表剔除空间块（省 draw call，可能看到弹出）',
    group: '剔除与相机',
    kind: 'toggle',
    pref: 'culling.pvs',
    apply: 'live',
  },
  {
    id: 'pvsCullAll',
    label: 'PVS 全剔除（排查）',
    title: '诊断用：强制所有 PVS cluster 不可见，仅留下未被 PVS 剔除的残留物件（不落档，刷新复位）',
    group: '剔除与相机',
    kind: 'toggle',
    global: '__vbspPvsCullAll',
    apply: 'live',
  },
  {
    id: 'fov',
    label: '视野 (FOV)',
    title: '整体视野角度：水平视野 (hFOV) 与垂直视野 (vFOV) 按当前画布比例联动缩放，修改任意一项即可整体调整。默认 vFOV 73.74° = 起源 fov_desired 90°（4:3 水平 90° / 16:9 水平 106.26°）',
    group: '剔除与相机',
    kind: 'slider',
    min: 20,
    max: 150,
    step: 0.01,
    pref: 'camera.fov',
    unit: '°',
    apply: 'live',
  },
  {
    id: 'nearPlaneScale',
    label: '近裁面缩放',
    title: '自动近裁面（maxDim/1000）的缩放系数：调小可减轻近处穿插，调大更省深度精度',
    group: '剔除与相机',
    kind: 'slider',
    min: 0.02,
    max: 8,
    step: 0.01,
    pref: 'extras.nearPlaneScale',
    unit: '×',
    apply: 'live',
  },
  // 雾
  {
    id: 'fogMaxDensity',
    label: '雾最大密度',
    title: '地图线性雾的密度上限（0 = 不限制，按实体值）',
    group: '雾',
    kind: 'slider',
    min: 0,
    max: 1,
    step: 0.01,
    pref: 'extras.fogMaxDensity',
    apply: 'live',
  },
  {
    id: 'fogScale',
    label: '雾浓度',
    title: '雾浓度倍率：1 = 地图原样；>1 更浓（雾更早合上）；<1 更淡。改完即时生效，不用重载地图',
    group: '雾',
    kind: 'slider',
    min: 0.1,
    max: 4,
    step: 0.05,
    pref: 'extras.fogScale',
    apply: 'live',
  },
  {
    id: 'presentAntialias',
    label: '硬件抗锯齿 (AA)',
    title: 'WebGL 默认帧缓冲 MSAA（默认关闭以保持最低帧耗）',
    group: '材质与法线',
    kind: 'toggle',
    pref: 'present.antialias',
    apply: 'reload',
    note: '需刷新页面生效',
  },
  // debug 排查项
  {
    id: 'swLightmapStage',
    label: '光照阶段对照',
    title: '强制光照注入的某个阶段（auto = 正常路径）',
    group: '排查·光照',
    kind: 'select',
    options: (
      [
        ['auto', 'auto（正常）'],
        ['off', '关闭注入'],
        ['broken', '故意打破（负控）'],
        ['native', '原生 lightMap'],
        ['channel0', '通道 0'],
        ['channel1', '通道 1'],
        ['noinject', '不注入'],
      ] as readonly [LightmapStage, string][]
    ).map(([value, label]) => ({ value, label })),
    pref: 'debug.lightmapStage',
    apply: 'reload',
    note: SWITCH_NOTE,
  },
  {
    id: 'swOutputGamma22',
    label: '输出端 γ2.2',
    title: '关掉 = 保留 three 的分段 sRGB（A/B 用）',
    group: '排查·光照',
    kind: 'toggle',
    pref: 'debug.outputGamma22',
    apply: 'reload',
    note: SWITCH_NOTE,
  },
  {
    id: 'swVertexLightingOff',
    label: '关第 1 级顶点光照',
    title: '所有 prop 改走第 2 级 ambient cube、忽略 sp_<i>.vhv（单变量对照）',
    group: '排查·光照',
    kind: 'toggle',
    pref: 'debug.vertexLightingOff',
    apply: 'rebuild',
    note: SWITCH_NOTE,
  },
  {
    id: 'swBumpOff',
    label: '关法线注入',
    title: '不注入法线扰动（A/B 用）',
    group: '排查·材质',
    kind: 'toggle',
    pref: 'debug.bumpOff',
    apply: 'reload',
    note: SWITCH_NOTE,
  },
  {
    id: 'swWorldTransitionOff',
    label: '关世界过渡',
    title: '不注入世界过渡（$basetexture2）着色器',
    group: '排查·材质',
    kind: 'toggle',
    pref: 'debug.worldTransitionOff',
    apply: 'reload',
    note: SWITCH_NOTE,
  },
  {
    id: 'swEnvMapAll',
    label: '强制全部反射',
    title: '给所有材质加 $envmap 反射（排查反射路径用）',
    group: '排查·材质',
    kind: 'toggle',
    pref: 'debug.envMapAll',
    apply: 'reload',
    note: SWITCH_NOTE,
  },
  {
    id: 'lightView',
    label: '光照分量',
    title: '单独检查贴图原色或烘焙光照',
    group: '排查·光照',
    kind: 'select',
    options: [
      { value: 'normal', label: '正常显示' },
      { value: 'albedo', label: '只看贴图原色' },
      { value: 'lightmap', label: '只看光照图' },
    ],
    pref: 'debug.lightView',
    apply: 'reload',
    note: SWITCH_NOTE,
  },
  {
    id: 'swDebugTexLinear',
    label: '贴图按线性读',
    title: '把 albedo 贴图当线性数据（排查双重 sRGB 解码造成的暗部压低）',
    group: '排查·材质',
    kind: 'toggle',
    pref: 'debug.texLinear',
    apply: 'reload',
    note: SWITCH_NOTE,
  },
  {
    id: 'swFullbrightNames',
    label: '全亮材质名',
    title: '这些材质走无光照路径（排查用）：加一个名字回车即成一枚标签，点标签上的 × 移除',
    group: '排查·材质',
    kind: 'tags',
    pref: 'debug.fullbrightNames',
    apply: 'reload',
    note: SWITCH_NOTE,
  },
] as const satisfies readonly RenderPanelItem[];

export type RenderId = typeof RENDER_PANEL_SPEC[number]['id'];

// 产品逐项选用。新增规格自动进入 debug，手写入口只影响控件生成。
export const PRODUCT_RENDER: Record<'game' | 'viewer', readonly RenderId[]> = {
  game: ['fov', 'exposure', 'textureQuality', 'lightGamma', 'ambientScale', 'presentAntialias'],
  viewer: ['fov', 'exposure', 'textureQuality', 'mode'],
};
export const MANUAL_RENDER: Record<RenderPanelApp, Partial<Record<RenderId, string>>> = {
  debug: { mode: 'lightingMode', textureQuality: 'textureQuality', cullDistance: 'cullDistance' },
  game: {},
  viewer: {},
};

export function renderItemsFor(app: RenderPanelApp): readonly RenderPanelItem[] {
  return RENDER_PANEL_SPEC.filter(item => app === 'debug' || PRODUCT_RENDER[app].includes(item.id));
}

export function panelItemsFor(app: RenderPanelApp): readonly RenderPanelItem[] {
  return renderItemsFor(app).filter(item => !Object.hasOwn(MANUAL_RENDER[app], item.id));
}

export function panelGroupsFor(app: RenderPanelApp): readonly RenderPanelGroup[] {
  const items = panelItemsFor(app);
  return RENDER_PANEL_GROUPS.filter(g => items.some(item => item.group === g));
}
