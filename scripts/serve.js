// Static server for the landing page (ES modules and video need http, not file://). No dependencies.
// node scripts/serve.js [port]   ->   http://localhost:5933
import { createServer } from "node:http";
import { createReadStream, statSync } from "node:fs";
import { join, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { handler } from "../server/partner-api.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const port = Number(process.argv[2] || process.env.PORT || 5933);
const api = handler({ file: join(root, ".ironpalm-dev", "partners.jsonl"), dir: join(root, ".ironpalm-dev") }); // same endpoint as production
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".mp4": "video/mp4", ".json": "application/json", ".md": "text/markdown; charset=utf-8" };

createServer((req, res) => {
  if (req.url.startsWith("/api/")) return api(req, res);
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const file = resolve(join(root, path === "/" ? "index.html" : path));
  if (!file.startsWith(root + sep) || /[\\/]\.(git|ironpalm|ironpalm-dev)([\\/]|$)/.test(file)) { res.writeHead(403); return res.end(); }
  let st; try { st = statSync(file); if (!st.isFile()) throw 0; } catch { res.writeHead(404); return res.end("not found"); }
  const type = TYPES[extname(file)] || "application/octet-stream";
  const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
  if (range) { // video seeking
    const start = range[1] ? +range[1] : 0, end = range[2] ? Math.min(+range[2], st.size - 1) : st.size - 1;
    res.writeHead(206, { "Cache-Control": "no-cache", "Content-Type": type, "Content-Range": `bytes ${start}-${end}/${st.size}`, "Accept-Ranges": "bytes", "Content-Length": end - start + 1 });
    return createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { "Cache-Control": "no-cache", "Content-Type": type, "Content-Length": st.size, "Accept-Ranges": "bytes" });
  createReadStream(file).pipe(res);
}).listen(port, "127.0.0.1", () => console.log(`Iron Palm: http://localhost:${port}`));
