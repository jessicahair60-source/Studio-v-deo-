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
const OR_KEY = () => process.env.OPENROUTER_API_KEY || "";
const OR_MODELO = process.env.OPENROUTER_MODELO || "google/gemini-3.8-flash";
const temIA = () => !!(OR_KEY() || process.env.ANTHROPIC_API_KEY);
if (!temIA()) console.warn("⚠ OPENROUTER_API_KEY (ou ANTHROPIC_API_KEY) vazia: o Diretor IA não vai escrever as histórias.");
if (!chave()) console.warn("⚠ VIDEOAPI_KEY vazia: a geração de vídeo não vai funcionar.");

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "25mb" }));

// Checagem de saúde para o painel de deploy (sem senha, não mostra nada).
app.get(["/health", "/healthz"], (req, res) => res.json({ ok: true }));

// ---------- login (protege seus créditos) ----------
// Tela de login própria. Depois de entrar, o navegador fica lembrado por 30 dias (cookie assinado),
// sem pedir senha de novo. Trocar a APP_SENHA no painel desconecta todo mundo.
const SESSAO_DIAS = 30;
const SEGREDO = (() => {
  const f = path.join(DATA, "segredo-sessao");
  let s = ""; try { s = fs.readFileSync(f, "utf8").trim(); } catch {}
  if (!s) { s = crypto.randomBytes(32).toString("hex"); try { fs.writeFileSync(f, s, { mode: 0o600 }); } catch {} }
  return crypto.createHash("sha256").update(s + "|" + USUARIO + "|" + SENHA).digest();
})();
const assinar = v => crypto.createHmac("sha256", SEGREDO).update(v).digest("base64url");
const igual = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
function lerCookie(req, nome) { const m = String(req.headers.cookie || "").match(new RegExp("(?:^|;\\s*)" + nome + "=([^;]+)")); return m ? decodeURIComponent(m[1]) : ""; }
function sessaoValida(req) { const [exp, sig] = lerCookie(req, "ev_sessao").split("."); return !!exp && +exp > Date.now() && igual(sig || "", assinar(exp)); }
function criarSessao(res) {
  const exp = String(Date.now() + SESSAO_DIAS * 864e5);
  res.set("Set-Cookie", `ev_sessao=${exp}.${assinar(exp)}; Path=/; Max-Age=${SESSAO_DIAS * 86400}; HttpOnly; SameSite=Lax`);
}
const PAGINA_LOGIN = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Entrar · Estúdio Vídeos</title>
<style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#FAF8F6;color:#17131A;font:15px/1.5 Inter,system-ui,sans-serif;padding:20px}
.box{width:100%;max-width:380px;background:#fff;border:1px solid #E9E3DE;border-radius:22px;padding:28px;box-shadow:0 12px 32px rgba(168,35,90,.08)}
.logo{width:44px;height:44px;border-radius:12px;background:#17131A;color:#fff;display:grid;place-items:center;font-weight:800;margin-bottom:14px}
h1{margin:0 0 4px;font:800 26px/1.1 "Plus Jakarta Sans",Inter,sans-serif}h1 span{color:#A8235A;font-style:italic}p{margin:0 0 18px;color:#7A7379}
label{display:block;font-size:13px;font-weight:600;color:#7A7379;margin:12px 0 6px}input{width:100%;font:inherit;font-size:16px;border:1px solid #E9E3DE;border-radius:12px;padding:12px 13px}
input:focus{outline:2px solid #A8235A;outline-offset:1px}button{width:100%;margin-top:18px;border:0;border-radius:14px;padding:14px;font:inherit;font-weight:700;font-size:16px;color:#fff;background:#A8235A;cursor:pointer}
button:disabled{opacity:.6}.erro{color:#B91C1C;font-size:14px;margin-top:12px;min-height:20px}</style></head><body>
<form class="box" id="f"><div class="logo">EV</div><h1>Estúdio <span>Vídeos</span></h1><p>Entre para continuar. Este aparelho fica lembrado por ${SESSAO_DIAS} dias.</p>
<label for="u">Usuário</label><input id="u" autocomplete="username" autocapitalize="off" required>
<label for="s">Senha</label><input id="s" type="password" autocomplete="current-password" required>
<button id="b">Entrar</button><div class="erro" id="e"></div></form>
<script>document.getElementById("f").addEventListener("submit",async ev=>{ev.preventDefault();const b=document.getElementById("b"),e=document.getElementById("e");b.disabled=true;e.textContent="";
try{const r=await fetch("api/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({usuario:document.getElementById("u").value.trim(),senha:document.getElementById("s").value})});
const d=await r.json().catch(()=>({}));if(r.ok){location.replace("./");return}e.textContent=d.message||"Não consegui entrar."}catch(x){e.textContent="Sem conexão com o servidor."}b.disabled=false});</script></body></html>`;

const tentativas = new Map(); // ip -> { n, ate }
app.get("/login", (req, res) => { if (!SENHA || sessaoValida(req)) return res.redirect("./"); res.set("Cache-Control", "no-store").type("html").send(PAGINA_LOGIN); });
app.post("/api/login", (req, res) => {
  const ip = req.ip || "?"; const t = tentativas.get(ip) || { n: 0, ate: 0 };
  if (t.ate > Date.now()) return res.status(429).json({ message: "Muitas tentativas. Espere 1 minuto." });
  const { usuario = "", senha = "" } = req.body || {};
  if (!SENHA || (igual(String(usuario).toLowerCase(), USUARIO.toLowerCase()) && igual(senha, SENHA))) { tentativas.delete(ip); criarSessao(res); return res.json({ ok: true }); }
  t.n++; if (t.n >= 5) { t.n = 0; t.ate = Date.now() + 60e3; } tentativas.set(ip, t);
  res.status(401).json({ message: "Usuário ou senha errados." });
});
app.post("/api/logout", (req, res) => { res.set("Set-Cookie", "ev_sessao=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax"); res.json({ ok: true }); });
app.use((req, res, next) => {
  if (!SENHA) return next();
  if (sessaoValida(req)) {
    // renova sozinho: quem usa o app não precisa entrar de novo
    const exp = +lerCookie(req, "ev_sessao").split(".")[0];
    if (exp - Date.now() < (SESSAO_DIAS - 7) * 864e5) criarSessao(res);
    return next();
  }
  // ainda aceita o login antigo (usuário:senha no cabeçalho), sem abrir a janelinha do navegador
  const h = req.headers.authorization || "";
  const [u, s] = Buffer.from(h.replace(/^Basic /, ""), "base64").toString().split(/:(.*)/s);
  if (h.startsWith("Basic ") && igual(u || "", USUARIO) && igual(s || "", SENHA)) return next();
  if (req.method === "GET" && (req.path === "/" || req.path.endsWith(".html"))) return res.redirect("login");
  res.set("X-Login", "1").status(401).json({ code: "login", message: "Entre de novo para continuar." });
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
// Começa uma montagem em segundo plano. Devolve { id, m, p } (a tela pergunta o andamento em /api/juntar/:id).
function iniciarMontagem({ clips, formato = "9:16", titulo = "novela", capricho = true }) {
  const nome = `${String(titulo).replace(/[^\wÀ-ú]+/g, "_").slice(0, 60) || "novela"}_${formato.replace(":", "x")}.mp4`;
  const id = crypto.randomUUID(); const m = { status: "run", nome }; montagens.set(id, m);
  juntando = true;
  // se a montagem caprichada falhar, tenta de novo do jeito simples (emenda direta, sem transição)
  const rapido = capricho && clips.every(c => !(+c.s > 0) && !(+c.e > 0));
  const p = (rapido ? juntarRapido(clips, formato).catch(e => { if (/mais disponível/.test(e.message)) throw e; console.error("Juntar rápido falhou, indo pelo caminho completo:", String(e.message).slice(-300)); return montar({ clips, formato, capricho }); }) : montar({ clips, formato, capricho })).catch(e => { if (!capricho || /mais disponível/.test(e.message)) throw e; console.error("Juntar (caprichado) falhou, tentando simples:", String(e.message).slice(-400)); return montar({ clips, formato, capricho: false }); }).then(r => { m.status = "done"; m.saida = r.saida; m.puladas = r.puladas; })
    .catch(e => { console.error("Juntar:", String(e.message).slice(-800)); m.status = "fail"; const det = String(e.message || "").trim().split("\n").filter(Boolean).slice(-1)[0] || ""; m.message = /mais disponível/.test(e.message) ? e.message : "Não consegui juntar os vídeos. Detalhe: " + det.slice(0, 160); })
    .finally(() => { juntando = false; setTimeout(() => montagens.delete(id), 3 * 3600e3); });
  return { id, m, p, nome };
}
app.post("/api/juntar", async (req, res) => {
  const { clips, formato = "9:16", titulo = "novela", capricho = true } = req.body || {};
  if (!Array.isArray(clips) || !clips.length) return res.status(400).json({ message: "Nenhum bloco para juntar." });
  if (juntando) return res.status(429).json({ message: "Já estou juntando outro vídeo. Espere terminar." });
  const { id, m, p, nome } = iniciarMontagem({ clips, formato, titulo, capricho });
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
        const r = await api("POST", "/v1/videos", corpoPedido({ prompt: it.prompt, duration_seconds: it.dur, aspect_ratio: it.fmt, conversation_id: it.convo, images: fotosFila.get(it.qid) || imagensReferencia(it.refId) }, true));
        it.jobId = r.id; it.status = "run"; fotosFila.delete(it.qid); salvarFila(); filaHist(it); seguir(it);
      } catch (e) { if (e.code === "daily_limit" || ehLimite(e.message)) { pausar(it, e.message); salvarFila(); break; } it.status = "fail"; it.erro = e.message || "Falha ao pedir a cena"; salvarFila(); }
    }
  } finally { girando = false; }
}
setInterval(girarFila, 15000); setTimeout(girarFila, 3000);
app.post("/api/fila", (req, res) => {
  const itens = (req.body && req.body.itens) || [];
  if (!Array.isArray(itens) || !itens.length || itens.length > 400) return res.status(400).json({ message: itens.length > 400 ? "Muitas cenas de uma vez (máx. 400)." : "Nada para gerar." });
  res.json(enfileirar(itens));
});
function enfileirar(itens) {
  const novos = itens.map(x => {
    const it = { qid: crypto.randomUUID(), convo: String(x.convo || "").slice(0, 64), key: String(x.key || x.convo || ""), title: String(x.title || "").slice(0, 120), idx: +x.idx || 0, label: String(x.label || "").slice(0, 60), prompt: String(x.prompt || "").slice(0, 5000), dur: +x.dur === 0 ? 0 : (+x.dur || 10), fmt: String(x.fmt || "9:16"), refId: x.refId ? idSeguro(x.refId) : undefined, status: "fila", criado: Date.now() };
    if (Array.isArray(x.images) && x.images.length) fotosFila.set(it.qid, x.images.slice(0, 3));
    return it;
  });
  fila.push(...novos); salvarFila(); girarFila();
  return novos;
}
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

app.get("/api/status", (req, res) => res.json({ ok: true, ia: !!temIA(), videoapi: !!chave() }));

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

// =====================================================================
// ---------- DIRETOR DE NOVELAS VIRAIS ----------
// Ideia → roteiro em JSON (clipes de 10s) → imagem de referência (âncora visual)
// → fila de cenas na VIDEOAPI (com a referência) → revisar/refazer → juntar com ffmpeg.
// Episódios ficam em dados/episodios, referências em dados/referencias.
// =====================================================================
const EPISODIOS = path.join(DATA, "episodios");
const REFERENCIAS = path.join(DATA, "referencias");
for (const d of [EPISODIOS, REFERENCIAS]) fs.mkdirSync(d, { recursive: true });
app.use("/referencias", express.static(REFERENCIAS, { maxAge: "30d" }));

const CENA_SEG = 10; // cada clipe tem 10s (duração aceita pela VIDEOAPI)
const DIR_FORMATOS = ["9:16", "16:9", "1:1"];
const DIR_CENAS = [4, 5, 6, 7, 8, 10, 12];

// Estilos de arte. "frutas" é o padrão (o "coração" do Diretor, pedido pela Jessica).
const ESTILOS = {
  frutas: {
    pt: "personagens de FRUTAS ANTROPOMÓRFICAS (rosto expressivo, olhos grandes, boca que fala, braços e pernas, às vezes roupas ou acessórios), estilo \"PIXAR SOMBRIO\": 3D hiper-realista, texturas detalhadas de casca, polpa e gotas, iluminação cinematográfica e dramática (Unreal Engine 5)",
    en: "dark Pixar-style 3D animation, anthropomorphic fruit characters with expressive faces, hyper-detailed fruit textures, Unreal Engine 5 render, cinematic dramatic lighting",
    ref: "Using the attached reference image, keep the exact same character designs, fruit colors, textures, accessories and set.",
    elenco: "o nome e a fruta de cada personagem + visual fixo em inglês (tipo de fruta, cor, tamanho, textura, olhos, acessório ou roupa marcante)",
  },
  realista: {
    pt: "pessoas reais, estética cinematográfica HIPER-REALISTA e DRAMÁTICA de novela premium: luz dura lateral, contraluz, sombras profundas, lentes de cinema, textura de pele real",
    en: "hyper-realistic cinematic live-action look, real Brazilian actors, dramatic high-contrast lighting, shallow depth of field",
    ref: "Using the attached reference image, keep the exact same faces, hair, clothing and set.",
    elenco: "nome + visual fixo em inglês (idade, rosto, cabelo, pele, figurino de cor marcante)",
  },
};
const estiloDe = e => ESTILOS[e] ? e : "frutas";

// O "coração" do Diretor: regras fixas da produção (vão em todo pedido à IA)
function regrasDiretor(estilo) {
  const E = ESTILOS[estiloDe(estilo)];
  return `Você é (Método ia) um Diretor de Cinema, Roteirista de Séries Virais e Engenheiro de Prompts Especialista em IA. O objetivo é criar uma "novela" de curtas virais para TikTok/Reels/Shorts, estrelando ${E.pt}.

REGRAS DO FLUXO
1. Você NÃO gera imagens nem vídeos: você é o diretor e escreve os roteiros e os prompts exatos em texto. Este app usa os seus prompts num gerador de imagem (pôster de calibragem e quadros) e num gerador de vídeo com áudio e sincronia labial nativos.
2. Estilo de arte obrigatório: formato vertical 9:16 (a não ser que o pedido diga outro), ${E.pt}.
3. Dinâmica: episódios curtos (cerca de 1 minuto), divididos em cenas dinâmicas de EXATAMENTE 10 segundos cada (o gerador de vídeo trabalha com 10s). Cada cena é UM plano contínuo, com UMA ação principal e falas que somem de 12 a 20 palavras (no máximo 2 falas), para caber com naturalidade: frase completa, sem atropelar a ação e sem ser cortada no fim.
4. O final de cada episódio TEM que ter um gancho (cliffhanger) BRUTAL com foco em ÁUDIO: corte seco com som alto (batida seca, impacto grave, porta batendo, vidro quebrando, notificação de celular, freada, trovão) para forçar o público a pedir a "Parte 2". Nunca resolva o mistério.
5. Elementos culturais: sempre inclua de forma sutil elementos brasileiros nos cenários (filtro de barro, cachorro caramelo, boteco com mesa de plástico, muro de tijolo baiano, azulejo português, garrafa térmica, rádio de pilha, varal, piso de caquinho, fio de poste, santinho na parede, toalha de crochê…) para gerar identificação e comentários. Varie o elemento entre as cenas.
6. NÃO existe narrador. Só os personagens falam, em português do Brasil, natural e com emoção.

IMAGEM DE CALIBRAGEM (ÂNCORA VISUAL)
- Existe um "Pôster Promocional" aprovado com os personagens principais lado a lado. Todo image_prompt e todo video_prompt começa com: "${E.ref}" e chama os personagens SEMPRE pelo mesmo nome e pela mesma descrição curta.

COMO ESCREVER CADA CENA
- resumo_cena: 1 frase em português do que acontece.
- image_prompt (INGLÊS): o quadro inicial da cena, usando a imagem de referência — enquadramento, quem está, onde, pose, luz, elemento brasileiro, formato.
- video_prompt (INGLÊS, UM ÚNICO BLOCO de texto corrido, sem listas): movimentos de câmera, a ação da cena, efeitos sonoros específicos de sound design (com o momento certo), a atmosfera da trilha e os diálogos EXATOS em português entre aspas duplas, com quem fala e a indicação de emoção entre parênteses — para o vídeo gerar o áudio e a sincronia labial nativamente (ex.: Banana Joana (furious, trembling voice) says: "Você mentiu pra mim esse tempo todo!"). Termine com "10 seconds, single continuous shot, ${E.en}, no subtitles, no on-screen text."
- Na cena de gancho, o video_prompt descreve o som final alto e o corte seco ("hard cut to black on the loud impact").`;
}
const REGRAS_DIRETOR = regrasDiretor("frutas");

// Esquema do JSON de saída (structured outputs)
const ESQUEMA_ROTEIRO = {
  type: "object", additionalProperties: false,
  required: ["titulo", "logline", "personagens", "referencia_prompt", "cenas"],
  properties: {
    titulo: { type: "string" },
    logline: { type: "string" },
    personagens: { type: "array", items: { type: "object", additionalProperties: false, required: ["nome", "visual"], properties: { nome: { type: "string" }, visual: { type: "string" } } } },
    referencia_prompt: { type: "string" },
    cenas: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["numero", "duracao_segundos", "resumo_cena", "e_gancho_final", "image_prompt", "video_prompt"],
        properties: {
          numero: { type: "integer" }, duracao_segundos: { type: "integer" }, resumo_cena: { type: "string" },
          e_gancho_final: { type: "boolean" }, image_prompt: { type: "string" }, video_prompt: { type: "string" },
        },
      },
    },
  },
};
const ESQUEMA_CENA = ESQUEMA_ROTEIRO.properties.cenas.items;

function pedidoRoteiro({ ideia, nCenas, formato, elenco, temReferencia, anterior, estilo }) {
  const E = ESTILOS[estiloDe(estilo)];
  return `Crie o roteiro de um episódio a partir desta ideia:
"""${String(ideia).slice(0, 4000)}"""
${elenco ? `\nPersonagens e cenário já definidos (respeite nomes e aparência):\n"""${String(elenco).slice(0, 2000)}"""\n` : ""}${anterior ? `\nEste episódio é a CONTINUAÇÃO direta. Resumo do episódio anterior e do gancho:\n"""${String(anterior).slice(0, 2000)}"""\nComece resolvendo o som/gancho anterior nos primeiros segundos.\n` : ""}
- Número de clipes: EXATAMENTE ${nCenas} (cada um com duracao_segundos = 10 e falas de 12 a 20 palavras no total). Total: ${nCenas * CENA_SEG} segundos.
- Formato: ${formato}.
- ${temReferencia ? "Já existe uma imagem de referência aprovada: escreva referencia_prompt mesmo assim (descrição em inglês do que ela deve mostrar), e faça todos os prompts se apoiarem nela." : "Ainda não existe imagem de referência: referencia_prompt é o prompt em INGLÊS para gerar essa imagem de calibragem — todos os personagens principais juntos, de corpo inteiro ou meio corpo, no cenário principal, com o visual fixo de cada um, " + E.en + ", formato " + formato + "."}
- personagens: ${E.elenco}.
- Só a última cena tem e_gancho_final = true.
- Português do Brasil em titulo, logline, resumo_cena e nas falas; inglês no resto dos prompts.

Responda somente com o JSON no esquema pedido.`;
}

// Texto para colar no ChatGPT quando a IA do servidor não está ligada
function pedidoParaColar(dados) {
  return `${regrasDiretor(dados.estilo)}\n\n${pedidoRoteiro(dados)}\n\nFormato do JSON (responda SÓ o JSON, sem texto antes ou depois):\n{"titulo":"","logline":"","personagens":[{"nome":"","visual":""}],"referencia_prompt":"","cenas":[{"numero":1,"duracao_segundos":10,"resumo_cena":"","e_gancho_final":false,"image_prompt":"","video_prompt":""}]}`;
}

// Gemini (ou outro modelo) pelo OpenRouter, quando OPENROUTER_API_KEY existe
async function iaJSONOpenRouter(prompt, esquema, estilo, simples, extra = {}) {
  let r;
  try {
    r = await fetch(`${process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1"}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${OR_KEY()}`, "Content-Type": "application/json", "X-Title": "Estudio Videos" },
      body: JSON.stringify({
        model: OR_MODELO,
        max_tokens: 16000,
        ...(extra.provider ? { provider: extra.provider } : {}),
        messages: [{ role: "system", content: extra.system || regrasDiretor(estilo) }, { role: "user", content: [...(extra.video ? [{ type: "video_url", video_url: { url: extra.video } }] : []), { type: "text", text: simples ? `${prompt}\n\nResponda SÓ com um JSON válido que siga este esquema:\n${JSON.stringify(esquema)}` : prompt }] }],
        response_format: simples ? { type: "json_object" } : { type: "json_schema", json_schema: { name: "resposta", strict: true, schema: esquema } },
      }),
      signal: AbortSignal.timeout(extra.video ? 300000 : 180000),
    });
  } catch { throw new ErroDiretor(502, "Sem conexão com a IA (OpenRouter). Tente de novo."); }
  const d = await r.json().catch(() => ({}));
  if (r.status === 400 && !simples) return iaJSONOpenRouter(prompt, esquema, estilo, true, extra); // modelo sem esquema estrito
  if (!r.ok) {
    const m = d && d.error && d.error.message ? String(d.error.message).slice(0, 200) : "";
    if (r.status === 401) throw new ErroDiretor(502, "Chave do OpenRouter inválida (OPENROUTER_API_KEY).");
    if (r.status === 402) throw new ErroDiretor(402, "Sem saldo no OpenRouter. Coloque créditos lá e tente de novo.");
    if (r.status === 429) throw new ErroDiretor(429, "A IA está ocupada agora. Tente de novo em 1 minuto.");
    throw new ErroDiretor(502, `A IA recusou (${r.status})${m ? ": " + m : ""}.`);
  }
  const ch = d.choices && d.choices[0];
  if (!ch) throw new ErroDiretor(502, "A IA não respondeu. Tente de novo.");
  if (ch.finish_reason === "length") throw new ErroDiretor(502, "O roteiro ficou grande demais. Peça menos cenas.");
  const c = ch.message && ch.message.content;
  const texto = Array.isArray(c) ? c.map(x => x.text || "").join("") : c;
  if (!texto) throw new ErroDiretor(422, "A IA recusou esta ideia. Mude o tema e tente de novo.");
  return lerJSON(texto);
}

async function iaJSON(prompt, esquema, estilo) {
  if (OR_KEY()) return iaJSONOpenRouter(prompt, esquema, estilo);
  const stream = ia.beta.messages.stream({
    model: IA_MODELO,
    max_tokens: 32000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: IA_ESFORCO, format: { type: "json_schema", schema: esquema } },
    system: regrasDiretor(estilo),
    messages: [{ role: "user", content: prompt }],
  });
  const msg = await stream.finalMessage();
  if (msg.stop_reason === "refusal") throw new ErroDiretor(422, "A IA recusou esta ideia. Mude o tema e tente de novo.");
  if (msg.stop_reason === "max_tokens") throw new ErroDiretor(502, "O roteiro ficou grande demais. Peça menos cenas.");
  const txt = msg.content.filter(b => b.type === "text").map(b => b.text).join("");
  return lerJSON(txt);
}
class ErroDiretor extends Error { constructor(status, message) { super(message); this.status = status; } }
function lerJSON(txt) {
  if (txt && typeof txt === "object") return txt;
  const t = String(txt || "").replace(/```(?:json)?/gi, "").trim();
  const m = t.match(/[\[{][\s\S]*[\]}]/);
  try { return JSON.parse(m ? m[0] : t); } catch { throw new ErroDiretor(400, "Não consegui ler o JSON do roteiro. Confira se copiou a resposta inteira."); }
}
const txt = (v, n = 5000) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
function normalizarCena(c, i, total) {
  return {
    numero: i + 1,
    duracao_segundos: CENA_SEG,
    resumo_cena: txt(c.resumo_cena || c.resumo, 400),
    e_gancho_final: i === total - 1,
    image_prompt: txt(c.image_prompt, 2000),
    video_prompt: txt(c.video_prompt, 3500),
  };
}
// Confere e arruma o roteiro (vindo da IA ou colado do ChatGPT)
function normalizarRoteiro(r) {
  if (Array.isArray(r)) r = { cenas: r };
  const cenas = Array.isArray(r && r.cenas) ? r.cenas.filter(c => c && (c.video_prompt || c.image_prompt)) : [];
  if (!cenas.length) throw new ErroDiretor(400, "O roteiro veio sem cenas.");
  if (cenas.length > 20) throw new ErroDiretor(400, "Roteiro com cenas demais (máx. 20).");
  return {
    titulo: txt(r.titulo, 120) || "Episódio",
    logline: txt(r.logline, 600),
    personagens: (Array.isArray(r.personagens) ? r.personagens : []).slice(0, 8).map(p => ({ nome: txt(p.nome, 60), visual: txt(p.visual, 600) })).filter(p => p.nome),
    referencia_prompt: txt(r.referencia_prompt, 2500),
    cenas: cenas.map((c, i) => normalizarCena(c, i, cenas.length)),
  };
}

// ---------- referências (imagem de calibragem) ----------
const REF_INDEX = path.join(REFERENCIAS, "index.json");
const lerRefs = () => { try { return JSON.parse(fs.readFileSync(REF_INDEX, "utf8")); } catch { return []; } };
const arqRef = id => path.join(REFERENCIAS, idSeguro(id) + ".jpg");
// Deixa a imagem leve (até 1280px, JPEG) para caber no limite de 4,5 MB do pedido da VIDEOAPI
async function normalizarImagem(entrada, saida) {
  await roda("ffmpeg", ["-y", "-i", entrada, "-frames:v", "1", "-vf", "scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease", "-q:v", "3", saida]);
}
async function salvarRef({ buffer, nome, origem, prompt }) {
  const id = "ref_" + Date.now().toString(36) + crypto.randomBytes(3).toString("hex");
  const tmp = path.join(TMP, id + ".src");
  await fsp.writeFile(tmp, buffer);
  try { await normalizarImagem(tmp, arqRef(id)); } finally { fsp.unlink(tmp).catch(() => {}); }
  const refs = lerRefs();
  const r = { id, nome: txt(nome, 80) || "Referência", origem, prompt: txt(prompt, 2500), criado: Date.now(), url: `referencias/${id}.jpg` };
  refs.unshift(r); await gravar(REF_INDEX, refs.slice(0, 200));
  return r;
}
// Usada pela fila: lê a referência do disco (não fica na memória, sobrevive a reinício)
function imagensReferencia(refId) {
  if (!refId) return undefined;
  try { return [{ mime_type: "image/jpeg", data_base64: fs.readFileSync(arqRef(refId)).toString("base64") }]; } catch { return undefined; }
}

app.get("/api/diretor/referencias", (req, res) => res.json(lerRefs().filter(r => fs.existsSync(arqRef(r.id)))));
app.post("/api/diretor/referencia", async (req, res) => {
  const b = req.body || {};
  try {
    if (b.modo === "enviar") {
      const data = String(b.data_base64 || "").replace(/^data:[^,]+,/, "");
      if (!/^image\/(png|jpe?g|webp)$/.test(b.mime_type || "") || data.length < 100) return res.status(400).json({ message: "Envie uma imagem PNG, JPG ou WEBP." });
      return res.json(await salvarRef({ buffer: Buffer.from(data, "base64"), nome: b.nome, origem: "enviada" }));
    }
    const prompt = txt(b.prompt, 4000);
    if (!prompt) return res.status(400).json({ message: "Escreva como a imagem de referência deve ser." });
    const formato = DIR_FORMATOS.includes(b.formato) ? b.formato : "9:16";
    // Pode partir de uma referência já aprovada (para ajustar sem perder os rostos)
    const base = imagensReferencia(b.baseRefId);
    const r = await api("POST", "/v1/images", corpoPedido({ prompt, aspect_ratio: formato, images: base }, false));
    const j = await Promise.race([acompanhar(r.id, "images"), sleep(180000).then(() => null)]) || await api("GET", `/v1/images/${encodeURIComponent(r.id)}`);
    if (!j || j.status !== "done") return res.status(502).json({ message: j && j.status === "failed" ? "A VIDEOAPI não conseguiu criar a imagem (créditos devolvidos). Tente de novo." : "A imagem está demorando. Tente de novo em 1 minuto." });
    const resp = await fetch(j.download_url || j.url); if (!resp.ok) throw new Error("Não consegui baixar a imagem (HTTP " + resp.status + ").");
    res.json(await salvarRef({ buffer: Buffer.from(await resp.arrayBuffer()), nome: b.nome, origem: "gerada", prompt }));
  } catch (e) { console.error("Referência:", e.message); res.status(e.status && e.status < 600 ? e.status : 500).json({ message: e.message || "Não consegui salvar a referência." }); }
});
app.post("/api/diretor/referencia/:id/excluir", async (req, res) => {
  const id = idSeguro(req.params.id);
  await gravar(REF_INDEX, lerRefs().filter(r => r.id !== id)); await fsp.unlink(arqRef(id)).catch(() => {});
  res.json({ ok: true });
});

// ---------- episódios ----------
const arqEp = id => path.join(EPISODIOS, idSeguro(id) + ".json");
function lerEp(id) { try { return JSON.parse(fs.readFileSync(arqEp(id), "utf8")); } catch { return null; } }
async function gravarEp(ep) { ep.atualizado = Date.now(); await gravar(arqEp(ep.id), ep); return ep; }
function novoEp({ roteiro, ideia, formato, refId, elenco, estilo }) {
  const id = "ep_" + Date.now().toString(36) + crypto.randomBytes(3).toString("hex");
  return { id, criado: Date.now(), ideia: txt(ideia, 4000), elenco: txt(elenco, 2000), formato, estilo: estiloDe(estilo), refId: refId || null, ...roteiro, cenas: roteiro.cenas.map(c => ({ ...c, tomadas: [], escolhida: null, aprovada: null })) };
}
// Situação ao vivo de cada tomada (vem da fila do servidor)
function comSituacao(ep) {
  const porQid = new Map(fila.map(x => [x.qid, x]));
  const cenas = ep.cenas.map(c => {
    const tomadas = (c.tomadas || []).map(t => {
      const f = porQid.get(t.qid) || {};
      const jobId = f.jobId || t.jobId || null;
      const status = f.status || t.status || "fail";
      return { ...t, jobId, status, erro: f.erro || t.erro || null, pausa: f.status === "fila" && pausaAte > Date.now() ? pausaAte : 0, local: status === "done" && jobId ? `videos/${encodeURIComponent(jobId)}.mp4` : null };
    });
    const prontas = tomadas.filter(t => t.status === "done");
    const escolhida = prontas.find(t => t.qid === c.escolhida) || prontas[prontas.length - 1] || null;
    const ultima = tomadas[tomadas.length - 1];
    const situacao = !ultima ? "nova" : ["fila", "enviando", "run"].includes(ultima.status) ? (ultima.status === "run" ? "gerando" : "fila") : ultima.status === "done" ? "pronta" : escolhida ? "pronta" : ultima.status === "cancelado" ? "nova" : "falhou";
    return { ...c, tomadas, situacao, escolhida: escolhida ? escolhida.qid : null, video: escolhida ? escolhida.local : null };
  });
  return { ...ep, cenas, referencia: ep.refId ? lerRefs().find(r => r.id === ep.refId) || null : null, custoCena: precoCena() };
}
// Guarda o estado final das tomadas no episódio (a fila apaga itens com mais de 5 dias)
function fixarTomadas(ep) {
  const porQid = new Map(fila.map(x => [x.qid, x]));
  for (const c of ep.cenas) for (const t of c.tomadas || []) { const f = porQid.get(t.qid); if (f) { t.status = f.status; t.jobId = f.jobId || t.jobId; t.erro = f.erro || null; } }
}
let precosVideo = null;
function precoCena() { const p = precosVideo || {}; return +(p["10"] ?? p[10]) || 10; }
api("GET", "/v1/key").then(k => { if (k && k.video_prices) precosVideo = k.video_prices; }).catch(() => {});

// Prompt final mandado à VIDEOAPI para uma cena
function promptVideo(ep, c) {
  const elenco = (ep.personagens || []).map(p => `${p.nome}: ${p.visual}`).join(" | ");
  const fmt = ep.formato === "16:9" ? "horizontal 16:9" : ep.formato === "1:1" ? "square 1:1" : "vertical 9:16";
  return [
    c.video_prompt,
    c.image_prompt ? `OPENING FRAME: ${c.image_prompt}` : "",
    elenco ? `FIXED CAST (never change their look): ${elenco}` : "",
    `RULES: ${fmt}, 10 seconds, one continuous shot, ${ESTILOS[estiloDe(ep.estilo || "realista")].en}, subtle Brazilian everyday details in the set. ${ep.refId ? "Match the attached reference image exactly for character designs, wardrobe and set. " : ""}Dialogue spoken in Brazilian Portuguese exactly as written in quotes. No narrator, no subtitles, no on-screen text, no watermark.${c.e_gancho_final ? " CLIFFHANGER: end on a sudden loud sound (hard impact) and a hard cut to black." : ""}`,
  ].filter(Boolean).join("\n\n").slice(0, 5000);
}
function mandarCenas(ep, numeros) {
  const itens = [], alvo = [];
  for (const c of ep.cenas) {
    if (!numeros.includes(c.numero)) continue;
    itens.push({ convo: ep.id, key: ep.id, title: ep.titulo, idx: c.numero - 1, label: `Cena ${c.numero}${c.e_gancho_final ? " (gancho)" : ""}`, prompt: promptVideo(ep, c), dur: CENA_SEG, fmt: ep.formato, refId: ep.refId || undefined });
    alvo.push(c);
  }
  const novos = itens.length ? enfileirar(itens) : [];
  novos.forEach((n, i) => { alvo[i].tomadas = [...(alvo[i].tomadas || []), { qid: n.qid, criado: n.criado, prompt: n.prompt }]; alvo[i].aprovada = null; });
  return novos.length;
}
function exigeEp(req, res) { const ep = lerEp(req.params.id); if (!ep) res.status(404).json({ message: "Episódio não encontrado." }); return ep; }
function exigeCena(ep, req, res) { const c = ep.cenas.find(x => x.numero === +req.params.n); if (!c) res.status(404).json({ message: "Cena não encontrada." }); return c; }
const responde = (res, e, onde) => { console.error(onde + ":", e?.message || e); res.status(e.status && e.status < 600 ? e.status : 502).json({ message: e instanceof ErroDiretor ? e.message : erroIA(e) }); };

// Roteiro pela IA do servidor (ou o texto para colar no ChatGPT, se ela estiver desligada)
app.post("/api/diretor/roteiro", async (req, res) => {
  const b = req.body || {};
  const elenco = Array.isArray(b.personagens) && b.personagens.length ? b.personagens.map(p => `${txt(p.nome, 60)}: ${txt(p.visual, 600)}`).join("\n") : b.elenco;
  const dados = { ideia: txt(b.ideia, 4000), nCenas: DIR_CENAS.includes(+b.nCenas) ? +b.nCenas : 6, formato: DIR_FORMATOS.includes(b.formato) ? b.formato : "9:16", elenco: txt(elenco, 2000), temReferencia: !!b.refId, anterior: txt(b.anterior, 2000), estilo: estiloDe(b.estilo) };
  if (!dados.ideia) return res.status(400).json({ message: "Escolha ou escreva a ideia do episódio." });
  if (!temIA()) return res.status(409).json({ semIA: true, pedido: pedidoParaColar(dados), message: "A IA do servidor está desligada: coloque a OPENROUTER_API_KEY no Dokploy." });
  try {
    const roteiro = normalizarRoteiro(await iaJSON(pedidoRoteiro(dados), ESQUEMA_ROTEIRO, dados.estilo));
    // personagens definidos no pôster valem mais que os que a IA reescreveu
    if (Array.isArray(b.personagens) && b.personagens.length) roteiro.personagens = b.personagens.slice(0, 8).map(p => ({ nome: txt(p.nome, 60), visual: txt(p.visual, 600) })).filter(p => p.nome);
    const ep = await gravarEp(novoEp({ roteiro, ideia: dados.ideia, formato: dados.formato, refId: b.refId && fs.existsSync(arqRef(b.refId)) ? idSeguro(b.refId) : null, elenco: dados.elenco, estilo: dados.estilo }));
    res.json(comSituacao(ep));
  } catch (e) { responde(res, e, "Diretor roteiro"); }
});


// PASSO 1 — 3 ideias de enredo (protagonista, antagonista e conflito)
const ESQUEMA_IDEIAS = { type: "object", additionalProperties: false, required: ["ideias"], properties: { ideias: { type: "array", items: { type: "object", additionalProperties: false, required: ["titulo", "resumo", "protagonista", "antagonista", "conflito", "comeco", "meio", "fim"], properties: { titulo: { type: "string" }, resumo: { type: "string" }, protagonista: { type: "string" }, antagonista: { type: "string" }, conflito: { type: "string" }, comeco: { type: "string" }, meio: { type: "string" }, fim: { type: "string" } } } } } };
const normIdeia = i => ({ titulo: txt(i.titulo, 120), resumo: txt(i.resumo, 600), protagonista: txt(i.protagonista, 200), antagonista: txt(i.antagonista, 200), conflito: txt(i.conflito, 300), comeco: txt(i.comeco, 1200), meio: txt(i.meio, 1200), fim: txt(i.fim, 1200) });
const HISTORIA_TODA = "comeco, meio e fim: a HISTÓRIA COMPLETA contada em 3 partes, cada uma com 2 a 4 frases (quem, onde, o que acontece, o que dizem de mais forte). Começo apresenta a situação e o problema; meio traz a virada e o confronto; fim fecha a história de forma clara e termina num gancho forte para o próximo episódio";
app.post("/api/diretor/ideias", async (req, res) => {
  const b = req.body || {}; const estilo = estiloDe(b.estilo);
  if (!temIA()) return res.status(409).json({ semIA: true, message: "A IA do servidor está desligada: coloque a OPENROUTER_API_KEY no Dokploy." });
  try {
    const r = await iaJSON(`PASSO 1 — A IDEIA. Crie EXATAMENTE 3 ideias diferentes de enredos curtos e dramáticos (estilo novela ou thriller)${estilo === "frutas" ? " envolvendo frutas antropomórficas" : ""}.${b.tema ? `\nTema ou pedido da diretora: """${txt(b.tema, 1500)}"""` : ""}${b.evitar ? `\nNão repita estas ideias: ${txt(b.evitar, 1500)}` : ""}
Para cada ideia: titulo curto e chamativo; resumo de 3 linhas (3 frases curtas); protagonista (nome + quem é); antagonista (nome + quem é); conflito (o grande conflito em 1 frase); ${HISTORIA_TODA}. Tudo em português do Brasil.`, ESQUEMA_IDEIAS, estilo);
    const ideias = (r.ideias || []).slice(0, 3).map(normIdeia);
    if (!ideias.length) throw new ErroDiretor(502, "A IA não mandou ideias. Tente de novo.");
    res.json({ ideias });
  } catch (e) { responde(res, e, "Diretor ideias"); }
});

// ---------- Analisar uma novela que viralizou (link ou vídeo enviado) ----------
const ESQUEMA_ANALISE = { type: "object", additionalProperties: false, required: ["estilo_video", "resumo", "por_que_viralizou", "gancho_inicial", "gancho_final", "falas", "ideias"], properties: {
  estilo_video: { type: "string", enum: ["frutas", "realista"] }, resumo: { type: "string" }, por_que_viralizou: { type: "array", items: { type: "string" } }, gancho_inicial: { type: "string" }, gancho_final: { type: "string" },
  falas: { type: "array", items: { type: "object", additionalProperties: false, required: ["personagem", "fala"], properties: { personagem: { type: "string" }, fala: { type: "string" } } } },
  ideias: ESQUEMA_IDEIAS.properties.ideias } };
function idYoutube(u) {
  try {
    const x = new URL(u); const h = x.hostname.replace(/^(www|m)\./, "");
    if (h === "youtu.be") return x.pathname.slice(1, 12);
    if (h === "youtube.com" || h === "music.youtube.com") return x.searchParams.get("v") || (x.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{6,})/) || [])[1] || null;
  } catch {}
  return null;
}
const MAX_VIDEO_MB = 20;
const SISTEMA_ANALISE = `Você é (Método ia) um Diretor de Cinema e Roteirista de Séries Virais para TikTok/Reels/Shorts. Você assiste novelinhas curtas que viralizaram, explica com clareza por que funcionaram e cria novas histórias com a mesma fórmula, sempre com começo, meio e fim e um gancho forte no final. Sem narrador: só os personagens falam, em português do Brasil. Mantenha sempre o mesmo universo visual do vídeo analisado (pessoas reais continuam pessoas reais; frutas continuam frutas).`;
// deixa o vídeo pequeno (480p, até 3 min) para mandar à IA
async function videoParaIA(entrada) {
  const saida = entrada + ".ia.mp4";
  await rodaVideo(entrada, saida);
  const buf = await fsp.readFile(saida); fsp.rm(saida, { force: true }).catch(() => {});
  if (buf.length > MAX_VIDEO_MB * 1024 * 1024) throw new ErroDiretor(413, "O vídeo é grande demais. Mande um trecho menor (até 3 minutos).");
  return `data:video/mp4;base64,${buf.toString("base64")}`;
}
async function rodaVideo(entrada, saida) {
  try { await roda("ffmpeg", ["-hide_banner", "-y", "-i", entrada, "-t", "180", "-vf", "scale=-2:480", "-r", "24", "-c:v", "libx264", "-preset", "veryfast", "-crf", "32", "-c:a", "aac", "-b:a", "64k", "-ac", "1", "-movflags", "+faststart", saida]); }
  catch { throw new ErroDiretor(422, "Não consegui ler esse vídeo. Tente outro arquivo (MP4)."); }
}
async function baixarLink(link, pasta) {
  const modelo = path.join(pasta, "video.%(ext)s");
  try {
    await roda(process.env.YTDLP || "yt-dlp", ["--no-playlist", "--no-warnings", "-f", "b[height<=720][ext=mp4]/b[height<=720]/b", "--max-filesize", "150M", "-o", modelo, link]);
  } catch (e) {
    if (e.code === "ENOENT") throw new ErroDiretor(501, "O servidor ainda não sabe baixar vídeos desse site. Faça Deploy de novo ou envie o arquivo do vídeo.");
    throw new ErroDiretor(422, "Não consegui baixar esse link (o site pode pedir login). Baixe o vídeo no celular e envie o arquivo.");
  }
  const f = (await fsp.readdir(pasta)).find(n => n.startsWith("video."));
  if (!f) throw new ErroDiretor(422, "Não consegui baixar esse link. Envie o arquivo do vídeo.");
  return path.join(pasta, f);
}
// vídeo enviado do celular: corpo cru (até 200 MB), opções na URL
app.post("/api/diretor/analisar-arquivo", express.raw({ type: () => true, limit: "200mb" }), (req, res) => analisar(req, res, { estilo: req.query.estilo, tema: req.query.tema, arquivo: req.body }));
app.post("/api/diretor/analisar", (req, res) => analisar(req, res, req.body || {}));
async function analisar(req, res, b) {
  const estilo = estiloDe(b.estilo);
  if (!OR_KEY()) return res.status(409).json({ semIA: true, message: "Para analisar vídeos, coloque a OPENROUTER_API_KEY (Gemini) no Dokploy." });
  const link = txt(b.link, 500);
  if (!link && !(b.arquivo && b.arquivo.length)) return res.status(400).json({ message: "Cole um link ou envie um vídeo." });
  if (link && !/^https?:\/\//i.test(link)) return res.status(400).json({ message: "Esse link não parece válido. Ele começa com https://" });
  const pasta = await fsp.mkdtemp(path.join(DATA, "tmp-analise-"));
  try {
    let video, provider;
    const yt = link && idYoutube(link);
    if (yt) { video = `https://www.youtube.com/watch?v=${yt}`; provider = { only: ["google-ai-studio"] }; }
    else if (link) video = await videoParaIA(await baixarLink(link, pasta));
    else {
      const f = path.join(pasta, "enviado"); await fsp.writeFile(f, b.arquivo);
      video = await videoParaIA(f);
    }
    const r = await iaJSONOpenRouter(`ANÁLISE DE NOVELINHA VIRAL. Assista ao vídeo anexado (uma novelinha curta que viralizou) e responda em português do Brasil:
- resumo: a história em 2 ou 3 frases.
- por_que_viralizou: de 4 a 6 motivos concretos (gancho dos primeiros segundos, emoção, conflito, ritmo, falas marcantes, virada, gancho final, elementos visuais), cada um em 1 frase curta.
- gancho_inicial: o que prende nos primeiros 3 segundos.
- gancho_final: como termina e por que dá vontade de ver o próximo.
- falas: as falas principais na ordem, com quem fala (transcreva o que ouvir; se não houver falas, descreva as ações principais).
- estilo_video: "frutas" se os personagens são frutas (ou objetos/animais em animação 3D); "realista" se são pessoas reais.
- ideias: EXATAMENTE 3, no MESMO universo do vídeo (se é realista com pessoas, as ideias são realistas com pessoas; se é com frutas, são com frutas). Não troque o universo.
  • Ideia 1: a MESMA história do vídeo, recontada com título novo, nomes novos, cenário e detalhes diferentes e falas novas (mesma estrutura, mesmos ganchos, mesma emoção).
  • Ideias 2 e 3: mais diferentes — outra história, usando a mesma fórmula que fez o vídeo viralizar.
  Para cada uma: titulo curto e chamativo; resumo de 3 frases curtas; protagonista (nome + quem é); antagonista (nome + quem é); conflito (1 frase); ${HISTORIA_TODA}.${b.tema ? `\nPedido da diretora para as ideias: """${txt(b.tema, 1000)}"""` : ""}`, ESQUEMA_ANALISE, estilo, false, { video, provider, system: SISTEMA_ANALISE });
    const lim = (a, n, f) => (Array.isArray(a) ? a : []).slice(0, n).map(f);
    const out = {
      resumo: txt(r.resumo, 800), gancho_inicial: txt(r.gancho_inicial, 400), gancho_final: txt(r.gancho_final, 400),
      por_que_viralizou: lim(r.por_que_viralizou, 8, x => txt(x, 300)).filter(Boolean),
      falas: lim(r.falas, 40, f => ({ personagem: txt(f && f.personagem, 60), fala: txt(f && f.fala, 400) })).filter(f => f.fala),
      estilo: r.estilo_video === "frutas" ? "frutas" : "realista",
      ideias: lim(r.ideias, 3, normIdeia),
    };
    if (!out.ideias.length) throw new ErroDiretor(502, "A IA não mandou as variações. Tente de novo.");
    res.json(out);
  } catch (e) { responde(res, e, "Diretor analisar"); }
  finally { fsp.rm(pasta, { recursive: true, force: true }).catch(() => {}); }
}
// PASSO 2 — prompt do Pôster Promocional (imagem de calibragem) com os personagens lado a lado
const ESQUEMA_POSTER = { type: "object", additionalProperties: false, required: ["poster_prompt", "personagens"], properties: { poster_prompt: { type: "string" }, personagens: ESQUEMA_ROTEIRO.properties.personagens } };
app.post("/api/diretor/poster", async (req, res) => {
  const b = req.body || {}; const estilo = estiloDe(b.estilo); const formato = DIR_FORMATOS.includes(b.formato) ? b.formato : "9:16";
  if (!temIA()) return res.status(409).json({ semIA: true, message: "A IA do servidor está desligada: coloque a OPENROUTER_API_KEY no Dokploy." });
  if (!txt(b.ideia)) return res.status(400).json({ message: "Escolha uma ideia primeiro." });
  try {
    const r = await iaJSON(`PASSO 2 — A IMAGEM DE CALIBRAGEM. A ideia escolhida foi:
"""${txt(b.ideia, 2000)}"""
Crie um "Prompt de Imagem" detalhado, em inglês, para gerar um "Pôster Promocional" no formato ${formato}: os personagens principais LADO A LADO, de corpo inteiro, com o design de cada um bem claro (é a referência visual de todo o episódio), no cenário principal com 1 ou 2 elementos brasileiros sutis, ${ESTILOS[estilo].en}. Sem texto escrito na imagem.
Liste também os personagens: ${ESTILOS[estilo].elenco}.`, ESQUEMA_POSTER, estilo);
    res.json({ poster_prompt: txt(r.poster_prompt, 3500), personagens: (r.personagens || []).slice(0, 8).map(p => ({ nome: txt(p.nome, 60), visual: txt(p.visual, 600) })).filter(p => p.nome) });
  } catch (e) { responde(res, e, "Diretor pôster"); }
});

// ---------- modo "Eu escrevo, o app monta" (sem IA) ----------
// A diretora escreve o que acontece e as falas de cada clipe; o servidor monta os prompts em inglês
// com as regras fixas. "variacao" muda câmera, luz e elemento brasileiro ao regenerar.
const CAMERAS = ["slow push-in towards the faces", "handheld close-up following the action", "low angle slow dolly forward", "over-the-shoulder shot with rack focus", "slow orbit around the characters", "static wide shot that pushes in at the end", "whip pan between the two characters", "tight close-up on the eyes, then pull back"];
const LUZES = ["hard side light with deep shadows", "warm practical lamp light against a dark background", "cold window light cutting through the room", "flickering fluorescent light", "golden late-afternoon light through blinds", "single bare bulb, strong contrast", "neon from the street mixing with warm interior light"];
const BRASIL = ["a clay water filter (filtro de barro) on the counter", "a caramel street dog (vira-lata caramelo) lying nearby", "an exposed Brazilian hollow brick wall (tijolo baiano)", "a plastic table with beer bottles like a boteco", "Portuguese-style blue tiles on the wall", "a crocheted tablecloth and a coffee thermos", "a small saint figure and a calendar on the wall", "a clothesline with colorful clothes in the background", "an old battery radio playing softly", "tangled electric wires on a street pole outside the window"];
const TRILHAS = ["low tense strings", "slow dramatic piano", "deep suspense drone", "melancholic cello", "distant samba from a neighbor's radio, almost muffled", "soft pulsing synth of tension"];
const SONS_GANCHO = { batida: "a sudden loud dry hit (batida seca)", impacto: "a heavy deep cinematic impact boom", notificacao: "a loud phone notification sound", porta: "a door slamming violently", vidro: "a glass shattering on the floor", freada: "a car braking sharply", trovao: "a sudden thunderclap" };
const pegar = (lista, i) => lista[((i % lista.length) + lista.length) % lista.length];
function lerPersonagens(t) {
  return String(t || "").split(/\n+/).map(l => l.trim()).filter(Boolean).map(l => {
    const m = l.match(/^([^:–-]{1,40})\s*[:–-]\s*(.+)$/);
    return m ? { nome: txt(m[1].replace(/^[-*•]\s*/, ""), 60), visual: txt(m[2], 600) } : { nome: txt(l, 60), visual: "" };
  }).filter(p => p.nome).slice(0, 8);
}
// "Nome (emoção): fala" → Nome (emoção) says in Brazilian Portuguese: "fala"
function lerFalas(t) {
  return String(t || "").split(/\n+/).map(l => l.trim()).filter(Boolean).map(l => {
    const m = l.match(/^([^:("]{1,40}?)\s*(?:\(([^)]{1,40})\))?\s*:\s*(.+)$/);
    if (!m) return { quem: "", emocao: "", fala: l.replace(/^["“]|["”]$/g, "") };
    return { quem: m[1].trim(), emocao: (m[2] || "").trim(), fala: m[3].trim().replace(/^["“]|["”]$/g, "") };
  });
}
const palavras = t => (String(t || "").match(/[\p{L}\p{N}]+/gu) || []).length;
function montarCenaManual(ep, c, i, total, variacao) {
  const v = i + (variacao || 0) * 3;
  const pers = ep.personagens || [];
  const falas = lerFalas(c.falas);
  const texto = `${c.acao || ""} ${c.falas || ""}`.toLowerCase();
  const emCena = pers.filter(p => texto.includes(p.nome.toLowerCase()));
  const quem = (emCena.length ? emCena : pers.slice(0, 2)).map(p => p.nome).join(" and ") || "the characters";
  const cenario = ep.cenario || "a simple Brazilian home";
  const elemento = pegar(BRASIL, v + (variacao || 0));
  const luz = pegar(LUZES, v);
  const gancho = i === total - 1;
  const fmt = ep.formato === "16:9" ? "horizontal 16:9" : ep.formato === "1:1" ? "square 1:1" : "vertical 9:16";
  const ditas = falas.map(f => f.quem ? `${f.quem} (${f.emocao || "emotional"}) says in Brazilian Portuguese: "${f.fala}"` : `someone says in Brazilian Portuguese: "${f.fala}"`).join(" Then ");
  const som = SONS_GANCHO[c.som] || SONS_GANCHO.batida;
  const E = ESTILOS[estiloDe(ep.estilo || "realista")];
  const ref = E.ref;
  const image_prompt = `${ref} Opening frame of the scene: ${c.acao || "a tense moment"} (scene described in Portuguese). On screen: ${quem}. Set: ${cenario}, with ${elemento}. ${luz}. ${fmt}, ${E.en}, still frame, shallow depth of field.`;
  const video_prompt = `${ref} ${pegar(CAMERAS, v)}. Action (described in Portuguese): ${c.acao || (i > 0 ? "direct continuation of the previous moment, same place and same characters, reacting to what was just said" : "the characters face each other in silence")}. Set: ${cenario}, with ${elemento}, ${luz}. ${ditas ? ditas + "." : "No dialogue, only expressions and breathing."} Leave about one second without dialogue at the start so the line fits naturally. Sound design: real room ambience, footsteps, breathing and small object sounds timed with the action. Music atmosphere: ${pegar(TRILHAS, v)}.${gancho ? ` CLIFFHANGER: in the very last second, ${som}, and a hard cut to black on the loud sound, leaving the mystery open for Part 2.` : ""} 10 seconds, single continuous shot, ${E.en}, no subtitles, no on-screen text.`;
  const resumo = txt(c.acao, 400) || (falas[0] ? `${falas[0].quem || "Fala"}: ${falas[0].fala}` : `Clipe ${i + 1}`);
  return { numero: i + 1, duracao_segundos: CENA_SEG, resumo_cena: resumo, e_gancho_final: gancho, image_prompt: txt(image_prompt, 2000), video_prompt: txt(video_prompt, 3500), acao: txt(c.acao, 600), falas: String(c.falas || "").slice(0, 800), som: c.som || "batida", palavras: palavras(falas.map(f => f.fala).join(" ")) };
}
function montarManual(b) {
  const clipes = (Array.isArray(b.clipes) ? b.clipes : []).slice(0, 20).filter(c => c && (String(c.acao || "").trim() || String(c.falas || "").trim()));
  if (!clipes.length) throw new ErroDiretor(400, "Escreva pelo menos um clipe (o que acontece ou a fala).");
  const formato = DIR_FORMATOS.includes(b.formato) ? b.formato : "9:16";
  const personagens = lerPersonagens(b.personagens);
  const cenario = txt(b.cenario, 600);
  const estilo = estiloDe(b.estilo);
  const base = { formato, personagens, cenario, estilo };
  const cenas = clipes.map((c, i) => montarCenaManual(base, c, i, clipes.length, 0));
  const fmt = formato === "16:9" ? "horizontal 16:9" : formato === "1:1" ? "square 1:1" : "vertical 9:16";
  return {
    titulo: txt(b.titulo, 120) || "Episódio",
    logline: "",
    personagens, cenario, estilo, manual: true,
    referencia_prompt: `Promotional poster, ${fmt}, ${ESTILOS[estilo].en}. ${personagens.length ? personagens.map(p => `${p.nome}: ${p.visual || (estilo === "frutas" ? "anthropomorphic fruit character" : "Brazilian, natural look")}`).join(". ") + "." : "The main characters of a Brazilian telenovela."} All main characters side by side, full body, in ${cenario || "a simple Brazilian home"}, with ${BRASIL[0]} and ${BRASIL[2]}. Clear design of every character, no text.`,
    cenas,
  };
}
app.post("/api/diretor/manual", async (req, res) => {
  const b = req.body || {};
  try {
    const roteiro = montarManual(b);
    const ep = novoEp({ roteiro, ideia: "", estilo: roteiro.estilo, formato: DIR_FORMATOS.includes(b.formato) ? b.formato : "9:16", refId: b.refId && fs.existsSync(arqRef(b.refId)) ? idSeguro(b.refId) : null });
    res.json(comSituacao(await gravarEp(ep)));
  } catch (e) { responde(res, e, "Diretor manual"); }
});

app.post("/api/diretor/pedido", (req, res) => {
  const b = req.body || {};
  res.json({ pedido: pedidoParaColar({ ideia: txt(b.ideia, 4000) || "(escreva aqui a ideia)", nCenas: DIR_CENAS.includes(+b.nCenas) ? +b.nCenas : 6, formato: DIR_FORMATOS.includes(b.formato) ? b.formato : "9:16", elenco: txt(b.elenco, 2000), temReferencia: !!b.refId, anterior: txt(b.anterior, 2000) }) });
});
// JSON colado do ChatGPT
app.post("/api/diretor/importar", async (req, res) => {
  const b = req.body || {};
  try {
    const roteiro = normalizarRoteiro(lerJSON(b.json));
    const formato = DIR_FORMATOS.includes(b.formato) ? b.formato : "9:16";
    const ep = await gravarEp(novoEp({ roteiro, ideia: b.ideia, formato, refId: b.refId && fs.existsSync(arqRef(b.refId)) ? idSeguro(b.refId) : null, elenco: b.elenco }));
    res.json(comSituacao(ep));
  } catch (e) { responde(res, e, "Diretor importar"); }
});

app.get("/api/diretor/episodios", (req, res) => {
  const lista = fs.readdirSync(EPISODIOS).filter(f => f.endsWith(".json")).map(f => lerEp(f.slice(0, -5))).filter(Boolean)
    .sort((a, b) => (b.atualizado || b.criado) - (a.atualizado || a.criado)).slice(0, 100)
    .map(ep => { const s = comSituacao(ep); return { id: ep.id, titulo: ep.titulo, criado: ep.criado, cenas: s.cenas.length, prontas: s.cenas.filter(c => c.situacao === "pronta").length, formato: ep.formato }; });
  res.json(lista);
});
app.get("/api/diretor/episodios/:id", async (req, res) => { const ep = exigeEp(req, res); if (!ep) return; fixarTomadas(ep); await gravar(arqEp(ep.id), ep).catch(() => {}); res.json(comSituacao(ep)); });
// Salva edições (título, referência, textos das cenas)
app.post("/api/diretor/episodios/:id", async (req, res) => {
  const ep = exigeEp(req, res); if (!ep) return;
  const b = req.body || {};
  if (b.titulo != null) ep.titulo = txt(b.titulo, 120) || ep.titulo;
  if (b.refId !== undefined) ep.refId = b.refId && fs.existsSync(arqRef(b.refId)) ? idSeguro(b.refId) : null;
  if (Array.isArray(b.personagens)) ep.personagens = b.personagens.slice(0, 8).map(p => ({ nome: txt(p.nome, 60), visual: txt(p.visual, 600) })).filter(p => p.nome);
  for (const e of Array.isArray(b.cenas) ? b.cenas : []) {
    const c = ep.cenas.find(x => x.numero === +e.numero); if (!c) continue;
    for (const k of ["resumo_cena", "image_prompt", "video_prompt"]) if (e[k] != null) c[k] = txt(e[k], k === "video_prompt" ? 3500 : 2000);
    // modo manual: mudou o que acontece, as falas ou o som → monta os prompts de novo (grátis)
    if (ep.manual && (e.acao != null || e.falas != null || e.som != null)) {
      if (e.acao != null) c.acao = txt(e.acao, 600); if (e.falas != null) c.falas = String(e.falas).slice(0, 800); if (e.som != null) c.som = String(e.som).slice(0, 20);
      Object.assign(c, montarCenaManual(ep, c, c.numero - 1, ep.cenas.length, c.variacao || 0), { numero: c.numero });
    }
  }
  if (ep.manual && Array.isArray(b.personagens)) ep.cenas.forEach((c, i) => Object.assign(c, montarCenaManual(ep, c, i, ep.cenas.length, c.variacao || 0), { numero: c.numero }));
  res.json(comSituacao(await gravarEp(ep)));
});
// Exclui o episódio: cancela o que ainda está na fila, apaga os vídeos guardados e tira do Histórico
app.post("/api/diretor/episodios/:id/excluir", async (req, res) => {
  const ep = lerEp(req.params.id);
  if (ep) {
    for (const it of fila) if (it.convo === ep.id && it.status === "fila") it.status = "cancelado";
    salvarFila();
    const porQid = new Map(fila.map(x => [x.qid, x]));
    const ids = ep.cenas.flatMap(c => (c.tomadas || []).map(t => (porQid.get(t.qid) || {}).jobId || t.jobId)).filter(Boolean);
    for (const i of ids) { await fsp.unlink(arquivoVideo(i)).catch(() => {}); for (const fm of Object.keys(TAM)) await fsp.unlink(arqPronto(i, fm)).catch(() => {}); }
    const r = lerRem(); r.keys = [...new Set([...r.keys, ep.id])]; r.ids = [...new Set([...r.ids, ...ids])].slice(-5000);
    await gravar(REMOVIDOS, r).catch(() => {}); await gravar(HIST, filtrar(lerHistBruto())).catch(() => {});
  }
  await fsp.unlink(arqEp(req.params.id)).catch(() => {});
  res.json({ ok: true });
});

// Gera as cenas (todas as que ainda não têm vídeo, ou só as números pedidos)
app.post("/api/diretor/episodios/:id/gerar", async (req, res) => {
  const ep = exigeEp(req, res); if (!ep) return;
  const atual = comSituacao(ep);
  const pedidas = Array.isArray(req.body && req.body.numeros) ? req.body.numeros.map(Number) : null;
  const numeros = atual.cenas.filter(c => pedidas ? pedidas.includes(c.numero) && !["fila", "gerando"].includes(c.situacao) : ["nova", "falhou"].includes(c.situacao)).map(c => c.numero);
  if (!numeros.length) return res.status(400).json({ message: "Não há cena para gerar." });
  const n = mandarCenas(ep, numeros); await gravarEp(ep);
  res.json({ enviadas: n, custo: n * precoCena(), episodio: comSituacao(ep) });
});
// Refaz uma cena (com os textos novos, se vierem)
app.post("/api/diretor/episodios/:id/cena/:n/refazer", async (req, res) => {
  const ep = exigeEp(req, res); if (!ep) return; const c = exigeCena(ep, req, res); if (!c) return;
  const b = req.body || {};
  for (const k of ["resumo_cena", "image_prompt", "video_prompt"]) if (b[k] != null && String(b[k]).trim()) c[k] = txt(b[k], k === "video_prompt" ? 3500 : 2000);
  mandarCenas(ep, [c.numero]); c.escolhida = null; await gravarEp(ep);
  res.json(comSituacao(ep));
});
// Pede à IA para reescrever só esta cena, seguindo uma correção
app.post("/api/diretor/episodios/:id/cena/:n/reescrever", async (req, res) => {
  const ep = exigeEp(req, res); if (!ep) return; const c = exigeCena(ep, req, res); if (!c) return;
  const notaDada = txt((req.body || {}).nota, 1000);
  if (ep.manual && (!temIA() || !notaDada)) {
    c.variacao = (c.variacao || 0) + 1;
    Object.assign(c, montarCenaManual(ep, c, c.numero - 1, ep.cenas.length, c.variacao), { numero: c.numero });
    return res.json(comSituacao(await gravarEp(ep)));
  }
  const nota = notaDada || "Escreva uma versão nova e melhor desta cena, com outra ação e outro enquadramento, mantendo a história, os personagens e o papel da cena no episódio.";
  if (!temIA()) return res.status(409).json({ message: "A IA do servidor está desligada. Edite o prompt à mão e toque em Refazer." });
  try {
    const contexto = ep.cenas.map(x => `${x.numero}. ${x.resumo_cena}${x.e_gancho_final ? " (GANCHO)" : ""}`).join("\n");
    const novo = await iaJSON(`Episódio "${ep.titulo}". Personagens: ${(ep.personagens || []).map(p => `${p.nome} = ${p.visual}`).join(" | ")}.
Cenas do episódio:
${contexto}

Reescreva SOMENTE a cena ${c.numero}${c.e_gancho_final ? " (é o gancho final)" : ""}. Versão atual:
${JSON.stringify({ resumo_cena: c.resumo_cena, image_prompt: c.image_prompt, video_prompt: c.video_prompt })}

Correção pedida pela diretora: """${nota}"""
Mantenha numero=${c.numero}, duracao_segundos=10, falas de 12 a 20 palavras, e_gancho_final=${c.e_gancho_final}. Responda só com o JSON da cena.`, ESQUEMA_CENA, ep.estilo || "realista");
    const n = normalizarCena(novo, c.numero - 1, ep.cenas.length);
    Object.assign(c, { resumo_cena: n.resumo_cena || c.resumo_cena, image_prompt: n.image_prompt || c.image_prompt, video_prompt: n.video_prompt || c.video_prompt });
    res.json(comSituacao(await gravarEp(ep)));
  } catch (e) { responde(res, e, "Diretor reescrever"); }
});
// Escolhe qual tomada vale e aprova/reprova a cena
app.post("/api/diretor/episodios/:id/cena/:n/escolher", async (req, res) => {
  const ep = exigeEp(req, res); if (!ep) return; const c = exigeCena(ep, req, res); if (!c) return;
  const b = req.body || {};
  if (b.qid) c.escolhida = String(b.qid);
  if (b.aprovada !== undefined) c.aprovada = b.aprovada === null ? null : !!b.aprovada;
  res.json(comSituacao(await gravarEp(ep)));
});
app.post("/api/diretor/episodios/:id/cancelar", async (req, res) => {
  const ep = exigeEp(req, res); if (!ep) return; let n = 0;
  for (const it of fila) if (it.convo === ep.id && it.status === "fila") { it.status = "cancelado"; n++; }
  salvarFila(); fixarTomadas(ep); await gravarEp(ep);
  res.json({ cancelados: n, episodio: comSituacao(ep) });
});
// Junta as cenas prontas (a tomada escolhida de cada uma, sem as reprovadas) no servidor
app.post("/api/diretor/episodios/:id/juntar", async (req, res) => {
  const ep = exigeEp(req, res); if (!ep) return;
  const s = comSituacao(ep); fixarTomadas(ep); await gravarEp(ep);
  const usar = s.cenas.filter(c => c.situacao === "pronta" && c.aprovada !== false);
  const clips = usar.map(c => ({ id: c.tomadas.find(t => t.qid === c.escolhida).jobId }));
  if (!clips.length) return res.status(400).json({ message: "Nenhuma cena pronta para juntar." });
  if (juntando) return res.status(429).json({ message: "Já estou juntando outro vídeo. Espere terminar." });
  const { id } = iniciarMontagem({ clips, formato: ep.formato, titulo: ep.titulo, capricho: true });
  res.json({ job: id, cenas: clips.length, faltando: s.cenas.length - clips.length });
});

app.use(express.static(path.join(DIR, "public"), { index: "index.html" }));

const HOST = process.env.HOST || "0.0.0.0";
app.listen(PORTA, HOST, () => console.log(`Estúdio Vídeos rodando na porta ${PORTA}`));
