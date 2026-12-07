# Estúdio Vídeos na sua VPS

É o mesmo app (branco e rosa, mesmo menu e mesmo passo a passo), mas rodando no seu servidor.

**O que fica melhor**
- Os vídeos prontos vão sozinhos para o app. Você não precisa mais baixar e carregar o MP4.
- Os blocos são pedidos todos de uma vez, sem esperar um terminar para pedir o próximo.
- O vídeo final é juntado no servidor (ffmpeg) em segundos, sem gravar em tempo real no navegador.
- As chaves ficam só no servidor, nunca na tela.
- O app pede senha, para ninguém gastar seus créditos.

## Antes de começar, você precisa de

1. **Acesso à VPS**: o IP e a senha de root (no painel da Hostinger: VPS → Gerenciar → Acesso SSH).
2. **Chave da IA (Claude)**: crie em https://console.anthropic.com → API Keys. É paga por uso.
3. **Chave da VIDEOAPI** (começa com `sk-`): no site da VIDEOAPI, em "Minha conta".
   Use uma chave nova: a que foi colada no chat antes deve ser trocada.

## Instalação pelo deploy (painel)

1. No painel de deploy, crie um app novo a partir deste repositório do GitHub (ramo `main`).
   O painel usa o `Dockerfile` ou o `docker-compose.yml` sozinho.
2. Nas **variáveis de ambiente** do painel, preencha:
   - `APP_USUARIO` e `APP_SENHA` (o login do app)
   - `OPENROUTER_API_KEY` (IA das histórias e análise de vídeos virais: Gemini pelo OpenRouter; opcional `OPENROUTER_MODELO`, padrão `google/gemini-3.8-flash`)
   - `VIDEOAPI_KEY` (chave da VIDEOAPI, começa com `sk-`)
3. Porta do app: **3000**. Se o painel pedir, ligue o seu domínio nele.
4. Clique em Deploy. Toda vez que o repositório mudar, é só fazer Deploy de novo.

## Instalação pelo terminal (alternativa)

1. Envie a pasta `estudio-vps` para a VPS (por exemplo com FileZilla ou WinSCP, entrando com o IP, usuário `root` e a senha), dentro de `/root/`.
2. Abra o terminal da VPS (no painel da Hostinger: **Terminal do navegador**) e digite:
   ```
   cd /root/estudio-vps
   sudo bash instalar.sh
   ```
3. Na primeira vez ele cria o arquivo `.env` e para. Abra com `nano .env`, preencha a senha e as chaves,
   salve (Ctrl+O, Enter, Ctrl+X) e rode de novo:
   ```
   sudo bash instalar.sh
   ```
4. Pronto. Abra `http://IP-DA-VPS:3000` e entre com o usuário e a senha do `.env`.
   Se não abrir, libere a porta 3000 no firewall da VPS (painel da Hostinger → Firewall).

**Com domínio (recomendado, abre com cadeado https):** aponte o domínio para o IP da VPS
(registro A no DNS) e rode `sudo bash instalar.sh seudominio.com.br`.

## Comandos úteis

- Ver se está rodando: `pm2 status`
- Ver erros: `pm2 logs estudio-videos`
- Reiniciar depois de mudar o `.env`: `pm2 restart estudio-videos`

Os vídeos ficam em `dados/` e são apagados sozinhos depois de 15 dias.
Os vídeos finais também ficam no Histórico do app, no seu navegador.
