// Estúdio Vídeos — servidor para rodar na VPS.
// Guarda as chaves (VIDEOAPI e IA) só aqui no servidor, baixa os vídeos prontos
// e junta tudo com ffmpeg. A tela (pasta public/) nunca vê nenhuma chave.
import "dotenv/config";
import express from "express";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(process.env.PASTA_DADOS || path.join(DIR, "dados"));
const VIDEOS = path.join(DATA, "videos");
const FINAIS = path.join(DATA, "finais");
const TMP = path.join(DATA, "tmp");
for (const d of [VIDEOS, FINAIS, TMP]) fs.mkdirSync(d, { recursive: true });

const PORTA = +process.env.PORTA || 3000;
const USUARIO = process.env.APP_USUARIO || "jessica";
const SENHA = process.env.APP_SENHA || "";
const IA_MODELO = process.env.IA_MODELO || "claude-opus-5-5";
const IA_ESFORCO = process.env.IA_ESFORCO || "low";
const VIDEOAPI_URL = process.env.VIDEOAPI_MCP_URL || "";
const VIDEOAPI_KEY = process.env.VIDEOAPI_KEY || "";

if (!SENHA) console.warn("⚠ APP_SENHA vazia: qualquer pessoa com o link pode gastar seus créditos. Defina no arquivo .env.");
if (!process.env.ANTHROPIC_API_KEY) console.warn("⚠ ANTHROPIC_API_KEY vazia: a IA das histórias não vai funcionar.");
if (!VIDEOAPI_URL || !VIDEOAPI_KEY) console.warn("⚠ VIDEOAPI_MCP_URL ou VIDEOAPI_KEY vazia: a geração de vídeo não vai funcionar.");

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "25mb" }));

// ---------- senha de acesso (protege seus créditos) ----------
app.use((req, res, next) => {
  if (!SENHA) return next();
  const h = req.headers.authorization || "";
  const [u, s] = Buffer.from(h.replace(/^Basic /, ""), "base64").toString().split(/:(.*)/s);
  const ok = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  if (h.startsWith("Basic ") && ok(u || "", USUARIO) && ok(s || "", SENHA)) return next();
  res.set("WWW-Authenticate", 'Basic realm="Estudio Videos", charset="UTF-8"').status(401).send("Senha necessária");
});

// ---------- IA (Claude) para histórias e falas ----------
const ia = new Anthropic(); // lê ANTHROPIC_API_KEY do .env

function conteudo(prompt, images) {
  const blocos = (images || []).filter(i => i && i.data && /^image\//.test(i.media_type))
    .map(i => ({ type: "image", source: { type: "base64", media_type: i.media_type, data: i.data } }));
  return [...blocos, { type: "text", text: String(prompt || "") }];
}

function pedido(prompt, images, extraSystem) {
  return {
    model: IA_MODELO,
    max_tokens: 32000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: IA_ESFORCO },
    ...(extraSystem ? { system: extraSystem } : {}),
    messages: [{ role: "user", content: conteudo(prompt, images) }],
  };
}

function erroIA(e) {
  if (e instanceof Anthropic.AuthenticationError) return "Chave da IA inválida (ANTHROPIC_API_KEY).";
  if (e instanceof Anthropic.RateLimitError) return "A IA está ocupada agora. Tente de novo em 1 minuto.";
  if (e instanceof Anthropic.APIStatusError) return `A IA recusou (${e.status}).`;
  if (e instanceof Anthropic.APIConnectionError) return "Sem conexão com a IA.";
  return "Falha na IA.";
}

// Texto em tempo real: a tela recebe o texto enquanto a IA escreve.
app.post("/api/ia", async (req, res) => {
  const { prompt, images } = req.body || {};
  res.set({ "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
  try {
    const stream = ia.beta.messages.stream(pedido(prompt, images));
    stream.on("text", t => res.write(t));
    const msg = await stream.finalMessage();
    if (msg.stop_reason === "refusal") res.write("\n");
    res.end();
  } catch (e) {
    console.error("IA:", e?.message || e);
    if (!res.headersSent) res.status(502);
    res.end(res.headersSent ? "" : erroIA(e));
  }
});

// Resposta em JSON (extrair elenco, título etc.)
app.post("/api/ia/json", async (req, res) => {
  const { prompt, images } = req.body || {};
  try {
    const stream = ia.beta.messages.stream(pedido(prompt, images,
      "Responda somente com um único objeto ou lista JSON válido, sem texto antes ou depois e sem cercas de código."));
    const msg = await stream.finalMessage();
    const txt = msg.content.filter(b => b.type === "text").map(b => b.text).join("");
    const m = txt.match(/[\[{][\s\S]*[\]}]/);
    try { res.json(JSON.parse(m ? m[0] : txt)); } catch { res.json(txt); }
  } catch (e) {
    console.error("IA json:", e?.message || e);
    res.status(502).json({ code: "ia", message: erroIA(e) });
  }
});

// ---------- VIDEOAPI (mesmas ferramentas do conector do Claude) ----------
let mcp = null;
async function videoapi() {
  if (mcp) return mcp;
  if (!VIDEOAPI_URL || !VIDEOAPI_KEY) throw { code: "config", message: "Configure VIDEOAPI_MCP_URL e VIDEOAPI_KEY no arquivo .env do servidor." };
  const c = new Client({ name: "estudio-videos", version: "1.0.0" });
  const t = new StreamableHTTPClientTransport(new URL(VIDEOAPI_URL), {
    requestInit: { headers: { Authorization: `Bearer ${VIDEOAPI_KEY}`, "x-api-key": VIDEOAPI_KEY } },
  });
  await c.connect(t);
  mcp = c;
  return c;
}

function leResultado(r) {
  if (r && r.structuredContent) return r.structuredContent;
  const txt = (r?.content || []).filter(b => b.type === "text").map(b => b.text).join("\n");
  try { return JSON.parse(txt); } catch { return txt; }
}

const PERMITIDAS = new Set(["create_video", "get_video", "wait_for_video", "get_balance", "list_videos"]);

app.post("/api/videoapi/:tool", async (req, res) => {
  const tool = req.params.tool;
  if (!PERMITIDAS.has(tool)) return res.status(400).json({ code: "tool_error", message: "Ferramenta não permitida." });
  let r;
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    try {
      r = await (await videoapi()).callTool({ name: tool, arguments: req.body || {} }, undefined, { timeout: 280000 });
      break;
    } catch (e) {
      mcp = null; // reconecta na próxima
      if (tentativa === 1 || e?.code === "config") {
        console.error("VIDEOAPI:", e?.message || e);
        return res.status(502).json({ code: e?.code === "config" ? "config" : "upstream_error", message: e?.message || "Falha ao falar com a VIDEOAPI." });
      }
    }
  }
  const dados = leResultado(r);
  if (r?.isError) return res.status(400).json({ code: "tool_error", message: typeof dados === "string" ? dados : JSON.stringify(dados) });
  if (dados && typeof dados === "object" && dados.status === "done" && dados.id) {
    const url = dados.download_url || dados.url;
    if (/^https?:\/\//.test(url || "")) { baixar(dados.id, url); dados.local = `videos/${encodeURIComponent(dados.id)}.mp4`; }
  }
  res.json({ payload: dados });
});

// ---------- baixa os vídeos prontos para o servidor ----------
const baixando = new Map();
const idSeguro = id => String(id).replace(/[^\w.-]/g, "_").slice(0, 100);
function arquivoVideo(id) { return path.join(VIDEOS, idSeguro(id) + ".mp4"); }

function baixar(id, url) {
  const dest = arquivoVideo(id);
  if (fs.existsSync(dest)) return Promise.resolve(dest);
  if (baixando.has(id)) return baixando.get(id);
  const p = (async () => {
    for (let k = 0; k < 3; k++) {
      try {
        const r = await fetch(url);
        if (!r.ok) throw new Error("HTTP " + r.status);
        const tmp = dest + ".part";
        await fsp.writeFile(tmp, Buffer.from(await r.arrayBuffer()));
        await fsp.rename(tmp, dest);
        return dest;
      } catch (e) {
        console.error(`Download ${id} falhou (${k + 1}/3):`, e.message);
        await new Promise(r => setTimeout(r, 3000));
      }
    }
    throw new Error("não consegui baixar o vídeo " + id);
  })().finally(() => baixando.delete(id));
  baixando.set(id, p);
  return p;
}

app.get("/videos/:file", async (req, res) => {
  const id = decodeURIComponent(req.params.file.replace(/\.mp4$/, ""));
  try {
    if (baixando.has(id)) await baixando.get(id);
    const f = arquivoVideo(id);
    if (!fs.existsSync(f)) return res.status(404).send("Vídeo não encontrado");
    res.sendFile(f);
  } catch { res.status(502).send("Falha ao baixar o vídeo"); }
});

// ---------- junta os blocos com ffmpeg ----------
function roda(cmd, args) {
  return new Promise((ok, falha) => {
    const p = spawn(cmd, args);
    let out = "", err = "";
    p.stdout.on("data", d => out += d);
    p.stderr.on("data", d => err = (err + d).slice(-4000));
    p.on("error", falha);
    p.on("close", c => c === 0 ? ok(out) : falha(new Error(err)));
  });
}
async function temAudio(f) {
  const o = await roda("ffprobe", ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", f]);
  return o.trim().length > 0;
}
async function duracao(f) {
  const o = await roda("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", f]);
  return parseFloat(o) || 0;
}

const TAM = { "9:16": [1080, 1920], "16:9": [1920, 1080], "1:1": [1080, 1080] };
let juntando = false;

app.post("/api/juntar", async (req, res) => {
  const { clips, formato = "9:16", titulo = "novela" } = req.body || {};
  if (!Array.isArray(clips) || !clips.length) return res.status(400).json({ message: "Nenhum bloco para juntar." });
  if (juntando) return res.status(429).json({ message: "Já estou juntando outro vídeo. Espere terminar." });
  juntando = true;
  const [W, H] = TAM[formato] || TAM["9:16"];
  try {
    const entradas = [];
    for (const c of clips) {
      const f = arquivoVideo(c.id);
      if (!fs.existsSync(f)) {
        if (baixando.has(c.id)) await baixando.get(c.id);
      }
      if (!fs.existsSync(f)) throw new Error("Bloco sem vídeo no servidor: " + c.id);
      const s = Math.max(0, +c.s || 0), total = await duracao(f);
      const e = +c.e > s ? Math.min(+c.e, total || +c.e) : total;
      entradas.push({ f, s, d: Math.max(0.5, e - s), audio: await temAudio(f) });
    }
    const args = ["-y"];
    entradas.forEach(x => { if (x.s > 0) args.push("-ss", String(x.s)); args.push("-t", String(x.d), "-i", x.f); });
    const filtros = [];
    let n = entradas.length;
    entradas.forEach((x, i) => {
      // fundo desfocado + vídeo inteiro no meio (mesmo visual do app)
      filtros.push(`[${i}:v]split[a${i}][b${i}]`,
        `[a${i}]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},boxblur=30:3,eq=brightness=-0.25[f${i}]`,
        `[b${i}]scale=${W}:${H}:force_original_aspect_ratio=decrease[m${i}]`,
        `[f${i}][m${i}]overlay=(W-w)/2:(H-h)/2,setsar=1,fps=30,format=yuv420p[v${i}]`);
      if (x.audio) filtros.push(`[${i}:a]aresample=44100,aformat=channel_layouts=stereo[s${i}]`);
      else { args.push("-f", "lavfi", "-t", String(x.d), "-i", "anullsrc=r=44100:cl=stereo"); filtros.push(`[${n}:a]anull[s${i}]`); n++; }
    });
    const pares = entradas.map((x, i) => `[v${i}][s${i}]`).join("");
    filtros.push(`${pares}concat=n=${entradas.length}:v=1:a=1[v][a]`);
    const saida = path.join(FINAIS, `${Date.now()}_${formato.replace(":", "x")}.mp4`);
    args.push("-filter_complex", filtros.join(";"), "-map", "[v]", "-map", "[a]",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", saida);
    await roda("ffmpeg", args);
    const nome = `${String(titulo).replace(/[^\wÀ-ú]+/g, "_").slice(0, 60) || "novela"}_${formato.replace(":", "x")}.mp4`;
    res.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(nome)}`);
    res.sendFile(saida);
  } catch (e) {
    console.error("Juntar:", e.message.slice(-800));
    res.status(500).json({ message: "Não consegui juntar os vídeos." });
  } finally { juntando = false; }
});

// limpeza: apaga vídeos com mais de 15 dias
setInterval(async () => {
  const limite = Date.now() - 15 * 864e5;
  for (const d of [VIDEOS, FINAIS, TMP]) for (const f of await fsp.readdir(d).catch(() => [])) {
    const p = path.join(d, f);
    try { if ((await fsp.stat(p)).mtimeMs < limite) await fsp.unlink(p); } catch {}
  }
}, 6 * 3600e3).unref();

app.get("/api/status", (req, res) => res.json({ ok: true, ia: !!process.env.ANTHROPIC_API_KEY, videoapi: !!(VIDEOAPI_URL && VIDEOAPI_KEY) }));
app.use(express.static(path.join(DIR, "public"), { index: "index.html" }));

const HOST = process.env.HOST || "0.0.0.0";
app.listen(PORTA, HOST, () => console.log(`Estúdio Vídeos rodando na porta ${PORTA}`));
