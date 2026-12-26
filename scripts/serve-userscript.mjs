import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const buildScript = path.join(__dirname, "build-userscript.mjs");
const userscriptPath = path.join(rootDir, "extension", "scrollfp-mobile.user.js");
const PORT = Number(process.env.SCROLLFP_USERSCRIPT_PORT || 8787);

function getLanIps() {
  const ips = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === "IPv4" && !net.internal) {
        ips.push({ name, address: net.address });
      }
    }
  }
  return ips;
}

function injectUpdateUrls(code, origin) {
  const metaUrl = `${origin}/scrollfp-mobile.meta.js`;
  const downloadUrl = `${origin}/scrollfp-mobile.user.js`;
  if (/^\/\/ @updateURL\s+/m.test(code)) {
    return code
      .replace(/^\/\/ @updateURL\s+.*/m, `// @updateURL    ${metaUrl}`)
      .replace(/^\/\/ @downloadURL\s+.*/m, `// @downloadURL  ${downloadUrl}`);
  }
  return code.replace(
    /^(\/\/ @version\s+.*)$/m,
    `$1\n// @updateURL    ${metaUrl}\n// @downloadURL  ${downloadUrl}`,
  );
}

function getVersion(code) {
  const m = code.match(/^\/\/ @version\s+(.+)$/m);
  return m ? m[1].trim() : "?";
}

// Rebuild sekali saat server start agar selalu versi terbaru.
try {
  execFileSync(process.execPath, [buildScript], { stdio: "inherit" });
} catch (err) {
  console.warn("Peringatan: gagal rebuild otomatis, memakai file yang ada:", err.message);
}

const server = http.createServer((req, res) => {
  const reqUrl = (req.url || "/").split("?")[0];
  const host = req.headers.host || `127.0.0.1:${PORT}`;
  const origin = `http://${host}`;

  if (reqUrl === "/scrollfp-mobile.user.js" || reqUrl === "/scrollfp-mobile.meta.js") {
    try {
      const raw = fs.readFileSync(userscriptPath, "utf8");
      const withUrls = injectUpdateUrls(raw, origin);
      const body =
        reqUrl === "/scrollfp-mobile.meta.js"
          ? withUrls.slice(0, withUrls.indexOf("// ==/UserScript==") + "// ==/UserScript==".length) + "\n"
          : withUrls;
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-store, no-cache, must-revalidate",
        "Access-Control-Allow-Origin": "*",
      });
      res.end(body);
    } catch (err) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Gagal membaca userscript: " + err.message);
    }
    return;
  }

  if (reqUrl === "/" || reqUrl === "/index.html") {
    const raw = fs.existsSync(userscriptPath) ? fs.readFileSync(userscriptPath, "utf8") : "";
    const ver = getVersion(raw);
    const installUrl = `${origin}/scrollfp-mobile.user.js`;
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(`<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ScrollFp Mobile v${ver}</title>
  <style>
    body { margin: 0; min-height: 100dvh; display: flex; align-items: center; justify-content: center; background: #07090d; color: #f8fafc; font-family: system-ui, -apple-system, sans-serif; padding: 20px; }
    .card { width: 100%; max-width: 380px; background: #0f172a; border: 1px solid rgba(255,255,255,0.12); border-radius: 18px; padding: 24px; text-align: center; box-shadow: 0 20px 50px rgba(0,0,0,0.5); }
    .ver { display: inline-block; font-size: 12px; font-weight: 700; padding: 4px 10px; border-radius: 999px; background: rgba(52,211,153,0.16); border: 1px solid rgba(52,211,153,0.4); color: #a7f3d0; margin-bottom: 12px; }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { font-size: 13px; color: #94a3b8; line-height: 1.5; margin: 0 0 20px; }
    a.btn { display: block; padding: 13px 16px; border-radius: 12px; background: linear-gradient(135deg, #0284c7, #059669); color: #fff; text-decoration: none; font-weight: 700; font-size: 14px; }
    code { display: block; margin-top: 14px; font-size: 11px; color: #7dd3fc; word-break: break-all; background: rgba(255,255,255,0.05); padding: 8px; border-radius: 8px; }
  </style>
</head>
<body>
  <div class="card">
    <span class="ver">v${ver}</span>
    <h1>ScrollFp Mobile</h1>
    <p>Ketuk tombol di bawah di Edge HP yang sudah memasang Tampermonkey untuk install / update otomatis.</p>
    <a class="btn" href="${installUrl}">Install / Update v${ver}</a>
    <div style="display:flex;gap:8px;margin-top:8px;">
      <button id="copy-btn" type="button" style="flex:1;padding:10px 12px;border-radius:10px;border:1px solid rgba(56,189,248,0.4);background:rgba(56,189,248,0.12);color:#bae6fd;font-weight:600;font-size:13px;cursor:pointer;">Salin URL</button>
      <a href="${installUrl}" download="scrollfp-mobile.user.js" style="flex:1;padding:10px 12px;border-radius:10px;border:1px solid rgba(255,255,255,0.18);background:rgba(255,255,255,0.06);color:#e2e8f0;font-weight:600;font-size:13px;text-decoration:none;display:inline-flex;align-items:center;justify-content:center;">Download File</a>
    </div>
    <code id="url-code" style="cursor:pointer;user-select:all;-webkit-user-select:all;">${installUrl}</code>
    <p style="font-size:11.5px;color:#94a3b8;margin:12px 0 0;text-align:left;line-height:1.45;">
      <strong>Jika Edge HP menampilkan teks script (tidak otomatis buka Tampermonkey):</strong><br/>
      1. Ketuk <em>Salin URL</em> di atas (sudah kompatibel HTTP lokal).<br/>
      2. Buka <em>Tampermonkey → Utilities → Install from URL</em>.<br/>
      3. Paste URL → <em>Install / Update</em>.<br/>
      <span style="color:#64748b;">Setelah 1× install lewat URL, update berikutnya cukup 1 ketuk <em>Check for userscript updates</em> (pakai <code>.meta.js</code> ringan).</span>
    </p>
  </div>
  <script>
    const b = document.getElementById("copy-btn");
    const codeEl = document.getElementById("url-code");
    const urlText = codeEl.textContent.trim();

    function fallbackCopy(text) {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0;";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      let ok = false;
      try { ok = document.execCommand("copy"); } catch {}
      ta.remove();
      return ok;
    }

    function selectCodeBox() {
      try {
        const range = document.createRange();
        range.selectNodeContents(codeEl);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      } catch {}
    }

    codeEl.addEventListener("click", selectCodeBox);
    b.addEventListener("click", () => {
      const done = () => {
        b.textContent = "URL Disalin ✅";
        setTimeout(() => { b.textContent = "Salin URL"; }, 2200);
      };
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(urlText).then(done).catch(() => {
          if (fallbackCopy(urlText)) done();
          else { selectCodeBox(); prompt("Salin URL ini:", urlText); }
        });
      } else if (fallbackCopy(urlText)) {
        done();
      } else {
        selectCodeBox();
        prompt("Salin URL ini:", urlText);
      }
    });
  </script>
</body>
</html>`);
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not Found");
});

server.listen(PORT, "0.0.0.0", () => {
  const ips = getLanIps();
  console.log("");
  console.log("ScrollFp Mobile Userscript Server aktif (super ringan, 0 dependency):");
  if (ips.length === 0) {
    console.log(`  http://127.0.0.1:${PORT}/`);
  } else {
    for (const ip of ips) {
      console.log(`  [${ip.name}] http://${ip.address}:${PORT}/`);
    }
  }
  console.log("");
  console.log("Buka salah satu link di atas lewat Edge HP (Wi-Fi yang sama) untuk install/update.");
  console.log("Tekan Ctrl+C untuk mematikan server setelah selesai update.");
  console.log("");
});
