/** 水面 GLSL 注入片段（从 ../water.ts 拆出，纯字符串常量，零副作用）。 */

/** 顶点着色器头部：纹理矩阵 uniform + 自定义 varying（不用 three 的 vViewPosition/vNormal）。 */
export const WATER_VERTEX_HEADER =
  'uniform mat4 vbspWaterTextureMatrix;\n' +
  'varying vec3 vbspWaterN;\nvarying vec3 vbspWaterV;\nvarying float vbspWaterDist;\nvarying vec4 vbspWaterMirrorUv;\nvarying vec3 vbspWaterWorld;\n';

/** 顶点着色器 project_vertex 锚点后的注入（世界坐标/法线/视线/视距/镜像 UV）。 */
        export const WATER_VERTEX_PROJECT = [
          '#include <project_vertex>',
          '	vec4 vbspWaterWorld4 = modelMatrix * vec4( transformed, 1.0 );',
          '	vbspWaterWorld = vbspWaterWorld4.xyz;',
          '	vbspWaterN = normalMatrix * normal;',
          '	vbspWaterV = - mvPosition.xyz;',
          '	vbspWaterDist = length( mvPosition.xyz );',
          // 镜像 UV：纹理矩阵不含 modelMatrix（共享一张 RT）⇒ 这里自己乘世界矩阵
          '	vbspWaterMirrorUv = vbspWaterTextureMatrix * vbspWaterWorld4;',
        ].join('\n');

/** 片元 uniform 与辅助函数（vbspFrameUv 等），接在 `#include <common>` 之后。 */
    export const WATER_RIPPLE_BLOCK = [
      'uniform float vbspWaterTime;',
      'uniform float vbspWaterWave;',
      'uniform vec3 vbspWaterFog;',
      'uniform sampler2D vbspWaterMirror;',
      'uniform mat4 vbspWaterTextureMatrix;',
      'uniform float vbspWaterReflOn;',
      'uniform float vbspWaterDistort;',
      'uniform vec3 vbspWaterReflTint;',
      'uniform float vbspWaterReflStrength;',
      'uniform float vbspWaterDepthGate;',
      'uniform float vbspWaterAlphaFloor;',
      'uniform float vbspWaterAlphaCap;',
      'uniform float vbspWaterRtDecode;',
      'uniform vec3 vbspWaterBaseColor;',
      'uniform float vbspWaterTintStrength;',
      'uniform vec3 vbspWaterScatter;',
      'uniform sampler2D vbspWaterSceneDist;',
      'uniform float vbspWaterDepthRange;',
      // ① 折射深度附件：跳过第二趟整场景 depth pass，直接用 color RT 的深度。
      'uniform sampler2D vbspWaterDepthTex;',
      'uniform float vbspWaterDepthTexOn;',
      'uniform float vbspWaterUseDepthPass;',
      'uniform float vbspWaterFogMax;',
      'uniform float vbspWaterFogCurve;',
      'uniform float vbspWaterFogFloor;',
      'uniform float vbspWaterShoreWidth;',
      'uniform float vbspWaterShoreRefl;',
      'uniform float vbspWaterContentMax;',
      'uniform float vbspWaterNearAlpha;',
      'uniform float vbspWaterFarAlpha;',
      // ⚠️ 这两行曾经漏了 `uniform`（写成裸的 `vec2 vbspWaterScroll1;`）⇒ 它们成了**恒为 0 的
      // 全局变量**，GLSL 照样编译通过，只是 `scroll * time` 永远是 0 ⇒ 水面完全静止
      // （实测 `__vbspWaterTime=0` 与 `=100` 逐字节相同）。加 uniform 时务必别漏关键字。
      'uniform vec2 vbspWaterScroll1;',
      'uniform vec2 vbspWaterScroll2;',
      'uniform float vbspWaterRippleScale;',
      'uniform vec2 vbspWaterBumpScale;',
      'uniform float vbspWaterBumpRotate;',
      'uniform sampler2D vbspWaterDudv;',
      'uniform float vbspWaterFrameA;',
      'uniform float vbspWaterFrameB;',
      'uniform float vbspWaterFrameInv;',
      'uniform float vbspWaterFrameMix;',
      // 0 = 帧动画关闭（`__vbspWaterFrameRate` 缺省 0）：GLSL 只采 A 帧，跳过 3 次 B 帧采样。
      'uniform float vbspWaterFrameOn;',
      'uniform float vbspWaterDudvOn;',
      // 屏幕空间折射（源 `_rt_WaterRefraction` 的对应实现）
      'uniform sampler2D vbspWaterRefr;',
      'uniform float vbspWaterRefrOn;',
      'uniform vec2 vbspWaterScreen;',
      'uniform mat4 vbspWaterProjInv;',
      'uniform vec3 vbspWaterRefractTint;',
      'uniform float vbspWaterRefractAmt;',
      'uniform float vbspWaterDepthScale;',
      'uniform vec4 vbspWaterPlanesA;',
      'uniform vec4 vbspWaterPlanesB;',
      'uniform float vbspWaterPlaneCount;',
      'uniform float vbspWaterPatchDepth;',
      'uniform float vbspWaterUsePatchDepth;',
      'uniform float vbspWaterDefaultDepth;',
      'uniform float vbspWaterShadeStrength;',
      'uniform float vbspWaterDebugDepth;',
      'uniform float vbspWaterCanary;',
      // v2 结构优先五规则（R1 雾罩封顶走 FogMax 缺省分流，无新 uniform）
      'uniform float vbspWaterLift;',
      'uniform float vbspWaterGrazAtt;',
      'uniform float vbspWaterReflCap;',
      'uniform vec3 vbspWaterBeneathFog;',
      'uniform float vbspWaterVoidMode;',
      'uniform float vbspWaterDeepV;',
      'uniform float vbspWaterContentLift;',
      'uniform float vbspWaterR5On;',
      'uniform float vbspWaterSurfaceVeil;',
      // 图集行坐标：先 `fract`（世界 UV 是要平铺的，会到几十的整数倍；不平铺就会取到图集里别的帧/别的行 ⇒ 水面出现方格、抖动成乱纹、"定格"，owner 报的方格就是这个），再把局部 v 压到 1/frames 并抬到第 frame 行。
      'vec2 vbspFrameUv( vec2 uv, float frame ) { vec2 t = fract( uv ); return vec2( t.x, t.y * vbspWaterFrameInv + frame ); }',
      'varying vec3 vbspWaterWorld;',
      'varying vec3 vbspWaterN;',
      'varying vec3 vbspWaterV;',
      'varying float vbspWaterDist;',
      'varying vec4 vbspWaterMirrorUv;',
    ].join('\n');

/** 涟漪/折射主体，接在 `#include <envmap_fragment>` 锚点处；与 envBlock 同作用域。 */
    export const WATER_RIPPLE_INJECT = [
      // 注意：不要加大括号包起来 —— 下面的反射块要复用这里的变量（同一作用域）。
      'vec2 vbspWaterDuv = vbspWaterWorld.xz * vbspWaterRippleScale;',
      // 主采样先过 `$bumptransform` 的 scale/rotate（SDK 的 `cBumpTexCoordTransform`）
      'vec2 vbspBase = vec2( vbspWaterDuv.x * vbspWaterBumpScale.x, vbspWaterDuv.y * vbspWaterBumpScale.y );',
      'if ( abs( vbspWaterBumpRotate ) > 0.0001 ) {',
      '	float cs = cos( vbspWaterBumpRotate ); float sn = sin( vbspWaterBumpRotate );',
      '	vbspBase = vec2( vbspBase.x * cs - vbspBase.y * sn, vbspBase.x * sn + vbspBase.y * cs );',
      '}',
      // 破除平铺重复（0 额外采样）：三层采用互质尺度（1.0 / 0.371 / 0.143）+ 无理数旋转角（0° / 37° / -61°）
      // + 反向慢速漂移，再以宽波 vbspN2 对中/细波做轻度域扭曲（Domain Warping），彻底打散轴对齐网格感。
      'vec2 vbspRot37 = vec2( vbspBase.x * 0.7986 - vbspBase.y * 0.6018, vbspBase.x * 0.6018 + vbspBase.y * 0.7986 );',
      'vec2 vbspRotN61 = vec2( vbspBase.x * 0.4848 + vbspBase.y * 0.8746, -vbspBase.x * 0.8746 + vbspBase.y * 0.4848 );',
      'vec2 vbspUv2 = vbspRotN61 * 0.143 + vbspWaterScroll2 * vbspWaterTime + vec2( 0.007, 0.013 ) * vbspWaterTime;',
      'vec2 vbspN2 = texture2D( vbspWaterDudv, vbspFrameUv( vbspUv2, vbspWaterFrameA ) ).rg;',
      'if ( vbspWaterFrameOn > 0.5 ) {',
      '	vbspN2 = mix( vbspN2, texture2D( vbspWaterDudv, vbspFrameUv( vbspUv2, vbspWaterFrameB ) ).rg, vbspWaterFrameMix );',
      '}',
      'vec2 vbspWarp = ( vbspN2 - 0.5 ) * 0.16;',
      'vec2 vbspUv0 = vbspBase + vec2( 0.017, -0.013 ) * vbspWaterTime + vbspWarp;',
      'vec2 vbspUv1 = vbspRot37 * 0.371 + vbspWaterScroll1 * vbspWaterTime + vec2( -0.011, 0.009 ) * vbspWaterTime + vbspWarp * 0.65;',
      // 帧动画关闭时（默认）：仍只采 A 帧 3 次；开启时才采 B 帧并插值（6 次采样）。
      'vec2 vbspN0 = texture2D( vbspWaterDudv, vbspFrameUv( vbspUv0, vbspWaterFrameA ) ).rg;',
      'vec2 vbspN1 = texture2D( vbspWaterDudv, vbspFrameUv( vbspUv1, vbspWaterFrameA ) ).rg;',
      'if ( vbspWaterFrameOn > 0.5 ) {',
      '	vbspN0 = mix( vbspN0, texture2D( vbspWaterDudv, vbspFrameUv( vbspUv0, vbspWaterFrameB ) ).rg, vbspWaterFrameMix );',
      '	vbspN1 = mix( vbspN1, texture2D( vbspWaterDudv, vbspFrameUv( vbspUv1, vbspWaterFrameB ) ).rg, vbspWaterFrameMix );',
      '}',
      // 远距抗平铺：远处自动压低高频细纹 vbspN0 权重、交给宽波 vbspN1/N2，消除大片水面的远景格子感与闪烁。
      'float vbspFineFade = 1.0 - smoothstep( 400.0, 2200.0, vbspWaterDist ) * 0.72;',
      'vec2 vbspNearMix = vbspN0 * 0.40 + vbspN1 * 0.35 + vbspN2 * 0.25;',
      'vec2 vbspFarMix = vbspN1 * 0.52 + vbspN2 * 0.48;',
      'vec2 vbspSlope = ( mix( vbspFarMix, vbspNearMix, vbspFineFade ) - 0.5 ) * 2.0 * vbspWaterDudvOn;',
      // 波纹的法线着色：把失真场当高度场求的坡度当法线，打一盏固定方向光（漫射+高光）。
      // 强度由 `vbspWaterShadeStrength` 控制：正常 0.35（压小），
      // `__vbspWaterDebugShade` 时拉到 1（配合 `__vbspWaterOpaque` 单独判断波纹形状像不像水）。
      'vec3 vbspLightDir = normalize( vec3( 0.45, 0.72, 0.53 ) );',
      'vec3 vbspWaveN = normalize( vec3( vbspSlope * 1.7, 1.0 ) );',
      'float vbspDiff = max( dot( vbspWaveN, vbspLightDir ), 0.0 );',
      'float vbspSpec = pow( max( dot( reflect( -vbspLightDir, vbspWaveN ), normalize( vbspWaterV ) ), 0.0 ), 28.0 );',
      'vec3 vbspShaded = diffuseColor.rgb * ( 0.55 + 0.65 * vbspDiff ) + vec3( vbspSpec ) * 0.9;',
      'diffuseColor.rgb = mix( diffuseColor.rgb, vbspShaded, vbspWaterShadeStrength );',
      // 水层深度（源：`_rt_WaterRefraction.a`，归一化 0..1）⚠️ 必须先算深度再算位移：位移公式要用它（水浅位移更小）。
      'float vbspDepthRaw = -1.0;',
      'float vbspSceneDist = vbspWaterDist;',
      // ⚠️ 初值不能是 1.0（"最深"）：boreas 只有一层水面 ⇒ 找不到下方平面 ⇒ 初值留下 ⇒
      // `$fogcolor` 被混到 95% ⇒ 水面变成一块 #C0C5C7 浅灰（owner 三次报"发白"就是这个）。
      // 拿不到深度时按"浅水"兜底，让折射/基色主导。
      'float vbspWaterDepthValue = vbspWaterDefaultDepth;',
      'if ( vbspWaterUsePatchDepth > 0.5 ) {',
      '	vbspWaterDepthValue = clamp( vbspWaterPatchDepth / vbspWaterDepthScale, 0.0, 1.0 );',
      '} else if ( vbspWaterPlaneCount > 0.5 ) {',
      // 水厚 = 本像素的水面高度 - 它下方最近的那层水面高度（多面水体积，per-pixel 正确）。
      // 例 surf_666：顶面 -11071、底面 -11968 ⇒ 水厚 897。boreas 只有一层 ⇒ 水厚 0（诚实）。
      '	float vbspLower = -1e9;',
      '	for ( int i = 0; i < 8; i++ ) {',
      '		if ( float( i ) >= vbspWaterPlaneCount ) break;',
      '		float v = i < 4 ? vbspWaterPlanesA[ i ] : vbspWaterPlanesB[ i - 4 ];',
      '		if ( v < vbspWaterWorld.y - 1.0 && v > vbspLower ) vbspLower = v;',
      '	}',
      '	if ( vbspLower > -1e8 ) vbspWaterDepthValue = clamp( ( vbspWaterWorld.y - vbspLower ) / vbspWaterDepthScale, 0.0, 1.0 );',
      '} else if ( vbspWaterRefrOn > 0.5 ) {',
      // 拿不到 `$waterdepth`、也没法从几何推（水面 brush 的上下两面在 BSP 里是同一平面，
      // 实测 boreas 全部水面块都在 y=197）⇒ 用可调的缺省归一化深度：
      // 0.35 ⇒ `$fogcolor` 混 0.30、菲涅尔门控已满（以折射为主 + 可见反射）。
      '	vbspWaterDepthValue = vbspWaterDefaultDepth;',
      '}',
      // 折射（源 `_rt_WaterRefraction`）：用 DU/DV 位移屏幕 UV 采样"不含水面"的场景 RT
      'vec2 vbspScreenUv = gl_FragCoord.xy / vbspWaterScreen;',
      // 源的 `scale *= depthValue`（无 basetexture 分支）：水浅则位移更小。
      'float vbspGraz = saturate( normalize( cameraPosition - vbspWaterWorld ).y );',
      'float vbspRefrScale = mix( 0.010, 0.013, step( 0.5, vbspWaterRtDecode ) );',
      'vec2 vbspRefrUv = vbspScreenUv + vbspSlope * ( vbspRefrScale * max( 0.25, vbspWaterRefractAmt ) * mix( 0.35, 1.0, vbspWaterDepthValue ) * mix( vbspWaterGrazAtt, 1.0, vbspGraz ) );',
      // 位移采样若落进"没有几何"的区域（RT 背景是黑的），会沿轮廓出现黑边噪点 ⇒
      // 与未位移处比较亮度，明显变暗就回退到未位移样本（常见的 refraction 边缘修正）。
      'vec3 vbspRefrShifted = texture2D( vbspWaterRefr, vbspRefrUv ).rgb;',
      'vec4 vbspRefrBase4 = texture2D( vbspWaterRefr, vbspScreenUv );',
      'vec3 vbspRefrBase = vbspRefrBase4.rgb;',
      'if ( dot( vbspRefrShifted, vec3( 0.3333 ) ) < dot( vbspRefrBase, vec3( 0.3333 ) ) * 0.35 ) { vbspRefrShifted = vbspRefrBase; }',
      // 折射 RT 用透明黑清屏：alpha=0 就是“这里没有水下几何”（天空/背景穿透）。
      'vec3 vbspRefrLin = vbspWaterRtDecode > 0.5 ? pow( max( vbspRefrShifted, vec3( 0.0 ) ), vec3( 2.2 ) ) : vbspRefrShifted;',
      'vec3 vbspRefrColor = vbspWaterRefrOn > 0.5 ? vbspRefrLin : vbspWaterBaseColor;',
      // v4 B 线（判定与位移解耦）：`vbspLum0` 必须取未位移的 vbspRefrBase——此前用位移后的 vbspRefrShifted：采样点被噪声推出"有几何"区时亮度骤降 ⇒ NoGeom 翻转⇒ 精致区边缘被误判成
      '	float vbspBaseLum = dot( vbspRefrBase, vec3( 0.3333 ) );',
      '	if ( vbspWaterContentLift > 1.0001 ) {',
      '		float vbspDarkness = 1.0 - smoothstep( 0.0, 0.35, vbspBaseLum );',
      '		vbspRefrBase *= 1.0 + ( vbspWaterContentLift - 1.0 ) * vbspDarkness;',
      '	}',
      'float vbspLum0 = dot( vbspRefrBase, vec3( 0.3333 ) );',
      'bool vbspNoGeom = ( vbspRefrBase4.a < 0.5 ) || ( vbspLum0 < 0.02 );',
      'if ( vbspWaterRefrOn > 0.5 && vbspNoGeom ) { vbspRefrColor = vbspWaterScatter; }',
      // 竖直深度 + 视线距离（照抄 SDK `common_ps_fxc.h:213-230` 的 `CalcWaterFogAlpha`） flDepthFromWater = 水面 y − 命中点 y ← 竖直深度 f = satu
      'float vbspDepthVert = -1.0;',
      'float vbspHitDist = 0.0;',
      // R5：真·打空像素标记 = 深度 RT 无效（HEAD 上少量；多层配对命中的像素不会进这分支）。
      'float vbspVoidR5 = 0.0;',
      // v4 A0：有效性提到外层——调试档 7（归因分类）与 A 线 void 判据共用同一 bool。
      'bool vbspDistValid = false;',
      // (a) 有真实水体积：水面层 − 它下方最近的那层（层表，纯竖直差）
      'if ( vbspWaterPlaneCount > 0.5 ) {',
      '	float vbspLower = -1e9;',
      '	for ( int i = 0; i < 8; i++ ) {',
      '		if ( float( i ) >= vbspWaterPlaneCount ) break;',
      '		float v = i < 4 ? vbspWaterPlanesA[ i ] : vbspWaterPlanesB[ i - 4 ];',
      '		if ( v < vbspWaterWorld.y - 1.0 && v > vbspLower ) vbspLower = v;',
      '	}',
      '	if ( vbspLower > -1e8 ) { vbspDepthVert = vbspWaterWorld.y - vbspLower; vbspHitDist = vbspWaterDist; }',
      '}',
      // (b) 零厚度薄膜（如 boreas）：深度 pass 的命中点换回世界 y，再取竖直差
      'if ( vbspDepthVert < 0.0 && vbspWaterUseDepthPass > 0.5 && vbspWaterRefrOn > 0.5 ) {',
      '	float vbspSceneDist = 0.0;',
      '	if ( vbspWaterDepthTexOn > 0.5 ) {',
      // ①窗口深度 → view 空间点 → 距相机的欧氏距离（与旧 pass 的 length(mv.xyz) 同量纲）。
      // 背景清屏 depth=1 ⇒ 还原点在远平面 ⇒ 距离超量程 ⇒ 判无效（= 旧 24 位 pack 的饱和判定）。
      '		float vbspWDepth = texture2D( vbspWaterDepthTex, vbspScreenUv ).x;',
      '		vec4 vbspViewP = vbspWaterProjInv * vec4( vbspScreenUv * 2.0 - 1.0, vbspWDepth * 2.0 - 1.0, 1.0 );',
      '		vbspSceneDist = length( vbspViewP.xyz / vbspViewP.w );',
      '	} else {',
      '		vec3 vbspDistPack3 = texture2D( vbspWaterSceneDist, vbspScreenUv ).rgb;',
      '		vbspSceneDist = ( vbspDistPack3.r + vbspDistPack3.g / 255.0 + vbspDistPack3.b / 65025.0 ) * vbspWaterDepthRange;',
      '	}',
      // 量程尽头 / 背景 = 没测到。测不到就按"深水"处理：远处本来该是蓝的，
      // 不能因为"这一帧没量到"就退化成透明（那会让颜色随站位变化，owner 报的就是这个）。
      '	vbspDistValid = vbspSceneDist > 1.0 && vbspSceneDist < vbspWaterDepthRange * 0.995;',
      '	if ( vbspDistValid ) {',
      '		vec3 vbspRayDir = normalize( vbspWaterWorld.xyz - cameraPosition );',
      '		float vbspHitY = cameraPosition.y + vbspRayDir.y * vbspSceneDist;',
      '		vbspDepthVert = max( 0.0, vbspWaterWorld.y - vbspHitY );',
      '		vbspHitDist = vbspSceneDist;',
      '	} else {',
      '		vbspDepthVert = vbspWaterDepthScale;',
      '		vbspHitDist = max( vbspWaterDist, vbspWaterDepthScale );',
      '		vbspVoidR5 = 1.0;',
      '	}',
      '	vbspVoidR5 *= vbspWaterR5On; // 暗雾流恒 0 = 零改动',
      '}',
      'if ( vbspDepthVert < 0.0 ) vbspDepthVert = 0.0;',
      'if ( vbspHitDist < 1.0 ) vbspHitDist = vbspWaterDist;',
      // 命中点世界 y（体积路径下 = 水面 − 竖直深度，两者一致）
      'float vbspHitY2 = vbspWaterWorld.y - vbspDepthVert;',
      'float vbspDepthFromEye = max( 1.0, cameraPosition.y - vbspHitY2 );',
      'float vbspUnderFrac = clamp( vbspDepthVert / vbspDepthFromEye, 0.0, 1.0 );',
      'float vbspDepthV = clamp( vbspDepthVert / max( 1.0, vbspWaterDepthScale ), 0.0, 1.0 );',
      // 雾量 = 只看竖直深度（final-b 那版公式，owner 觉得蓝量合适）。
      // 之前那个 `* vbspHitDist`（乘视线距离）会把整片水推成饱和蓝，已删除。
      'float vbspFogAlpha = vbspDepthV;',
      // v4 W-A：深水像素触发集（A0 修正：有效且 depthV ≥ 阈值；模式 0 = 零改动）
      'float vbspDeepMask = 0.0;',
      '	if ( vbspWaterVoidMode > 0.5 && vbspDistValid && vbspDepthV >= vbspWaterDeepV ) vbspDeepMask = 1.0;',
      '	if ( vbspWaterVoidMode > 1.5 && vbspWaterVoidMode < 2.5 ) {',
      '		vbspFogAlpha = mix( vbspFogAlpha, vbspWaterDeepV, vbspDeepMask );',
      '	}',
      // 折射内容兜底：RT 里没有几何（采到清屏色/纯黑）时，按深度给水色，别给白/黑块。
      'if ( vbspWaterRefrOn > 0.5 && vbspNoGeom ) {',
      '	vbspRefrColor = mix( vbspWaterFog, vbspWaterBaseColor, 0.35 );',
      '}',
      // 折射内容亮度上限：亮冰/亮岩透上来会把水面冲成"白板"（owner：「不要泛太白」）。
      // 按亮度等比压，保色相 —— 只削掉过曝那一截。
      'float vbspLumC = dot( vbspRefrColor, vec3( 0.299, 0.587, 0.114 ) );',
      'vbspRefrColor *= min( 1.0, vbspWaterContentMax / max( vbspLumC, 1e-4 ) );',
      // 源原文：`refract = lerp( refract * tint, $fogcolor, saturate( depth - 0.05 ) )`。
      'float vbspFogMix = pow( saturate( vbspFogAlpha - 0.05 ), vbspWaterFogCurve );',
      'vbspFogMix = clamp( vbspFogMix, vbspWaterFogFloor, vbspWaterFogMax );',
      'vbspFogMix *= ( 1.0 - vbspVoidR5 ); // R5：打空像素不灌 $fogcolor 雾罩',
      'vbspRefrColor = mix( vbspRefrColor * vbspWaterRefractTint, vbspWaterFog, vbspFogMix );',
      // 深水吸收：雾量越大压得越暗一点，避免远处变成一条发亮的蓝雾带。
      'vbspRefrColor *= mix( 1.0, 0.88, vbspFogMix );',
      // R2：折射内容乘性提亮（只作用于已有内容；深水实测 95,145,182 →
      // 目标色调 rgb(120,200,255) 方向；暗雾流 lift=1 = 原样）。
      'vbspRefrColor *= mix( 1.0, vbspWaterLift, saturate( vbspDepthV ) );',
      'diffuseColor.rgb = vbspRefrColor;',
      // ⚠️ 必须同时写 `outgoingLight`：`<opaque_fragment>` 输出的是 `outgoingLight`，而它在本材质里由 `reflectedLight.indirectDiffuse` 初始化（lightmap 那套），与 `diffuseColor.rgb` 无关。
      'outgoingLight = vbspRefrColor;',
      // 岸边透明带（owner：「岸边全透明只保留反射，离岸才是上面那档透明度」）用竖直深度当"离岸距离"的代理：岸边水浅（depthVert→0），往里变深。
      'float vbspShoreT = smoothstep( 0.0, max( 1.0, vbspWaterShoreWidth ), vbspDepthVert );',
      'float vbspFres0 = pow( clamp( 1.0 - clamp( dot( normalize( vbspWaterN ), normalize( vbspWaterV ) ), 0.0, 1.0 ), 0.0, 1.0 ), 5.0 );',
      'float vbspReflAlpha = clamp( vbspFres0 * vbspWaterReflStrength, 0.0, 1.0 );',
      'if ( vbspWaterRefrOn > 0.5 ) {',
      // 保留 Source 的浅水透明公式，但给一个很低的下限：纯 0 会让涟漪/倒影整层透明掉，
      // 纯 1 又会让水面变成不透明瓷砖、把倒影压掉；0.35 是两种验收症状之间的折中。
      '	diffuseColor.a = max( vbspShoreT, vbspReflAlpha * vbspWaterShoreRefl );',
      '	if ( vbspWaterAlphaFloor > 0.0 ) diffuseColor.a = max( diffuseColor.a, vbspWaterAlphaFloor );',
      '} else {',
      '	diffuseColor.a = mix( vbspWaterNearAlpha, vbspWaterFarAlpha, vbspDepthV );',
      '}',
      // 旧的"按视距混蓝 / 按视线光程吸收 / 按水厚映射"三版已全部删除：它们的自变量都与"离水面多远"无关，被 owner（前后）判定为错误方向；当时的推导文档与深度量程实验只在旧实验线 dev（4f53ea3 / f5d5480），现 main 线未保留。
      'if ( vbspWaterCanary > 0.5 && vbspWaterCanary < 1.5 ) { diffuseColor.rgb = vec3( 1.0, 0.0, 1.0 ); diffuseColor.a = 1.0; }',
    ].join('\n');

/** 菲涅尔反射与雾色混合，复用 rippleInject 里算出的变量。 */
    export const WATER_ENV_BLOCK = [
      // 菲涅尔：统一由平滑几何法线计算，避免噪点法线在反射与薄纱上产生静态碎斑或相机绑定白块
      '	float vbspSmoothNdotV = clamp( abs( dot( normalize( vbspWaterN ), normalize( vbspWaterV ) ) ), 0.0, 1.0 );',
      '	float vbspFres = vbspWaterRtDecode > 0.5',
      '		? ( 0.20 + 0.80 * pow( 1.0 - vbspSmoothNdotV, 2.6 ) )',
      '		: pow( clamp( 1.0 - clamp( dot( normalize( vbspWaterN ), normalize( vbspWaterV ) ), 0.0, 1.0 ), 0.0, 1.0 ), 5.0 );',
      // 源的无 basetexture 分支：`fFresnel *= saturate((depth - 0.05) * 20)`
      // 水浅（水底近）几乎不反射，水深才成镜面。有了折射 RT 的深度就能照抄。
      '	if ( vbspWaterRefrOn > 0.5 && vbspWaterDepthGate > 0.5 ) { vbspFres *= saturate( ( vbspFogAlpha - 0.05 ) * 20.0 ); }',
      // ① three `Water.js` 的平面反射：镜面 UV + 双层滚动法线的扭曲
      '	if ( vbspWaterReflOn > 0.5 ) {',
      '		vec2 vbspMuv = vbspWaterMirrorUv.xy / max( 1e-4, vbspWaterMirrorUv.w );',
      '		vbspMuv = clamp( vbspMuv, vec2( 0.001 ), vec2( 0.999 ) );',
      '		vbspMuv += vbspSlope * vbspWaterDistort;',
      '		vec3 vbspMirrorRaw = texture2D( vbspWaterMirror, vbspMuv ).rgb;',
      '		vec3 vbspMirror = ( vbspWaterRtDecode > 0.5 ? pow( max( vbspMirrorRaw, vec3( 0.0 ) ), vec3( 2.2 ) ) : vbspMirrorRaw ) * vbspWaterReflTint;',
      // R4：反射混合权重上限（亮雾流 0.25、暗雾流保持 0.40）——反射仍在，只限幅。
      '		float vbspMix = clamp( vbspFres * vbspWaterReflStrength, 0.0, vbspWaterReflCap );',
      '		outgoingLight = mix( outgoingLight, vbspMirror, vbspMix );',
      // 反射越强越不透（Source 的 `lerp(refract, reflect, fresnel)` 同样是替换而不是叠加）
      '		diffuseColor.a = mix( diffuseColor.a, 1.0, vbspMix );',
      '	}',
      '	diffuseColor.a = min( diffuseColor.a, vbspWaterAlphaCap );',
      // 没有水下几何（RT alpha=0）⇒ 水几乎透明，让主画面的冰/岩透出来；
      // 不能铺雾蓝，否则就是 owner 看到的“整片蓝板”。
      'if ( vbspWaterRefrOn > 0.5 && vbspNoGeom ) diffuseColor.a = min( diffuseColor.a, 0.25 );',
      // ② 没有平面反射时退回天空盒 envMap（近白，形同环境光；仅作兜底）
      '	#ifdef USE_ENVMAP',
      '		if ( vbspWaterReflOn < 0.5 ) {',
      '			vec3 vbspReflectVec = reflect( -normalize( vbspWaterV ), normalize( vbspWaterN ) );',
      '			vbspReflectVec = normalize( vbspReflectVec + vec3( vbspSlope * ( vbspWaterWave * 0.35 ), 0.0 ) );',
      '			#ifdef ENVMAP_TYPE_CUBE',
      '				vec4 vbspEnvColor = textureCube( envMap, envMapRotation * vbspReflectVec );',
      '			#else',
      '				vec4 vbspEnvColor = vec4( 0.0 );',
      '			#endif',
      '			outgoingLight += vbspEnvColor.xyz * reflectivity * vbspFres;',
      '		}',
      '	#endif',
      // 最终"水色收敛"：反射与折射在掠射角都会采到明亮的岩壁/冰面 ⇒ 水面变成灰白板（owner 反复报"发白/不像水"）。
      '	outgoingLight = mix( outgoingLight, vbspShaded, clamp( vbspWaterShadeStrength * 0.5, 0.0, 1.0 ) );',
      '	outgoingLight = mix( outgoingLight, vbspWaterBaseColor, vbspWaterTintStrength );',
      // 暗雾/清澈水域：平滑均匀的极轻灰白表层存在感（线性域加一点点灰白，无碎斑、无相机绑定光斑）
      '	if ( vbspWaterRtDecode > 0.5 && vbspWaterSurfaceVeil > 0.0001 ) {',
      '		float vbspVeil = vbspWaterSurfaceVeil * ( 0.70 + 0.45 * vbspFres );',
      '		outgoingLight += vec3( 0.22, 0.24, 0.26 ) * vbspVeil;',
      '		diffuseColor.a = max( diffuseColor.a, clamp( vbspVeil * 2.8, 0.0, 0.18 ) );',
      '	}',
      // v4 W-A 档 1/3：深水像素的后合成覆盖（模式 0/2 不进此分支）
      '	if ( vbspDeepMask > 0.5 && vbspWaterVoidMode < 1.5 ) {',
      // 档 1 天空镜面：丢弃暗内容输出平面反射（对照项，预期非主选）
      '		vec2 vbspMirrorMuv = clamp( vbspWaterMirrorUv.xy / max( 1e-4, vbspWaterMirrorUv.w ), vec2( 0.001 ), vec2( 0.999 ) );',
      '		outgoingLight = texture2D( vbspWaterMirror, vbspMirrorMuv ).rgb;',
      '		diffuseColor.a = 1.0;',
      '	} else if ( vbspDeepMask > 0.5 && vbspWaterVoidMode > 2.5 ) {',
      // 档 3 深渊暗色：真实内容向 beneath 深色收敛（内容保留型）
      '		outgoingLight = mix( outgoingLight, vbspWaterBeneathFog, 0.85 );',
      '		diffuseColor.a = 1.0;',
      '	}',
      // R5：真·打空像素的安静回落——向 beneath 深色收敛（beneathDeep 取 beneath
      // 材质 $fogcolor 解析原值按线性使用，实测样例 (10,39,67)；缺省退本材质 fog×0.25），
      // alpha 提到 1（不漏主画面）；命中像素 vbspVoidR5=0 完全不受影响。
      '	if ( vbspVoidR5 > 0.5 ) {',
      '		outgoingLight = mix( outgoingLight, vbspWaterBeneathFog, 0.85 );',
      '		diffuseColor.a = 1.0;',
      '	}',
      // 调试：`__vbspWaterDebugDepth` 时把中间量直接输出成颜色（R=raw depth, G=厚度/深度尺度,
      // B=视距/深度尺度），用来量化深度还原到底错在哪（不靠肉眼猜）。
      '	if ( vbspWaterCanary > 1.5 ) {',
      // 金丝雀：强制纯红不透明。确认"我改的到底是不是屏幕上的水"。
      // 用 2 这个值（而不是 1）以便与 ripple 段的品红金丝雀区分开：1=品红（只在 ripple 段）、
      // 2=红（只在 env 段）—— 两段都会执行，后执行的会盖掉先执行的，所以必须分开取值。
      '		outgoingLight = vec3( 1.0, 0.0, 0.0 );',
      '		diffuseColor.a = 1.0;',
      '	} else if ( vbspWaterDebugDepth > 1.5 && vbspWaterDebugDepth < 2.5 ) {',
      // 2 = 常量绿：验证调试分支确实被执行（若屏幕没变绿 ⇒ 分支没进/被后续 fog 覆盖）
      '		outgoingLight = vec3( 0.0, 1.0, 0.0 );',
      '		diffuseColor.a = 1.0;',
      '	} else if ( vbspWaterDebugDepth > 7.5 ) {',
      // 8 = 折射 RT 未位移采样的通道分解：R=RT alpha（0=空 1=有渲染），G=内容亮度×5，B=0。
      // 定「黑区」身份：R 低 ⇒ RT 里根本没渲染（空）；R 高 G 低 ⇒ 有渲染但近黑（未照亮内容）。
      '		outgoingLight = vec3( vbspRefrBase4.a, vbspLum0 * 5.0, 0.0 );',
      '		diffuseColor.a = 1.0;',
      '	} else if ( vbspWaterDebugDepth > 6.5 ) {',
      // 7 = v4 A0 归因分类：R=深度RT有效性（未位移判定），G=归一化竖直深度，B=NoGeom。
      // 配合档 2（水面像素纯绿掩码）即可逐像素分类蓝板：「真·无几何」vs「有几何但雾顶格」。
      '		outgoingLight = vec3( vbspDistValid ? 1.0 : 0.0, saturate( vbspDepthV ), vbspNoGeom ? 1.0 : 0.0 );',
      '		diffuseColor.a = 1.0;',
      '	} else if ( vbspWaterDebugDepth > 5.5 ) {',
      // 6 = 直接输出镜像 RT：确认“水下的反射图”本身是什么；放射/空洞/整片单色都在这里看
      '		vec2 vbspDbgMuv = clamp( vbspWaterMirrorUv.xy / max( 1e-4, vbspWaterMirrorUv.w ), vec2( 0.001 ), vec2( 0.999 ) );',
      '		outgoingLight = texture2D( vbspWaterMirror, vbspDbgMuv ).rgb;',
      '		diffuseColor.a = 1.0;',
      '	} else if ( vbspWaterDebugDepth > 4.5 ) {',
      // 5 = 雾量场 `vbspFogAlpha`（0=透明，1=最深/最蓝）：与着色同量，分箱统计才有意义
      '		outgoingLight = vec3( vbspFogAlpha );',
      '		diffuseColor.a = 1.0;',
      '	} else if ( vbspWaterDebugDepth > 3.5 ) {',
      // 4 = 直接输出折射 RT（未位移）⇒ 一眼看清"RT 里到底剩了什么"
      '		outgoingLight = texture2D( vbspWaterRefr, vbspScreenUv ).rgb;',
      '		diffuseColor.a = 1.0;',
      '	} else if ( vbspWaterDebugDepth > 2.5 ) {',
      // 3 = 把时间/滚动/位移直接画出来：R=time/4, G=fract(uv1.x), B=length(slope)
      '		outgoingLight = vec3( vbspWaterTime / 4.0, fract( vbspUv1.x ), length( vbspSlope ) );',
      '		diffuseColor.a = 1.0;',
      '	} else if ( vbspWaterDebugDepth > 0.5 ) {',
      '		outgoingLight = vec3( vbspDepthRaw, vbspWaterDepthValue, clamp( vbspWaterDist / vbspWaterDepthScale, 0.0, 1.0 ) );',
      '		diffuseColor.a = 1.0;',
      '	}',
    ].join('\n');
