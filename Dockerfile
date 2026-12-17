# Multi-stage build para otimização de imagem (NodeJS + Express + Vite)
# --- Estágio 1: Build ---
FROM node:20-slim AS builder

WORKDIR /app

# Instala dependências básicas para compilação se necessário
RUN apt-get update && apt-get install -y python3 make g++ && rm -rf /var/lib/apt/lists/*

# Copia manifestos e instala dependências
COPY package*.json ./
RUN npm ci --include=dev

# Copia código fonte
COPY . .

# Executa compilação (estáticos em /dist; servidor em /dist-server, fora da pasta pública, sem sourcemap)
RUN npm run build

# --- Estágio 2: Execução ---
FROM node:20-slim

WORKDIR /app

# Define ambiente como produção
ENV NODE_ENV=production

# Copia os manifestos e instala apenas dependências de produção
COPY package*.json ./
RUN npm ci --omit=dev

# Copia os arquivos compilados do estágio de build.
# dist/ é a pasta pública (static); o bundle do servidor fica fora dela.
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/dist-server ./dist-server
# Runtime migration assets required by SqlAdapter.
COPY --from=builder /app/server/db ./server/db

# Expõe a porta interna da aplicação
EXPOSE 3000

# Comando para iniciar o servidor
CMD ["npm", "run", "start"]

