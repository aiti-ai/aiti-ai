/**
 * aiti-editor · HTML 预览上报脚本（iframe → 父页）——**两端共用单一来源**。
 *
 * 服务端（preview 路由）把它注入到服务态文档尾部；客户端快速态把它写进 srcdoc。
 * 两态的父页消费方是同一个 `client/src/html-preview.tsx`（消息 type 常量在此收口）。
 *
 * 职责（只做「观测 + 上报」，不改写被预览页面的行为）：
 *   1. 报错回传：JS error / 资源加载失败 / unhandledrejection / console.error·warn
 *   2. 相对链接改道：票据目录内的 `<a>` 点击 → preventDefault + 上报 rel，由父页在 dock 打开目标文件
 *   3. 表单提交钳制：预览没有同源能力，提交只会把框架刷成白页 → 阻止并提示
 *   4. ready 上报：父页据此判定「文档已装载」（无 ready = 加载失败提示）
 *
 * 安全定位：本脚本运行在 **opaque origin**（srcdoc 的 sandbox 不给 allow-same-origin；
 * 服务态靠响应头 `Content-Security-Policy: sandbox`），拿不到 pi-web 的 DOM/cookie/存储。
 *
 * ⚠ 产物是「一段 JS 源码字符串」，写在 TS 模板串里——生成码内不得出现反引号与 ${
 *   （markdown.ts 曾因模板串转义丢 `\\w` 吃过锚点全丢的亏，此处一律字符串拼接）。
 */

/** iframe → 父页消息 type（三处消费点共用：html-preview.tsx 监听 + 本文生成脚本）。 */
export const PREVIEW_MSG = {
  ready: "aiti-editor-html-ready",
  open: "aiti-editor-html-open",
  report: "aiti-editor-html-report",
  select: "aiti-editor-html-select",
  dismiss: "aiti-editor-html-dismiss",
  scroll: "aiti-editor-html-scroll",
  trust: "aiti-editor-html-trust-request",
} as const;

export interface PreviewShimOpts {
  /**
   * preview 路由基址（`…/preview/<ticket>/`，含尾斜杠）。改道判定是**绝对 href 前缀比较**：
   * 传根相对形态（`/dev/api/…/tk/`）也可，脚本运行时用 document.baseURI 补成绝对；
   * 空串 = 无法改道（票据缺席），站外链接按新标签处理。
   * ⚠ srcdoc 态文档自身 URL 是 about:srcdoc，相对 base 无处解析——调用方必须给带 origin 的绝对形态。
   */
  base: string;
  /** 本文档相对票据目录的路径（"" = 票据入口文件本身） */
  docRel: string;
  /**
   * Reading position to restore after the rebuild (0..1 of the scrollable height).
   * Auto-refresh replaces the whole document (opaque origin: the parent cannot read scroll),
   * so the previous position is captured by the scroll reporter below and fed back here.
   */
  restoreRatio?: number;
}

/** 生成上报脚本源码（不含 <script> 标签）。 */
export function buildPreviewShim(opts: PreviewShimOpts): string {
  const base = String(opts && opts.base ? opts.base : "");
  const docRel = String(opts && opts.docRel ? opts.docRel : "");
  const restoreRatio = opts && typeof opts.restoreRatio === "number" && isFinite(opts.restoreRatio)
    ? Math.min(1, Math.max(0, opts.restoreRatio)) : 0;
  const lines = [
    "(function(){",
    "var BASE=" + JSON.stringify(base) + ";",
    "var DOC_REL=" + JSON.stringify(docRel) + ";",
    // Served documents know their real URL, including any basePath the server-side request
    // path may not carry (/dev, /win, …): derive the namespace base from location.pathname.
    "try{var _pn=String(location.pathname||'');var _pi=_pn.indexOf('/preview/');if(_pi>=0){var _rest=_pn.slice(_pi+9);var _sl=_rest.indexOf('/');if(_sl>=0)BASE=_pn.slice(0,_pi+9+_sl+1);}}catch(e){}",
    // BASE 归一：改道判定是绝对 href 前缀比较 → 根相对形态补成绝对；缺尾斜杠补上（否则 rel 多切一段）
    "if(BASE&&BASE.charAt(0)==='/'){try{BASE=new URL(BASE,document.baseURI||location.href).href;}catch(e){}}",
    "if(BASE&&BASE.charAt(BASE.length-1)!=='/')BASE+='/';",
    "var REST=" + restoreRatio + ";",
    // Server-injected (served mode) shim cannot know the client's position: the parent appends
    // ?restore=<0..1> to the preview URL and we pick it up here. Fast-mode srcdoc has no query,
    // so it keeps the build-time value.
    "if(!(REST>0)){try{var _rm=/[?&]restore=([0-9]*\\.?[0-9]+)/.exec(String(location.search||''));if(_rm){REST=Math.min(1,Math.max(0,parseFloat(_rm[1])||0));}}catch(e){}}",
    "var SENT=0, CAP=60;",
    "function short(s){ s=String(s==null?'':s); return s.length>240?s.slice(0,240)+'…':s; }",
    "function safe(x){ if(typeof x==='string')return x; try{return JSON.stringify(x);}catch(e){ try{return String(x);}catch(e2){return '[unprintable]';} } }",
    "function send(type,payload){",
    "  if(SENT>=CAP) return;",
    "  SENT++;",
    "  var m={type:type,docRel:DOC_REL};",
    "  if(payload){for(var k in payload){m[k]=payload[k];}}",
    "  try{parent.postMessage(m,'*');}catch(e){}",
    "}",
    "function jsErr(msg,src,line,col){",
    "  var at='';",
    "  if(src){ var name=String(src).split('/').pop(); at=' ('+name+(line?':'+line:'')+(col?':'+col:'')+')'; }",
    "  send('"+PREVIEW_MSG.report+"',{kind:'error',level:'error',text:short(msg)+at});",
    "}",
    // 1) JS 异常 + 资源加载失败（capture 阶段才收得到 img/link 的 error 事件）
    "window.addEventListener('error',function(e){",
    "  var t=e.target;",
    "  if(t&&t!==window&&t.tagName){",
    "    var u=t.currentSrc||t.src||t.href||'';",
    "    send('"+PREVIEW_MSG.report+"',{kind:'error',level:'error',text:'Resource failed to load <'+String(t.tagName).toLowerCase()+'> '+short(String(u).split('/').pop())});",
    "    return;",
    "  }",
    "  jsErr(e&&e.message?e.message:'Script error',e&&e.filename,e&&e.lineno,e&&e.colno);",
    "},true);",
    "window.addEventListener('unhandledrejection',function(e){",
    "  jsErr('Uncaught promise: '+safe(e&&e.reason));",
    "});",
    // 2) console 转发（只报 warn/error——log 不该点亮徽标）
    "(function(){",
    "  if(typeof console==='undefined'||!console.log)return;",
    "  ['error','warn'].forEach(function(lv){",
    "    var orig=console[lv];",
    "    console[lv]=function(){",
    "      var a=Array.prototype.slice.call(arguments).map(safe).join(' ');",
    "      send('"+PREVIEW_MSG.report+"',{kind:'console',level:lv,text:short(a)});",
    "      if(orig){try{orig.apply(console,arguments);}catch(e){}}",
    "    };",
    "  });",
    "})();",
    // 3) 链接：页内锚点放行 → 预览命名空间内改道 dock → 其余交新标签
    "document.addEventListener('click',function(e){",
    // Report every click as dismiss: clicks inside the container never reach the parent (events
    // do not cross document boundaries) → the parent closes the selection card on this; the
    // same-gesture click right after opening is swallowed by the parent's time window (dismiss
    // within 250ms of open has no effect).
    "  try{parent.postMessage({type:'"+PREVIEW_MSG.dismiss+"',docRel:DOC_REL},'*');}catch(err){}",
    // Blocked media: ask the parent to trust this document (the placeholder is an <img>).
    "  var _blk=e.target&&e.target.closest?e.target.closest('[data-aiti-blocked]'):null;",
    "  if(_blk){e.preventDefault();send('"+PREVIEW_MSG.trust+"',{src:_blk.getAttribute('data-aiti-blocked-src')||''});return;}",
    "  var a=e.target&&e.target.closest?e.target.closest('a[href]'):null;",
    "  if(!a)return;",
    "  var raw=a.getAttribute('href')||'';",
    "  if(raw.charAt(0)==='#')return;",
    "  var url=null;",
    "  try{url=new URL(a.href,document.baseURI);}catch(err){return;}",
    "  var proto=url.protocol;",
    "  if(proto==='mailto:'||proto==='tel:'||proto==='data:'||proto==='blob:')return;",
    "  if(BASE&&url.href.indexOf(BASE)===0){",
    "    e.preventDefault();",
    "    var rel=url.href.slice(BASE.length).split('#')[0].split('?')[0];",
    "    try{rel=decodeURIComponent(rel);}catch(err){}",
    "    send('"+PREVIEW_MSG.open+"',{rel:rel});",
    "    return;",
    "  }",
    "  a.setAttribute('target','_blank');a.setAttribute('rel','noopener noreferrer');",
    "},true);",
    // 4) 表单提交钳制
    "document.addEventListener('submit',function(e){",
    "  e.preventDefault();",
    "  send('"+PREVIEW_MSG.report+"',{kind:'notice',level:'info',text:'Form submission blocked in preview (no same-origin capability)'});",
    "},true);",
    // 4.5) Selection report (cross-origin popover): mouseup + non-collapsed selection → text +
    //      selection rect (this viewport's coords); the parent translates and calls the msg-smart
    //      engine (card renders in the parent document, overlaying the iframe). Posts directly,
    //      bypassing send() so error-report quota (CAP) is not consumed.
    "document.addEventListener('mouseup',function(e){",
    "  var t=e.target;",
    "  if(t&&t.nodeType===3)t=t.parentElement;",
    "  if(t&&t.closest&&t.closest('[data-aiti-popover]'))return;",
    "  var sel=window.getSelection();",
    "  if(!sel||sel.isCollapsed||sel.rangeCount===0)return;",
    "  var txt=sel.toString();",
    "  if(!txt||!txt.trim())return;",
    "  var r=null;",
    "  try{r=sel.getRangeAt(0).getBoundingClientRect();}catch(err){return;}",
    "  if(!r||(!r.width&&!r.height))return;",
    "  try{parent.postMessage({type:'"+PREVIEW_MSG.select+"',docRel:DOC_REL,text:txt.trim(),",
    "    top:r.top,left:r.left,bottom:r.bottom,width:r.width,height:r.height},'*');}catch(err){}",
    "},true);",
    // 4.5) Selection report (cross-origin popover): mouseup + non-collapsed selection → text +
    //      selection rect (this viewport's coords); the parent translates and calls the msg-smart
    //      engine (card renders in the parent document, overlaying the iframe). Posts directly,
    //      bypassing send() so error-report quota (CAP) is not consumed.
    "document.addEventListener('mouseup',function(e){",
    "  var t=e.target;",
    "  if(t&&t.nodeType===3)t=t.parentElement;",
    "  if(t&&t.closest&&t.closest('[data-aiti-popover]'))return;",
    "  var sel=window.getSelection();",
    "  if(!sel||sel.isCollapsed||sel.rangeCount===0)return;",
    "  var txt=sel.toString();",
    "  if(!txt||!txt.trim())return;",
    "  var r=null;",
    "  try{r=sel.getRangeAt(0).getBoundingClientRect();}catch(err){return;}",
    "  if(!r||(!r.width&&!r.height))return;",
    "  try{parent.postMessage({type:'"+PREVIEW_MSG.select+"',docRel:DOC_REL,text:txt.trim(),",
    "    top:r.top,left:r.left,bottom:r.bottom,width:r.width,height:r.height},'*');}catch(err){}",
    "},true);",
    // 4.9) Scroll: restore the pre-rebuild reading position, then report the current ratio so the
    //      next rebuild can restore it again. Bypasses send() (CAP is for error reports).
    "function maxScroll(){var el=document.scrollingElement||document.documentElement;return Math.max(0,(el.scrollHeight||0)-(window.innerHeight||0));}",
    "function restoreScroll(){ if(!(REST>0))return; try{window.scrollTo(0, REST*maxScroll());}catch(e){} }",
    "window.addEventListener('load',restoreScroll);",
    "if(document.readyState==='complete'){restoreScroll();}",
    "(function(){var t=0;window.addEventListener('scroll',function(){",
    "  if(t)return; t=1;",
    "  setTimeout(function(){ t=0; var m=maxScroll();",
    "    try{parent.postMessage({type:'"+PREVIEW_MSG.scroll+"',docRel:DOC_REL,ratio:m>0?((window.scrollY||0)/m):0},'*');}catch(e){}",
    "  },120);",
    "},{passive:true});})();",
    // 5) 装载完成上报（DOM 就绪即报，不等图片加载；带标题供父页面包屑）
    "function ready(){var _b=0;try{_b=document.querySelectorAll('[data-aiti-blocked]').length;}catch(e){}send('"+PREVIEW_MSG.ready+"',{title:short(document&&document.title),blocked:_b});}",
    "if(document.readyState==='complete'||document.readyState==='interactive'){ready();}",
    "else{document.addEventListener('DOMContentLoaded',ready);}",
    "})();",
  ];
  return lines.join("\n");
}
