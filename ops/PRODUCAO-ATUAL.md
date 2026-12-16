# Produção atual — Atendo One

Estado verificado em **2026-12-16** comparando a VPS de produção com este
repositório. Este documento registra a paridade produção × GitHub sem expor
valores de segredos, endereços internos ou credenciais.

## O que está no ar

| Item | Valor |
| --- | --- |
| Domínio | https://gestor.atendo.log.br |
| Versão | 1.8.81 (`package.json`) |
| Commit em produção | `84f792c80e1f0ad4dc76474e4d4a1e170fa2f569` |
| Branch | `main` (HEAD do GitHub = commit em produção) |
| Imagem Docker | `elolog-app:deploy-1.8.81-20261020T173651Z-84f792c80e1f` |
| Serviço (Docker Swarm) | `elolog_app` (stack `elolog`), 1 réplica |
| Banco | PostgreSQL 16 (`elolog_postgres`), rede interna do Swarm |
| Proxy | Traefik (labels no serviço), porta interna 3000 |
| Deploy | 2026-10-20; container estável desde então, HTTP 200 |

A imagem carrega os labels OCI `org.opencontainers.image.revision` (commit),
`org.opencontainers.image.version` (1.8.81) e
`org.opencontainers.image.source` (este repositório), então a origem do que
está no ar é rastreável sem acesso ao servidor.

## Paridade código × produção

- A árvore de trabalho do deploy na VPS está limpa: sem arquivos modificados,
  sem arquivos novos fora do Git e sem stash. **Não há código em produção que
  não esteja na `main`.**
- Não existe versão mais nova do Atendo One em nenhum diretório da VPS; a
  v1.8.81 é a mais recente.
- O que **não** vive neste repositório (por segurança): valores das variáveis
  de ambiente, Docker secrets, especificação completa do serviço Swarm e
  dados do banco. As **chaves** de ambiente usadas em produção estão
  documentadas em `.env.example`.

## Chaves de ambiente em produção

`APP_URL`, `BACKUP_CONTROL_DIR`, `BACKUP_EVENT_SECRET_FILE`,
`CONFIG_ENCRYPTION_KEY_FILE`, `DB_HOST`, `DB_NAME`, `DB_PASSWORD`, `DB_PORT`,
`DB_TYPE`, `DB_USER`, `JWT_SECRET`, `NODE_ENV`, `PORT`, `VAPID_PRIVATE_KEY`,
`VAPID_PUBLIC_KEY`, `WHATSAPP_API_TOKEN`, `WHATSAPP_API_URL`.

A chave de criptografia de configurações e o segredo de eventos de backup são
entregues como Docker secrets (arquivos em `/run/secrets/`). O diretório de
controle de backup é um bind mount do host.

## Como verificar de novo

1. `git log -1` na `main` e comparar com o label
   `org.opencontainers.image.revision` da imagem em execução.
2. `docker service inspect elolog_app` na VPS (imagem, labels, mounts) —
   nunca colar a saída completa em issue/PR: ela contém valores de ambiente.
3. `curl -I https://gestor.atendo.log.br/` deve responder 200.
4. Antes de cada deploy, seguir `ops/deploy-with-preservation.sh` (backup do
   banco + manifesto de preservação) e guardar um backup da especificação do
   serviço com permissão 600 fora do repositório.

## Divergências encontradas e tratadas em 2026-12-16

- `.env.example` estava desatualizado: faltavam as chaves `APP_URL`, `DB_*`,
  `BACKUP_*`, `CONFIG_ENCRYPTION_KEY_FILE` e `WHATSAPP_API_URL`, e sobravam
  `APP_PUBLIC_URL`/`WHATSAPP_BASE_URL`, que o código não usa. Corrigido.
- `.gitignore` tinha a linha quebrada `.DS_Store*.apk`, que não ignorava nem
  `.DS_Store` nem APKs. Corrigido, e `.env` real passou a ser ignorado.
- `docker-compose.portainer.yml` é uma stack alternativa de instalação, não a
  topologia real de produção (Swarm + Traefik). Isso ficou sinalizado no
  cabeçalho do arquivo.

## Pendências conhecidas (decisão do mantenedor)

- Este repositório é **público** e contém o código completo do SaaS em
  produção, auditorias e guias de deploy. Recomendado tornar privado.
- A pasta aninhada `atendo-one/` é uma cópia antiga (v1.8.73) do próprio
  projeto dentro do repositório (~321 arquivos), e `dist/`, um APK (~50 MB) e
  um ZIP de release estão versionados. Remover isso exige um commit de
  exclusão revisado; não foi feito nesta sincronização.
- Parte dos segredos de produção ainda viaja como variável de ambiente do
  serviço Swarm (visível em `docker service inspect` para quem tem acesso ao
  host). Migrar para Docker secrets, como já feito com a chave de
  criptografia, reduz a exposição.
