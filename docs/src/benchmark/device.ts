// Collects what the browser exposes about the device, for the results sheet.

export interface DeviceInfo {
  label: string;              // typed by the tester (e.g. the store tag)
  screenDiagonalIn: number | null;
  userAgent: string;
  browser: string;
  os: string;
  model: string;
  architecture: string;
  mobile: boolean | null;
  cpuThreads: number | null;
  memoryGB: number | null;
  gpu: string;
  webgpu: string;
  screen: string;             // CSS px x DPR
  viewport: string;
  battery: string;
  computePressure: boolean;
  timestamp: string;
  timezone: string;
  buildHash: string;
}

declare const __BUILD_HASH__: string;

function webglRenderer(): string {
  try {
    const canvas = document.createElement("canvas");
    const gl = (canvas.getContext("webgl2") || canvas.getContext("webgl")) as WebGLRenderingContext | null;
    if (!gl) return "no WebGL";
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return String(renderer);
  } catch {
    return "unknown";
  }
}

async function webgpuInfo(): Promise<string> {
  const gpu = (navigator as any).gpu;
  if (!gpu) return "unsupported";
  try {
    const adapter = await gpu.requestAdapter();
    if (!adapter) return "no adapter";
    const info = adapter.info ?? (await adapter.requestAdapterInfo?.());
    if (!info) return "available";
    return [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(" / ") || "available";
  } catch {
    return "error";
  }
}

async function batteryInfo(): Promise<string> {
  try {
    const b = await (navigator as any).getBattery?.();
    if (!b) return "n/a";
    return `${Math.round(b.level * 100)}% ${b.charging ? "charging" : "on battery"}`;
  } catch {
    return "n/a";
  }
}

function parseBrowser(ua: string, brands?: { brand: string; version: string }[]): string {
  if (brands?.length) {
    const b = brands.find((x) => !/Not.?A.?Brand|Chromium/i.test(x.brand)) ?? brands[0];
    return `${b.brand} ${b.version}`;
  }
  const m =
    ua.match(/(Edg|OPR|Firefox|CriOS|FxiOS)\/([\d.]+)/) ||
    ua.match(/Version\/([\d.]+).*Safari/) ||
    ua.match(/(Chrome)\/([\d.]+)/);
  if (!m) return "unknown";
  if (m.length === 2) return `Safari ${m[1]}`;
  return `${m[1]} ${m[2]}`;
}

export async function collectDeviceInfo(): Promise<DeviceInfo> {
  const ua = navigator.userAgent;
  const uad = (navigator as any).userAgentData;
  let high: any = {};
  if (uad?.getHighEntropyValues) {
    try {
      high = await uad.getHighEntropyValues(["model", "platformVersion", "architecture", "bitness", "fullVersionList"]);
    } catch {
      high = {};
    }
  }
  const dpr = window.devicePixelRatio || 1;
  return {
    label: "",
    screenDiagonalIn: null,
    userAgent: ua,
    browser: parseBrowser(ua, high.fullVersionList ?? uad?.brands),
    os: uad?.platform ? `${uad.platform} ${high.platformVersion ?? ""}`.trim() : navigator.platform,
    model: high.model || "",
    architecture: [high.architecture, high.bitness && `${high.bitness}-bit`].filter(Boolean).join(" ") || "",
    mobile: uad ? !!uad.mobile : null,
    cpuThreads: navigator.hardwareConcurrency ?? null,
    memoryGB: (navigator as any).deviceMemory ?? null,
    gpu: webglRenderer(),
    webgpu: await webgpuInfo(),
    screen: `${screen.width}x${screen.height} @${dpr}x`,
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    battery: await batteryInfo(),
    computePressure: "PressureObserver" in window,
    timestamp: new Date().toISOString(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    buildHash: typeof __BUILD_HASH__ !== "undefined" ? __BUILD_HASH__ : "dev",
  };
}
