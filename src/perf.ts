/* Throwaway instrumentation for the burn perf lens. Never ship. */
const g = globalThis as any;
export const now = (): number => (g.nativePerformanceNow ? g.nativePerformanceNow() : performance.now());
let buf: string[] | null = [];
export function mark(name: string, extra = "") {
  const line = `${name}=${now().toFixed(2)}${extra ? `(${extra})` : ""}`;
  if (buf) buf.push(line);
  else console.log(`AMYPERF ${line}`);
}
export function flushMarks() {
  if (!buf) return;
  const b = buf;
  buf = null;
  const s = (performance as any).rnStartupTiming ?? {};
  console.log(`AMYPERF-START epoch=${Date.now()} now=${now().toFixed(2)} rnStart=${s.startTime} rtInit=${s.initializeRuntimeStart} jsEntry=${s.executeJavaScriptBundleEntryPointStart} ${b.join(" ")}`);
  const pm = g.__pm as [number, number, number][] | undefined;
  if (pm) for (let i = 0; i < pm.length; i += 60) console.log("AMYMOD " + pm.slice(i, i + 60).map((r) => `${r[0]}:${r[1].toFixed(2)}:${r[2].toFixed(2)}`).join(" "));
}
export function afterFrame(name: string, then?: () => void) {
  requestAnimationFrame(() => requestAnimationFrame(() => { mark(name); then?.(); }));
}
let input = 0;
export const setInput = () => { input = now(); mark("input"); };
export const sinceInput = () => (input ? (now() - input).toFixed(1) : "");
mark("js0");
