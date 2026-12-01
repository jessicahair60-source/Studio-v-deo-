FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
ENV PORTA=3000 HOST=0.0.0.0 PASTA_DADOS=/app/dados
EXPOSE 3000
CMD ["node", "server.js"]
