// Liga a tela do Estúdio Vídeos ao servidor da VPS.
// Imita o "window.claude" do app original, mas tudo passa pelo servidor,
// que guarda as chaves. Nenhuma chave fica aqui.
(function () {
  window.ESTUDIO_SERVIDOR = true;

  // Sessão vencida: volta para a tela de login em vez de mostrar erro.
  const fetchOriginal = window.fetch.bind(window);
  window.fetch = async function (url, opts) {
    const r = await fetchOriginal(url, opts);
    if (r.status === 401 && r.headers.get("X-Login")) { location.href = "login"; }
    return r;
  };
  window.sairDoEstudio = async function () { await fetchOriginal("api/logout", { method: "POST" }).catch(() => {}); location.href = "login"; };

  async function paraBase64(file) {
    const url = await new Promise((ok, erro) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = erro; r.readAsDataURL(file); });
    const [cab, data] = String(url).split(",");
    return { media_type: (cab.match(/data:([^;]+)/) || [])[1] || file.type, data };
  }
  async function imagens(opts) {
    return Promise.all(((opts && opts.images) || []).map(paraBase64));
  }

  async function sample(prompt, opts) {
    opts = opts || {};
    const r = await fetch("api/ia", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt, images: await imagens(opts) }) });
    if (!r.ok) throw { code: "ia", message: await r.text() };
    const leitor = r.body.getReader(); const dec = new TextDecoder(); let texto = "";
    for (;;) {
      const { value, done } = await leitor.read(); if (done) break;
      texto += dec.decode(value, { stream: true });
      if (opts.onText) try { opts.onText({ text: texto }); } catch (e) {}
    }
    return { text: texto };
  }
  sample.json = async function (prompt, opts) {
    const r = await fetch("api/ia/json", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt, images: await imagens(opts) }) });
    const d = await r.json();
    if (!r.ok) throw d;
    return d;
  };
  sample.limits = async function () { return { images: true }; };

  const mcp = {
    async callTool(_server, tool, input) {
      let r;
      try { r = await fetch("api/videoapi/" + tool, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input || {}) }); }
      catch (e) { throw { code: "server_unavailable", message: "Sem conexão com o servidor." }; }
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw { code: d.code === "tool_error" ? "tool_error" : d.code === "config" ? "tool_error" : "upstream_error", message: d.message || "Falha no servidor" };
      return d;
    }
  };

  const downloads = {
    async save({ filename, data }) {
      const url = URL.createObjectURL(data); const a = document.createElement("a");
      a.href = url; a.download = String(filename || "video.mp4").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\w.-]+/g, "_"); document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
  };

  const status = fetch("api/status").then(r => r.json()).catch(() => ({ ia: true }));

  window.claude = {
    use(nome) {
      if (nome === "sample") return status.then(st => st.ia ? sample : null);
      return Promise.resolve(nome === "mcp" ? mcp : nome === "downloads" ? downloads : null);
    }
  };
})();
