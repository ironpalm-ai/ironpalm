// Video -> 4x4 ordered dither in two colours, the same renderer idea as the Vantyx hero.
// The loops are FLUX stills animated offline (brand/animate.py); the page only dithers them.
// mode 1 (band): the storm video is on top; the pointer tears it open onto a calm night underneath.
const VS = "attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}";
const FS = `precision highp float;
uniform sampler2D uA,uB;uniform vec2 uRes;uniform float uCell,uTime,uMode,uHasA,uHasB,uEnc;uniform vec3 uA0,uA1,uB0,uB1,uDk;uniform vec4 uRect,uRectB;uniform vec3 uT[14];
float b2(vec2 a){a=floor(a);return fract(dot(a,vec2(.5,a.y*.75)));}
float bayer(vec2 a){return b2(.5*a)*.25+b2(a);}
float h21(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
float vn(vec2 p){vec2 i=floor(p),f=fract(p);vec2 u=f*f*(3.-2.*f);return mix(mix(h21(i),h21(i+vec2(1,0)),u.x),mix(h21(i+vec2(0,1)),h21(i+vec2(1,1)),u.x),u.y)*2.-1.;}
float smax(float a,float b,float k){float h=clamp(.5+.5*(a-b)/k,0.,1.);return mix(b,a,h)+k*h*(1.-h);}
float lum(sampler2D t,vec4 r,vec2 s){vec2 uv=r.xy+s*r.zw;if(uv.x<0.||uv.y<0.||uv.x>1.||uv.y>1.)return 0.;return texture2D(t,uv).r;}
void main(){
 vec2 cell=floor(gl_FragCoord.xy/uCell),cc=(cell+.5)*uCell,s=cc/uRes;
 float th=bayer(cell);
 float la=uHasA>.5?lum(uA,uRect,s):0.;
 vec3 col=mix(uA0,uA1,step(th,la-.002));
 if(uEnc>.5){float e=smoothstep(0.,.5,s.y);col=mix(uDk,col,.3+.7*e);}
 if(uMode>.5){
  vec2 p=(gl_FragCoord.xy-.5*uRes)/uRes.y;
  float f=-1.;
  for(int i=0;i<14;i++){vec3 t=uT[i];if(t.z>0.)f=smax(f,t.z-length(p-t.xy),.05);}
  f+=.05*vn(p*13.)+.02*vn(p*42.+7.);
  float lb=uHasB>.5?lum(uB,uRectB,s):0.;
  // stars on the calm side
  lb=max(lb,step(.992,h21(cell))*(.6+.4*sin(uTime*1.7+h21(cell+3.)*40.)));
  vec3 calm=mix(uB0,uB1,step(th,lb-.002));
  float aa=1.5/uRes.y,w=.018;
  float inHole=smoothstep(-aa,aa,f),edge=smoothstep(-w-aa,-w+aa,f)*(1.-inHole);
  col=mix(mix(col,uA1,edge*.9),calm,inHole);
 }
 gl_FragColor=vec4(col,1.);
}`;

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
export const PAL = { sea: [hex("#3b7f8f"), hex("#f4f7f3")], deep: [hex("#1f5463"), hex("#d3e6e3")], night: [hex("#0f2f38"), hex("#cfe3e1")] };
const DARK = hex("#0f3039");
export const REDUCED = matchMedia("(prefers-reduced-motion: reduce)").matches;
const CAN_WEBM = false; // the H.264 loops are smaller than VP9 here
const V = "10";

// cover-fit the video into the canvas with a focus point (fx, fy)
export const cover = (fx, fy, zoom = 1) => (A, vA) => { let w = 1, h = 1; if (A > vA) h = vA / A; else w = A / vA; w /= zoom; h /= zoom; return [fx * (1 - w), fy * (1 - h), w, h]; };

function mkVideo(src) {
  const v = Object.assign(document.createElement("video"), { src: `${src}.${CAN_WEBM ? "webm" : "mp4"}?v=${V}`, muted: true, loop: true, playsInline: true, autoplay: !REDUCED, preload: "auto" });
  v.setAttribute("playsinline", ""); v.muted = true;
  if (REDUCED) v.addEventListener("loadeddata", () => { v.currentTime = 2; }, { once: true }); else v.play().catch(() => {});
  return v;
}

export function ditherCanvas(cv, { src, src2 = null, pal = PAL.sea, pal2 = PAL.night, cell = 1.5, rect = cover(0.5, 0.5), rect2 = null, enc = 0, mode = 0, onFirstMove = null }) {
  const gl = cv.getContext("webgl", { antialias: false, alpha: false });
  if (!gl) { cv.style.background = "#3b7f8f"; return null; }
  const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) console.warn(gl.getShaderInfoLog(o)); return o; };
  const pr = gl.createProgram(); gl.attachShader(pr, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, FS)); gl.linkProgram(pr); gl.useProgram(pr);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const al = gl.getAttribLocation(pr, "a"); gl.enableVertexAttribArray(al); gl.vertexAttribPointer(al, 2, gl.FLOAT, false, 0, 0);
  const U = {}; for (const n of ["uA", "uB", "uRes", "uCell", "uTime", "uMode", "uHasA", "uHasB", "uEnc", "uA0", "uA1", "uB0", "uB1", "uDk", "uRect", "uRectB", "uT"]) U[n] = gl.getUniformLocation(pr, n);
  const tex = (unit) => { const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v); return t; };
  const tA = tex(0), tB = tex(1); gl.uniform1i(U.uA, 0); gl.uniform1i(U.uB, 1);
  const vA = mkVideo(src), vB = src2 ? mkVideo(src2) : null;
  gl.uniform1f(U.uMode, mode); gl.uniform1f(U.uEnc, enc);
  gl.uniform3fv(U.uA0, pal[0]); gl.uniform3fv(U.uA1, pal[1]); gl.uniform3fv(U.uB0, pal2[0]); gl.uniform3fv(U.uB1, pal2[1]); gl.uniform3fv(U.uDk, DARK);
  let W = 1, H = 1, dpr = 1, visible = true, raf = 0, hasA = 0, hasB = 0;
  const size = () => { dpr = Math.min(devicePixelRatio || 1, 2); const r = cv.getBoundingClientRect(); W = Math.max(1, Math.round(r.width * dpr)); H = Math.max(1, Math.round(r.height * dpr)); cv.width = W; cv.height = H; gl.viewport(0, 0, W, H); if (!raf) raf = requestAnimationFrame(frame); };
  size(); new ResizeObserver(size).observe(cv);
  const tears = [], arr = new Float32Array(42);
  if (mode === 1 && !REDUCED) {
    const toP = (e) => { const r = cv.getBoundingClientRect(); return [(e.clientX - r.left - r.width / 2) / r.height, -(e.clientY - r.top - r.height / 2) / r.height]; };
    let last = null;
    cv.addEventListener("pointermove", (e) => { const p = toP(e); if (onFirstMove) { onFirstMove(); onFirstMove = null; }
      if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) > 0.055) { tears.push({ x: p[0], y: p[1], r: 0.09 + Math.random() * 0.03, born: performance.now() / 1000 }); last = p; while (tears.length > 14) tears.shift(); } });
    cv.addEventListener("pointerdown", (e) => { const p = toP(e); tears.push({ x: p[0], y: p[1], r: 0.2, born: performance.now() / 1000 }); while (tears.length > 14) tears.shift(); });
    cv.addEventListener("pointerleave", () => (last = null));
  }
  new IntersectionObserver(([en]) => { visible = en.isIntersecting; for (const v of [vA, vB]) if (v && !REDUCED) visible ? v.play().catch(() => {}) : v.pause(); if (visible && !raf) raf = requestAnimationFrame(frame); }, { rootMargin: "200px" }).observe(cv);
  for (const v of [vA, vB]) v?.addEventListener("loadeddata", () => { if (!raf) raf = requestAnimationFrame(frame); });
  const sm = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  const t0 = performance.now() / 1000;
  function frame(ms) {
    raf = 0; const now = ms / 1000;
    if (vA.readyState >= 2) { gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tA); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, vA); hasA = 1; }
    if (vB && vB.readyState >= 2) { gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, tB); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, vB); hasB = 1; }
    const A = W / H, r1 = rect(A, (vA.videoWidth || 16) / (vA.videoHeight || 9)), r2 = (rect2 || rect)(A, vB ? (vB.videoWidth || 16) / (vB.videoHeight || 9) : 16 / 9);
    gl.uniform2f(U.uRes, W, H); gl.uniform1f(U.uCell, Math.max(1, cell * dpr)); gl.uniform1f(U.uTime, now - t0);
    gl.uniform1f(U.uHasA, hasA); gl.uniform1f(U.uHasB, hasB); gl.uniform4f(U.uRect, ...r1); gl.uniform4f(U.uRectB, ...r2);
    if (mode === 1) {
      arr.fill(0); let n = 0;
      for (let i = tears.length - 1; i >= 0; i--) if (now - tears[i].born > 3.8) tears.splice(i, 1);
      for (const tr of tears) { const a = now - tr.born, r = tr.r * sm(0, 0.25, a) * (1 - sm(0.3, 3.8, a)); arr.set([tr.x, tr.y, r], n++ * 3); }
      gl.uniform3fv(U.uT, arr);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (visible && !REDUCED) raf = requestAnimationFrame(frame);
  }
  return vA;
}
