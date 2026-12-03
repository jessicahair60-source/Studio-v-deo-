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

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(process.env.PASTA_DADOS || path.join(DIR, "dados"));
const VIDEOS = path.join(DATA, "videos");
const FINAIS = path.join(DATA, "finais");
const TMP = path.join(DATA, "tmp");
for (const d of [VIDEOS, FINAIS, TMP]) fs.mkdirSync(d, { recursive: true });

const PORTA = +process.env.PORTA || +process.env.PORT || 3000;
const USUARIO = process.env.APP_USUARIO || "jessica";
const SENHA = process.env.APP_SENHA || "";
const IA_MODELO = process.env.IA_MODELO || "claude-opus-5-5";
const IA_ESFORCO = process.env.IA_ESFORCO || "low";
const VIDEOAPI_BASE = (process.env.VIDEOAPI_BASE_URL || "https://www.videoapi.com.br").replace(/\/$/, "");
// A chave pode ser trocada pela tela (Saldo → Chave da VIDEOAPI). A da tela vale mais que a do painel do servidor.
const CONFIG = path.join(DATA, "config.json");
function lerConfig() { try { return JSON.parse(fs.readFileSync(CONFIG, "utf8")); } catch { return {}; } }
let chaveTela = lerConfig().videoapiKey || "";
const chave = () => chaveTela || process.env.VIDEOAPI_KEY || "";

if (!SENHA) console.warn("⚠ APP_SENHA vazia: qualquer pessoa com o link pode gastar seus créditos. Defina no arquivo .env.");
if (!process.env.ANTHROPIC_API_KEY) console.warn("⚠ ANTHROPIC_API_KEY vazia: a IA das histórias não vai funcionar.");
if (!chave()) console.warn("⚠ VIDEOAPI_KEY vazia: a geração de vídeo não vai funcionar.");

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "25mb" }));

// Checagem de saúde para o painel de deploy (sem senha, não mostra nada).
app.get(["/health", "/healthz"], (req, res) => res.json({ ok: true }));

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

// ---------- VIDEOAPI (API REST: https://www.videoapi.com.br/llms.txt) ----------
// A chave fica só aqui (VIDEOAPI_KEY). A tela chama /api/videoapi/<ação>.
const sleep = ms => new Promise(r => setTimeout(r, ms));
class ErroVideoApi extends Error {
  constructor(status, code, message, extra) { super(message); this.status = status; this.code = code; Object.assign(this, extra || {}); }
}

function mensagemErro(status, corpo) {
  const c = corpo || {};
  if (status === 401) return "Chave da VIDEOAPI inválida ou bloqueada. Cole a chave nova em Saldo → Chave da VIDEOAPI.";
  if (status === 402) return `Saldo insuficiente na VIDEOAPI: você tem ${c.balance ?? "?"} créditos e este pedido custa ${c.cost ?? "?"}. Resgate um plano para continuar.`;
  if (status === 403 && c.code === "key_expired") return "Seu plano da VIDEOAPI venceu. Resgate um novo código de plano.";
  if (status === 403 && c.code === "network_limit") return "A chave da VIDEOAPI passou do limite de rede de 24h.";
  if (status === 404) return "Vídeo não encontrado na VIDEOAPI.";
  if (status === 413) return "Pedido grande demais para a VIDEOAPI (máx. 4,5 MB).";
  if (status === 429 && c.code === "daily_limit") return "Limite diário do plano ilimitado atingido. Tente amanhã.";
  if (status === 429) return "A fila da VIDEOAPI está cheia. Tente de novo em instantes.";
  if (status >= 500) return "A VIDEOAPI está instável agora. Tente de novo em instantes.";
  return String(c.error || `Erro ${status} da VIDEOAPI`);
}

// Uma chamada com novas tentativas para 429 (fila/limite por minuto) e 5xx (espera crescente).
async function api(metodo, caminho, corpo) {
  if (!chave()) throw new ErroVideoApi(500, "config", "Cole a chave da VIDEOAPI em Saldo → Chave da VIDEOAPI.");
  let espera = 2000;
  for (let tentativa = 1; ; tentativa++) {
    let r, dados;
    try {
      r = await fetch(VIDEOAPI_BASE + caminho, {
        method: metodo,
        headers: { Authorization: `Bearer ${chave()}`, ...(corpo ? { "Content-Type": "application/json" } : {}) },
        body: corpo ? JSON.stringify(corpo) : undefined,
        signal: AbortSignal.timeout(60000),
      });
      dados = await r.json().catch(() => ({}));
    } catch (e) {
      // Pedido que gasta crédito (POST) não é repetido: a VIDEOAPI pode ter recebido e gerar em dobro.
      if (tentativa < 4 && metodo !== "POST") { await sleep(espera); espera *= 2; continue; }
      throw new ErroVideoApi(503, "rede", "Sem conexão com a VIDEOAPI.");
    }
    if (r.ok) return dados;
    const podeRepetir = (r.status === 429 && dados.code !== "daily_limit") || (r.status >= 500 && metodo !== "POST");
    // Fila cheia (máx. 2 vídeos ao mesmo tempo por chave): espera vagar, até ~10 min. 429 não cobra nada.
    const filaCheia = r.status === 429 && /queue/i.test(JSON.stringify(dados));
    if (filaCheia && tentativa < 40) { await sleep(15000); continue; }
    if (podeRepetir && tentativa < 4) {
      const ra = +dados.retry_after || +r.headers.get("retry-after") || 0;
      await sleep(Math.max(ra * 1000, espera)); espera *= 2; continue;
    }
    throw new ErroVideoApi(r.status, dados.code || "api", mensagemErro(r.status, dados), { corpo: dados });
  }
}

// Acompanha cada trabalho no servidor (a cada 5s, até 15 min), mesmo se a tela fechar.
// Quando fica pronto, já baixa o MP4, porque os links da VIDEOAPI vencem em ~24h.
const trabalhos = new Map(); // id -> { tipo, ultimo, promessa }
function acompanhar(id, tipo = "videos") {
  if (trabalhos.has(id)) return trabalhos.get(id).promessa;
  const t = { tipo, ultimo: null };
  t.promessa = (async () => {
    const fim = Date.now() + 15 * 60e3;
    while (Date.now() < fim) {
      try {
        const j = await api("GET", `/v1/${tipo}/${encodeURIComponent(id)}`);
        t.ultimo = j;
        if (j.status === "done") { const u = j.download_url || j.url; if (u && tipo === "videos") baixar(id, u).catch(() => {}); return j; }
        if (j.status === "failed") return j;
      } catch (e) { if (e.status === 404 || e.status === 401) { t.ultimo = { id, status: "failed", error: e.message }; return t.ultimo; } }
      await sleep(5000);
    }
    return t.ultimo || { id, status: "generating" };
  })().finally(() => setTimeout(() => trabalhos.delete(id), 30 * 60e3));
  trabalhos.set(id, t);
  return t.promessa;
}

function comLocal(j) {
  if (j && j.status === "done" && j.id && (j.kind || "video") === "video") {
    const u = j.download_url || j.url;
    if (u) { baixar(j.id, u).catch(() => {}); j.local = `videos/${encodeURIComponent(j.id)}.mp4`; }
  }
  return j;
}

const DURACOES = [5, 10, 20, 30, 40, 50, 60];
const FORMATOS = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"];
function corpoPedido(b, video) {
  const c = { prompt: String(b.prompt || "").slice(0, 5000) };
  if (FORMATOS.includes(b.aspect_ratio)) c.aspect_ratio = b.aspect_ratio;
  if (video && DURACOES.includes(+b.duration_seconds)) c.duration_seconds = +b.duration_seconds;
  if (b.conversation_id) c.conversation_id = String(b.conversation_id).replace(/[^\w.-]/g, "_").slice(0, 64);
  if (Array.isArray(b.images) && b.images.length) c.images = b.images.slice(0, 3).map(i => ({ mime_type: i.mime_type, data_base64: String(i.data_base64 || "").replace(/^data:[^,]+,/, "") }));
  return c;
}

const ACOES = {
  async create_video(b) {
    const r = await api("POST", "/v1/videos", corpoPedido(b, true));
    acompanhar(r.id, "videos");
    return r;
  },
  async create_image(b) {
    const r = await api("POST", "/v1/images", corpoPedido(b, false));
    acompanhar(r.id, "images");
    return r;
  },
  async get_video(b) { return comLocal(await api("GET", `/v1/videos/${encodeURIComponent(b.id)}`)); },
  async get_image(b) { return await api("GET", `/v1/images/${encodeURIComponent(b.id)}`); },
  // Espera até ficar pronto (no máx. timeout_seconds, até 240s). Se ainda estiver gerando, a tela pergunta de novo.
  async wait_for_video(b) {
    const limite = Math.min(240, Math.max(5, +b.timeout_seconds || 120)) * 1000;
    const tipo = b.kind === "image" ? "images" : "videos";
    const p = acompanhar(b.id, tipo);
    const r = await Promise.race([p, sleep(limite).then(() => null)]);
    const j = r || trabalhos.get(b.id)?.ultimo || await api("GET", `/v1/${tipo}/${encodeURIComponent(b.id)}`);
    return tipo === "videos" ? comLocal(j) : j;
  },
  async get_balance() {
    const [bal, key] = await Promise.all([api("GET", "/v1/balance"), api("GET", "/v1/key").catch(() => ({}))]);
    const p60 = +(key.video_prices && (key.video_prices["60"] ?? key.video_prices[60])) || 100;
    const saldo = +bal.balance || 0;
    return { ...bal, balance: saldo, price_per_video: p60, remaining_videos: Math.floor(saldo / p60), free_videos: key.free_tests || bal.free_tests || 0, video_prices: key.video_prices, price_per_image: key.price_per_image };
  },
  async list_videos(b) {
    const r = await api("GET", `/v1/videos?limit=${Math.min(500, +b.limit || 50)}${b.kind === "all" ? "&kind=all" : ""}`);
    // Guarda no servidor os vídeos prontos antes que o link da VIDEOAPI vença (~24h).
    const lista = Array.isArray(r) ? r : (r && (r.videos || r.data || r.items)) || [];
    for (const j of lista) if (j && j.status === "done" && !j.expired && (j.kind || "video") === "video") comLocal(j);
    return r;
  },
};

app.post("/api/videoapi/:acao", async (req, res) => {
  const f = ACOES[req.params.acao];
  if (!f) return res.status(400).json({ code: "tool_error", message: "Ação não permitida." });
  try {
    const dados = await f(req.body || {});
    if (dados && dados.status === "failed") dados.error = dados.error || "A geração falhou (créditos devolvidos).";
    res.json({ payload: dados });
  } catch (e) {
    console.error("VIDEOAPI:", e.status, e.message);
    const code = e.status >= 500 || e.code === "rede" ? "upstream_error" : "tool_error";
    res.status(e.status && e.status < 600 ? e.status : 502).json({ code, message: e.message });
  }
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
        setTimeout(() => preparar(id, "9:16").catch(() => {}), 500); // já deixa a cena pronta para juntar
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
    if (!fs.existsSync(f)) {
      // Vídeo antigo que ainda não foi baixado: busca na VIDEOAPI (só leitura, não gasta crédito).
      const j = await api("GET", `/v1/videos/${encodeURIComponent(id)}`).catch(() => null);
      const u = j && j.status === "done" && (j.download_url || j.url);
      if (!u) return res.status(404).send("Vídeo não encontrado");
      await baixar(id, u);
    }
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

// Acha imagem congelada no começo ou no fim do bloco (comum nos vídeos de IA) e corta.
async function congelados(f, s, e) {
  try {
    const p = spawn("ffmpeg", ["-hide_banner", "-ss", String(s), "-t", String(e - s), "-i", f, "-vf", "fps=10,scale=320:-2,freezedetect=n=0.003:d=0.6", "-an", "-f", "null", "-"]);
    let log = ""; p.stderr.on("data", d => log += d);
    await new Promise(ok => p.on("close", ok));
    const ini = [...log.matchAll(/freeze_start: ([\d.]+)/g)].map(m => +m[1]), fim = [...log.matchAll(/freeze_end: ([\d.]+)/g)].map(m => +m[1]);
    const d = e - s; let ns = s, ne = e;
    ini.forEach((a, k) => {
      const b = fim[k] ?? d;
      if (a < 0.2 && b < d * 0.3) ns = s + b;            // congelado no começo
      else if (a > d * 0.6 && b >= d - 0.2) ne = s + a + 0.1; // congelado até o fim
    });
    return ne - ns > 1 ? { s: ns, e: ne } : { s, e };
  } catch { return { s, e }; }
}

const TAM = { "9:16": [720, 1280], "16:9": [1280, 720], "1:1": [960, 960] };
let juntando = false;

// ---------- cena preparada: mesmo tamanho, 30 fps, som igualado, sem congelado e com entrada/saída suaves ----------
// Feita em segundo plano quando a cena fica pronta. Na hora de juntar é só emendar os arquivos (segundos).
const PRONTOS = path.join(DATA, "prontos");
fs.mkdirSync(PRONTOS, { recursive: true });
const preparando = new Map(); let filaPrep = Promise.resolve();
const arqPronto = (id, formato) => path.join(PRONTOS, `${idSeguro(id)}_${formato.replace(":", "x")}.mp4`);
function preparar(id, formato) {
  const out = arqPronto(id, formato), k = id + "|" + formato;
  if (fs.existsSync(out)) return Promise.resolve(out);
  if (preparando.has(k)) return preparando.get(k);
  const p = (filaPrep = filaPrep.catch(() => {}).then(async () => {
    if (fs.existsSync(out)) return out;
    const f = arquivoVideo(id); if (!fs.existsSync(f)) throw new Error("sem arquivo");
    const total = await duracao(f).catch(() => 0); if (!(total > 0.3)) throw new Error("arquivo quebrado");
    const t = await congelados(f, 0, total); const d = Math.max(0.5, t.e - t.s);
    const [W, H] = TAM[formato] || TAM["9:16"];
    const wh = (await roda("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", f]).catch(() => "")).trim().split(",").map(Number);
    const igual = wh[0] > 0 && Math.abs(wh[0] / wh[1] - W / H) < 0.03;
    const F = 0.18, fo = Math.max(0, d - F).toFixed(3);
    const vf = (igual ? `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}` : `split[a][b];[a]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},boxblur=30:3,eq=brightness=-0.25[f];[b]scale=${W}:${H}:force_original_aspect_ratio=decrease[m];[f][m]overlay=(W-w)/2:(H-h)/2`)
      + `,setsar=1,fps=30,format=yuv420p,tpad=stop_mode=clone:stop_duration=2,trim=duration=${d.toFixed(3)},setpts=PTS-STARTPTS,fade=t=in:st=0:d=${F},fade=t=out:st=${fo}:d=${F}`;
    const audio = await temAudio(f);
    const args = ["-y", "-ss", String(t.s), "-t", String(d), "-i", f];
    if (!audio) args.push("-f", "lavfi", "-t", String(d), "-i", "anullsrc=r=44100:cl=stereo");
    const af = `aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=duration=${d.toFixed(3)},afade=t=in:st=0:d=0.08,afade=t=out:st=${Math.max(0, d - 0.12).toFixed(3)}:d=0.12,loudnorm=I=-14:TP=-1.5:LRA=11,aresample=44100`;
    args.push("-filter_complex", `[0:v]${vf}[v];[${audio ? 0 : 1}:a]${af}[a]`, "-map", "[v]", "-map", "[a]",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-r", "30", "-video_track_timescale", "15360", "-c:a", "aac", "-b:a", "160k", "-ar", "44100", "-ac", "2", "-movflags", "+faststart", out + ".tmp.mp4");
    await roda("ffmpeg", args); await fsp.rename(out + ".tmp.mp4", out); return out;
  })).finally(() => preparando.delete(k));
  preparando.set(k, p); return p;
}
// Junta rápido: prepara o que faltar e emenda sem recodificar
async function juntarRapido(clips, formato) {
  let puladas = 0; const arqs = [];
  for (const c of clips) {
    const f = arquivoVideo(c.id);
    if (!fs.existsSync(f)) { if (baixando.has(c.id)) await baixando.get(c.id).catch(() => {}); }
    if (!fs.existsSync(f)) { const j = await api("GET", `/v1/videos/${encodeURIComponent(c.id)}`).catch(() => null); const u = j && j.status === "done" && (j.download_url || j.url); if (u) await baixar(c.id, u).catch(() => {}); }
    if (!fs.existsSync(f)) { puladas++; continue; }
    arqs.push(preparar(c.id, formato).catch(() => { puladas++; return null; }));
  }
  const prontos = (await Promise.all(arqs)).filter(Boolean);
  if (!prontos.length) throw new Error("Nenhuma das cenas marcadas está mais disponível (os vídeos venceram ou falharam).");
  const lista = path.join(FINAIS, `lista_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.txt`);
  await fsp.writeFile(lista, prontos.map(p => `file '${p.replace(/'/g, "'\\''")}'`).join("\n"));
  const saida = path.join(FINAIS, `${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${formato.replace(":", "x")}.mp4`);
  try { await roda("ffmpeg", ["-y", "-f", "concat", "-safe", "0", "-i", lista, "-c", "copy", "-movflags", "+faststart", saida]); }
  finally { fsp.unlink(lista).catch(() => {}); }
  return { saida, puladas };
}

// Monta o vídeo final (pode levar 1–3 min). Roda em segundo plano; a tela pergunta o andamento,
// assim a conexão do celular não cai no meio.
async function montar({ clips, formato = "9:16", capricho = true }) {
  const [W, H] = TAM[formato] || TAM["9:16"];
    const entradas = []; let puladas = 0;
  for (const c of clips) {
    const f = arquivoVideo(c.id);
    if (!fs.existsSync(f)) {
      if (baixando.has(c.id)) await baixando.get(c.id);
    }
    if (!fs.existsSync(f)) {
      // vídeo antigo ainda não guardado: busca na VIDEOAPI (só leitura, não gasta crédito)
      const j = await api("GET", `/v1/videos/${encodeURIComponent(c.id)}`).catch(() => null);
      const u = j && j.status === "done" && (j.download_url || j.url);
      if (u) await baixar(c.id, u).catch(() => {});
    }
    if (!fs.existsSync(f)) { puladas++; continue; } // take que falhou ou venceu: pula
    let s = Math.max(0, +c.s || 0); const total = await duracao(f).catch(() => 0);
    if (!(total > 0.3)) { puladas++; fsp.unlink(f).catch(() => {}); continue; } // arquivo quebrado/incompleto: pula (e apaga para baixar de novo)
    let e = +c.e > s ? Math.min(+c.e, total || +c.e) : total;
    if (capricho) { const t = await congelados(f, s, e); s = t.s; e = t.e; }
    const wh = (await roda("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", f]).catch(() => "")).trim().split(",").map(Number);
    entradas.push({ f, s, d: Math.max(0.5, e - s), audio: await temAudio(f), igual: wh[0] > 0 && Math.abs(wh[0] / wh[1] - W / H) < 0.03 });
  }
  if (!entradas.length) throw new Error("Nenhuma das cenas marcadas está mais disponível (os vídeos venceram ou falharam).");
  // novela longa: monta em partes de 15 cenas e depois junta as partes (economiza memória do servidor)
  const LOTE = 15;
  if (entradas.length > LOTE) {
    const partes = [];
    for (let i = 0; i < entradas.length; i += LOTE) partes.push(await codificar(entradas.slice(i, i + LOTE), W, H, formato, capricho));
    const ent2 = [];
    for (const f of partes) ent2.push({ f, s: 0, d: Math.max(0.5, await duracao(f)), audio: true, igual: true });
    const saida = await codificar(ent2, W, H, formato, capricho);
    for (const f of partes) fsp.unlink(f).catch(() => {});
    return { saida, puladas };
  }
  return { saida: await codificar(entradas, W, H, formato, capricho), puladas };
}
async function codificar(entradas, W, H, formato, capricho) {
  const args = ["-y"];
  entradas.forEach(x => { if (x.s > 0) args.push("-ss", String(x.s)); args.push("-t", String(x.d), "-i", x.f); });
  const filtros = [];
  let n = entradas.length;
  entradas.forEach((x, i) => {
    const fim = `setsar=1,fps=30,format=yuv420p,tpad=stop_mode=clone:stop_duration=2,trim=duration=${x.d.toFixed(3)},setpts=PTS-STARTPTS,settb=AVTB[v${i}]`;
    // mesmo formato do vídeo final: só ajusta o tamanho (bem mais rápido)
    if (x.igual) filtros.push(`[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},${fim}`);
    // formato diferente: fundo desfocado + vídeo inteiro no meio
    else filtros.push(`[${i}:v]split[a${i}][b${i}]`,
      `[a${i}]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},boxblur=30:3,eq=brightness=-0.25[f${i}]`,
      `[b${i}]scale=${W}:${H}:force_original_aspect_ratio=decrease[m${i}]`,
      `[f${i}][m${i}]overlay=(W-w)/2:(H-h)/2,${fim}`);
    // áudio com o mesmo tamanho exato do vídeo (senão a transição desalinha)
    if (x.audio) filtros.push(`[${i}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=duration=${x.d.toFixed(3)},asetpts=PTS-STARTPTS[s${i}]`);
    else { args.push("-f", "lavfi", "-t", String(x.d), "-i", "anullsrc=r=44100:cl=stereo"); filtros.push(`[${n}:a]anull[s${i}]`); n++; }
  });
  const T = 0.35; // transição suave entre os blocos
  if (capricho && entradas.length > 1 && entradas.every(x => x.d > 2 * T + 0.5)) {
    let ofs = 0, vAnt = "v0", aAnt = "s0";
    for (let i = 1; i < entradas.length; i++) {
      ofs += entradas[i - 1].d - T;
      const vo = i === entradas.length - 1 ? "vx" : `vx${i}`, ao = i === entradas.length - 1 ? "ax" : `ax${i}`;
      filtros.push(`[${vAnt}][v${i}]xfade=transition=fade:duration=${T}:offset=${ofs.toFixed(3)}[${vo}]`, `[${aAnt}][s${i}]acrossfade=d=${T}[${ao}]`);
      vAnt = vo; aAnt = ao;
    }
    filtros.push(`[vx]null[v]`, `[ax]loudnorm=I=-14:TP=-1.5:LRA=11,aresample=44100[a]`);
  } else {
    const pares = entradas.map((x, i) => `[v${i}][s${i}]`).join("");
    filtros.push(`${pares}concat=n=${entradas.length}:v=1:a=1[v][a0]`, capricho ? `[a0]loudnorm=I=-14:TP=-1.5:LRA=11,aresample=44100[a]` : `[a0]anull[a]`);
  }
  const saida = path.join(FINAIS, `${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${formato.replace(":", "x")}.mp4`);
  args.push("-filter_complex", filtros.join(";"), "-map", "[v]", "-map", "[a]",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", saida);
  await roda("ffmpeg", args);
  return saida;
}
const montagens = new Map(); // id -> { status, saida, nome, puladas, message }
app.post("/api/juntar", async (req, res) => {
  const { clips, formato = "9:16", titulo = "novela", capricho = true } = req.body || {};
  if (!Array.isArray(clips) || !clips.length) return res.status(400).json({ message: "Nenhum bloco para juntar." });
  if (juntando) return res.status(429).json({ message: "Já estou juntando outro vídeo. Espere terminar." });
  const nome = `${String(titulo).replace(/[^\wÀ-ú]+/g, "_").slice(0, 60) || "novela"}_${formato.replace(":", "x")}.mp4`;
  const id = crypto.randomUUID(); const m = { status: "run", nome }; montagens.set(id, m);
  juntando = true;
  // se a montagem caprichada falhar, tenta de novo do jeito simples (emenda direta, sem transição)
  const rapido = capricho && clips.every(c => !(+c.s > 0) && !(+c.e > 0));
  const p = (rapido ? juntarRapido(clips, formato).catch(e => { if (/mais disponível/.test(e.message)) throw e; console.error("Juntar rápido falhou, indo pelo caminho completo:", String(e.message).slice(-300)); return montar({ clips, formato, capricho }); }) : montar({ clips, formato, capricho })).catch(e => { if (!capricho || /mais disponível/.test(e.message)) throw e; console.error("Juntar (caprichado) falhou, tentando simples:", String(e.message).slice(-400)); return montar({ clips, formato, capricho: false }); }).then(r => { m.status = "done"; m.saida = r.saida; m.puladas = r.puladas; })
    .catch(e => { console.error("Juntar:", String(e.message).slice(-800)); m.status = "fail"; const det = String(e.message || "").trim().split("\n").filter(Boolean).slice(-1)[0] || ""; m.message = /mais disponível/.test(e.message) ? e.message : "Não consegui juntar os vídeos. Detalhe: " + det.slice(0, 160); })
    .finally(() => { juntando = false; setTimeout(() => montagens.delete(id), 3 * 3600e3); });
  if (req.body.async) return res.json({ job: id });
  await p; // jeito antigo: espera e devolve o arquivo
  if (m.status !== "done") return res.status(500).json({ message: m.message });
  res.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(nome)}`); res.set("X-Puladas", String(m.puladas || 0)); res.sendFile(m.saida);
});
app.get("/api/juntar/:id", (req, res) => { const m = montagens.get(req.params.id); if (!m) return res.status(404).json({ status: "fail", message: "Montagem não encontrada. Junte de novo." }); res.json({ status: m.status, message: m.message, puladas: m.puladas || 0 }); });
app.get("/api/juntar/:id/arquivo", (req, res) => { const m = montagens.get(req.params.id); if (!m || m.status !== "done") return res.status(404).send("Ainda não está pronto"); res.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(m.nome)}`); res.sendFile(m.saida); });

// limpeza: apaga vídeos com mais de 15 dias
setInterval(async () => {
  const limite = Date.now() - 15 * 864e5;
  for (const d of [VIDEOS, FINAIS, TMP]) for (const f of await fsp.readdir(d).catch(() => [])) {
    const p = path.join(d, f);
    try { if ((await fsp.stat(p)).mtimeMs < limite) await fsp.unlink(p); } catch {}
  }
}, 6 * 3600e3).unref();

// ---------- histórico salvo no servidor (não some se limpar o navegador) ----------
const HIST = path.join(DATA, "historico.json");
const REMOVIDOS = path.join(DATA, "removidos.json");
function lerRem() { try { const r = JSON.parse(fs.readFileSync(REMOVIDOS, "utf8")); return { keys: r.keys || [], ids: r.ids || [] }; } catch { return { keys: [], ids: [] }; } }
function filtrar(list) {
  const r = lerRem();
  return list.filter(h => !r.keys.includes(h.key)).map(h => ({ ...h, items: (h.items || []).filter(i => !r.ids.includes(i.id)), ids: (h.ids || []).filter(i => !r.ids.includes(i)) }));
}
function lerHistBruto() { try { return JSON.parse(fs.readFileSync(HIST, "utf8")); } catch { return []; } }
function lerHist() { return filtrar(lerHistBruto()); }
async function gravar(f, dados) { await fsp.writeFile(f + ".tmp", JSON.stringify(dados)); await fsp.rename(f + ".tmp", f); }
function juntarHist(a, b) {
  const out = a.map(h => ({ ...h, items: [...(h.items || [])] }));
  for (const h of b || []) {
    if (!h || !h.key) continue;
    const m = out.find(x => x.key === h.key && x.motor === h.motor);
    if (!m) { out.push(h); continue; }
    for (const k of ["title", "secs", "fmt", "when", "credits"]) if (h[k] != null && h[k] !== "") m[k] = h[k];
    if (h.pasta !== undefined) m.pasta = h.pasta;
    for (const it of h.items || []) { const i = m.items.findIndex(x => x.id === it.id); if (i < 0) m.items.push(it); else m.items[i] = { ...m.items[i], ...it }; }
    m.ids = [...new Set([...(m.ids || []), ...(h.ids || [])])];
  }
  return out.sort((x, y) => String(y.key).localeCompare(String(x.key))).slice(0, 200);
}
app.get("/api/historico", (req, res) => res.json(lerHist()));
app.post("/api/historico", async (req, res) => {
  const novo = filtrar(juntarHist(lerHist(), filtrar(Array.isArray(req.body) ? req.body : [])));
  await gravar(HIST, novo);
  res.json(novo);
});
// ---------- fila de cenas no servidor: gera mesmo com o app fechado ----------
// Até 2 vídeos ao mesmo tempo (limite da VIDEOAPI por chave). Cada cena vira um item; o servidor pede, acompanha e guarda.
const FILA = path.join(DATA, "fila.json");
let fila = (() => { try { return JSON.parse(fs.readFileSync(FILA, "utf8")); } catch { return []; } })();
const fotosFila = new Map(); // qid -> images (só na memória)
for (const it of fila) if (it.status === "enviando") { it.status = "fail"; it.erro = "O servidor reiniciou antes de pedir esta cena. Gere de novo."; }
let salvandoFila = null;
function salvarFila() { fila = fila.filter(x => Date.now() - x.criado < 5 * 864e5); salvandoFila = gravar(FILA, fila).catch(() => {}); }
const semFotos = x => { const { images, ...r } = x; return r; };
async function filaHist(it) {
  const novo = filtrar(juntarHist(lerHist(), [{ key: it.key, motor: "VIDEOAPI", title: it.title || "Novela", secs: 0, fmt: it.fmt, when: new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }), ids: [it.jobId], items: [{ id: it.jobId, label: it.label, prompt: it.prompt, dur: it.dur, fmt: it.fmt }] }]));
  await gravar(HIST, novo).catch(() => {});
}
// Limite diário da VIDEOAPI: não é erro da cena. A fila pausa e tenta de novo sozinha mais tarde (nada é cobrado).
let pausaAte = 0;
const ehLimite = t => /limite di[aá]rio|limite de v[ií]deos|últimas 24 horas|daily.?limit|quota|too many videos/i.test(String(t || ""));
function pausar(it, motivo) { it.status = "fila"; it.jobId = null; it.erro = null; pausaAte = Date.now() + 30 * 60e3; it.pausa = pausaAte; console.warn("Fila pausada 30 min:", String(motivo).slice(0, 200)); }
function seguir(it) {
  acompanhar(it.jobId, "videos").then(j => {
    if (j && j.status === "done") { it.status = "done"; it.local = `videos/${encodeURIComponent(it.jobId)}.mp4`; }
    else if (j && j.status === "failed" && ehLimite(j.error)) pausar(it, j.error);
    else if (j && j.status === "failed") { it.status = "fail"; it.erro = (j.error || "A VIDEOAPI não conseguiu gerar") + " (créditos devolvidos)"; }
    // ainda gerando depois de 15 min: o próximo giro da fila volta a acompanhar
    it.vigiando = false; salvarFila(); girarFila();
  });
  it.vigiando = true;
}
let girando = false;
async function girarFila() {
  if (girando) return; girando = true;
  try {
    for (const it of fila) if (it.status === "run" && !it.vigiando) seguir(it);
    while (Date.now() >= pausaAte && fila.filter(x => x.status === "run" || x.status === "enviando").length < 2) {
      const it = fila.find(x => x.status === "fila"); if (!it) break;
      it.status = "enviando"; salvarFila();
      try {
        const r = await api("POST", "/v1/videos", corpoPedido({ prompt: it.prompt, duration_seconds: it.dur, aspect_ratio: it.fmt, conversation_id: it.convo, images: fotosFila.get(it.qid) }, true));
        it.jobId = r.id; it.status = "run"; fotosFila.delete(it.qid); salvarFila(); filaHist(it); seguir(it);
      } catch (e) { if (e.code === "daily_limit" || ehLimite(e.message)) { pausar(it, e.message); salvarFila(); break; } it.status = "fail"; it.erro = e.message || "Falha ao pedir a cena"; salvarFila(); }
    }
  } finally { girando = false; }
}
setInterval(girarFila, 15000); setTimeout(girarFila, 3000);
app.post("/api/fila", (req, res) => {
  const itens = (req.body && req.body.itens) || [];
  if (!Array.isArray(itens) || !itens.length || itens.length > 400) return res.status(400).json({ message: itens.length > 400 ? "Muitas cenas de uma vez (máx. 400)." : "Nada para gerar." });
  const novos = itens.map(x => {
    const it = { qid: crypto.randomUUID(), convo: String(x.convo || "").slice(0, 64), key: String(x.key || x.convo || ""), title: String(x.title || "").slice(0, 120), idx: +x.idx || 0, label: String(x.label || "").slice(0, 60), prompt: String(x.prompt || "").slice(0, 5000), dur: +x.dur || 10, fmt: String(x.fmt || "9:16"), status: "fila", criado: Date.now() };
    if (Array.isArray(x.images) && x.images.length) fotosFila.set(it.qid, x.images.slice(0, 3));
    return it;
  });
  fila.push(...novos); salvarFila(); girarFila();
  res.json(novos);
});
app.get("/api/fila", (req, res) => { const c = String(req.query.convo || ""); res.json(fila.filter(x => !c || x.convo === c).map(x => ({ ...semFotos(x), pausa: x.status === "fila" && pausaAte > Date.now() ? pausaAte : 0 }))); });
app.post("/api/fila/cancelar", (req, res) => {
  const c = String((req.body || {}).convo || ""); let n = 0;
  for (const it of fila) if (it.convo === c && it.status === "fila") { it.status = "cancelado"; n++; }
  salvarFila(); res.json({ cancelados: n });
});

app.get("/api/historico/removidos", (req, res) => res.json(lerRem()));
// Exclui do histórico uma novela inteira (key) ou um vídeo (id) e apaga o MP4 guardado no servidor.
// Não mexe na conta da VIDEOAPI; a exclusão fica marcada para o vídeo não voltar ao buscar de novo.
app.post("/api/historico/excluir", async (req, res) => {
  const { key, id } = req.body || {};
  if (!key && !id) return res.status(400).json({ message: "Nada para excluir." });
  const r = lerRem(); const hist = lerHistBruto();
  let ids = [];
  if (key) { r.keys = [...new Set([...r.keys, String(key)])]; const h = hist.find(x => x.key === key); if (h) ids = [...(h.ids || []), ...(h.items || []).map(i => i.id)]; }
  if (id) ids.push(String(id));
  r.ids = [...new Set([...r.ids, ...ids])].slice(-5000);
  await gravar(REMOVIDOS, r);
  for (const i of ids) { await fsp.unlink(arquivoVideo(i)).catch(() => {}); for (const fm of Object.keys(TAM)) await fsp.unlink(arqPronto(i, fm)).catch(() => {}); }
  const novo = filtrar(hist); await gravar(HIST, novo);
  res.json({ ok: true, removidos: r });
});

app.get("/api/status", (req, res) => res.json({ ok: true, ia: !!process.env.ANTHROPIC_API_KEY, videoapi: !!chave() }));

// ---------- chave da VIDEOAPI pela tela ----------
const mascara = k => k ? "••••" + k.slice(-4) : "";
app.get("/api/chave", (req, res) => res.json({ tem: !!chave(), final: mascara(chave()), origem: chaveTela ? "tela" : chave() ? "servidor" : "" }));
app.post("/api/chave", async (req, res) => {
  const k = String((req.body || {}).chave || "").trim().replace(/^Bearer\s+/i, "");
  if (k.length < 10 || /\s/.test(k)) return res.status(400).json({ message: "Essa chave parece incompleta. Copie a chave inteira." });
  try {
    const r = await fetch(VIDEOAPI_BASE + "/v1/balance", { headers: { Authorization: `Bearer ${k}` }, signal: AbortSignal.timeout(20000) });
    const d = await r.json().catch(() => ({}));
    if (r.status === 401 || r.status === 403) return res.status(400).json({ message: mensagemErro(r.status, d).replace(/ Cole a chave.*$/, "") });
    if (!r.ok) return res.status(502).json({ message: "Não consegui conferir a chave agora. Tente de novo em instantes." });
    const cfg = lerConfig(); cfg.videoapiKey = k;
    await fsp.writeFile(CONFIG + ".tmp", JSON.stringify(cfg)); await fsp.rename(CONFIG + ".tmp", CONFIG);
    chaveTela = k;
    res.json({ ok: true, final: mascara(k), balance: +d.balance || 0 });
  } catch { res.status(502).json({ message: "Não consegui falar com a VIDEOAPI para conferir a chave." }); }
});
// ---------- ficha com foto do personagem (imagem da VIDEOAPI, guardada no servidor) ----------
const FICHAS = path.join(DATA, "fichas");
fs.mkdirSync(FICHAS, { recursive: true });
app.use("/fichas", express.static(FICHAS, { maxAge: "30d" }));
app.post("/api/ficha", async (req, res) => {
  const { nome = "", papel = "", aparencia = "", genero = "F", formato = "9:16" } = req.body || {};
  if (!String(nome).trim()) return res.status(400).json({ message: "Personagem sem nome." });
  const quem = /^m/i.test(genero) ? "um homem brasileiro" : "uma mulher brasileira";
  const prompt = `Foto ultrarrealista de ${quem}, personagem de novela brasileira: ${String(nome).slice(0, 60)}${papel ? " (" + String(papel).slice(0, 120) + ")" : ""}. Aparência: ${String(aparencia).slice(0, 800) || "rosto marcante e natural"}. Retrato da cintura para cima, olhando para a câmera, expressão neutra e natural, fundo neutro de estúdio desfocado, luz suave de cinema, nitidez alta, cores naturais. Sem texto, sem marca d'água, só uma pessoa.`;
  try {
    const r = await api("POST", "/v1/images", corpoPedido({ prompt, aspect_ratio: FORMATOS.includes(formato) ? formato : "9:16" }, false));
    const j = await Promise.race([acompanhar(r.id, "images"), sleep(180000).then(() => null)]) || await api("GET", `/v1/images/${encodeURIComponent(r.id)}`);
    if (!j || j.status !== "done") return res.status(502).json({ message: j && j.status === "failed" ? "A VIDEOAPI não conseguiu criar a foto (créditos devolvidos). Tente de novo." : "A foto está demorando. Tente de novo em 1 minuto." });
    const u = j.download_url || j.url; const dest = path.join(FICHAS, idSeguro(r.id) + ".jpg");
    const resp = await fetch(u); if (!resp.ok) throw new Error("HTTP " + resp.status);
    await fsp.writeFile(dest, Buffer.from(await resp.arrayBuffer()));
    res.json({ id: r.id, url: `fichas/${encodeURIComponent(idSeguro(r.id))}.jpg` });
  } catch (e) { res.status(e.status || 500).json({ message: e.message || "Não consegui criar a foto." }); }
});

app.use(express.static(path.join(DIR, "public"), { index: "index.html" }));

const HOST = process.env.HOST || "0.0.0.0";
app.listen(PORTA, HOST, () => console.log(`Estúdio Vídeos rodando na porta ${PORTA}`));
