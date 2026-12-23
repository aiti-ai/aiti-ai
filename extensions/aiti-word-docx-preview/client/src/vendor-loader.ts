/**
 * vendor UMD 受控执行加载器（aiti-editor loadVendorGlobal 同款惯例的单文件副本——
 * 实现扩展 client 不 import aiti-editor 源码，构建期零跨扩展依赖）。
 *
 * 不能用 <script> 直插：页面存在 Monaco AMD loader（window.define.amd）时，
 * UMD 库会注册成 AMD 匿名模块而非挂载全局 → window.xxx 永远不存在。
 * 受控执行屏蔽 exports/module/define，强制走 globalThis 挂载分支。
 */
const _vendorPromises: Record<string, Promise<any>> = {};

export function loadVendorGlobal(url: string, globalName: string, factory?: (g: any) => any): Promise<any> {
  const w = window as any;
  if (w[globalName]) return Promise.resolve(w[globalName]);
  const key = globalName + "|" + url;
  if (_vendorPromises[key]) return _vendorPromises[key];
  // First-party assets only: never turn a bad caller-supplied URL into a
  // cross-origin remote-code loader.
  let src: string;
  try {
    const u = new URL(url, window.location.href);
    if (u.origin !== window.location.origin) throw new Error("cross-origin");
    src = u.toString();
  } catch {
    return Promise.reject(new Error("vendor 加载失败: " + url));
  }
  const p = new Promise((resolve, reject) => {
    fetch(src, { cache: "no-store" })
      .then((r) => { if (!r.ok) throw new Error("vendor 加载失败: " + url); return r.text(); })
      .then((code) => {
        // Controlled execution as a blob script (no new Function/eval): the IIFE
        // shadows the UMD probes, forcing the globalThis mount branch.
        const blobUrl = URL.createObjectURL(new Blob([
          "(function(){var exports=void 0,module=void 0,define=void 0;\n" + code + "\n})();",
        ], { type: "text/javascript" }));
        const script = document.createElement("script");
        const done = () => { URL.revokeObjectURL(blobUrl); script.remove(); };
        script.src = blobUrl;
        script.onload = () => {
          done();
          if (w[globalName]) resolve(factory ? factory(w[globalName]) : w[globalName]);
          else reject(new Error("vendor 全局未挂载: " + globalName));
        };
        script.onerror = () => { done(); reject(new Error("vendor 脚本执行失败: " + url)); };
        document.head.appendChild(script);
      })
      .catch(reject);
  });
  p.catch(() => { delete _vendorPromises[key]; }); // 失败不永久缓存
  return p;
}
