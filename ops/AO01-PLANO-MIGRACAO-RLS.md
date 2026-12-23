# AO-01 — plano de migração relacional + RLS (pendente: decisão + janela do dono)

Estado 2026-12-23 (v1.8.94): isolamento é da aplicação sobre `app_state` JSONB
único. Interino entregue: inventário fechado de rotas públicas e guarda
tenant/papel obrigatória em rota com `:id`, travados por
`tests/v1894-seguranca-ao01-ao03.invariants.cjs`; segredo MFA cifrado;
sanitização de usuário sem campos sensíveis.

A correção definitiva exige migração grande (não fazer sem janela aprovada):
1. Congelar escrita curta ou dual-write: snapshot `app_state` -> tabelas
   relacionais (schema e policies RLS já existem em `server/db/` e
   `010_tenant_rls_policies.sql`, hoje sem uso pelo runtime).
2. Role de aplicação NOSUPERUSER/NOBYPASSRLS; `app.tenant_id` por transação
   (contexto já existe em `runWithTenantDbContext`); super-admin explícito.
3. Backfill com contagens/hashes por tenant conferidos antes/depois;
   leitura comparada (shadow) por período; corte com rollback = voltar à
   imagem anterior (snapshot preservado até validação no aparelho).
4. Testes IDOR autenticados com 2 tenants sintéticos por rota antes do corte.
5. Backup externo do banco antes do corte (hoje local) — decisão do dono.

Risco até lá: um esquecimento de filtro numa rota nova vaza entre empresas;
o teste de inventário reduz, não elimina. Prioridade após decisões:
repo privado (AO-02), backup externo, janela de migração.
