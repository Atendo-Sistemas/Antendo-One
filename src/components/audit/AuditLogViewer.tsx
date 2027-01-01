import React, { useEffect, useMemo, useState } from 'react';
import { AuditLog } from '../../types';
import { api } from '../../services/api';
import { History, RefreshCw, Search } from 'lucide-react';

const ACTION_LABELS: Record<string, string> = {
  ACEITE_FRETE: 'Aceite de frete',
  ACEITE_FRETE_TRANSACIONAL: 'Aceite de frete',
  AD_BANNER_CREATED: 'Propaganda criada',
  AD_BANNER_DELETED: 'Propaganda excluída',
  AD_BANNER_UPDATED: 'Propaganda atualizada',
  ARQUIVAR_PRESTACAO_CONTAS: 'Prestação de contas arquivada',
  ASAAS_NOTIFICATION_MODULE_CANCELED: 'Módulo de notificações cancelado',
  ASAAS_NOTIFICATION_MODULE_SUBSCRIPTION_CREATED: 'Assinatura do módulo de notificações criada',
  ASAAS_PAYMENT_CREATED: 'Cobrança criada',
  ASAAS_SUBSCRIPTION_CANCELED: 'Assinatura cancelada',
  ASAAS_SUBSCRIPTION_CREATED: 'Assinatura criada',
  ASAAS_SUBSCRIPTION_PLAN_CHANGED: 'Plano da assinatura alterado',
  ASAAS_SUBSCRIPTION_RECONCILED: 'Assinatura conferida com o Asaas',
  ASAAS_WEBHOOK: 'Aviso de pagamento recebido',
  ATIVAR_PLANO_MANUAL: 'Plano ativado manualmente',
  ATUALIZACAO_PRESTACAO_CONTAS: 'Prestação de contas atualizada',
  ATUALIZAR_CONSENTIMENTO_NOTIFICACOES: 'Preferências de notificações atualizadas',
  ATUALIZAR_EMPRESA: 'Empresa atualizada',
  ATUALIZAR_MOTORISTA: 'Motorista atualizado',
  ATUALIZAR_PERFIL: 'Perfil atualizado',
  ATUALIZAR_USUARIO: 'Usuário atualizado',
  ATUALIZAR_VINCULO_MOTORISTA: 'Vínculo de motorista atualizado',
  BACKUP_ALERT_CONFIG_UPDATED: 'Alertas de backup atualizados',
  BACKUP_MANUAL_REQUESTED: 'Backup manual solicitado',
  BLOQUEAR_USUARIO: 'Usuário bloqueado',
  CADASTRO_MOTORISTA: 'Cadastro de motorista',
  CONCLUIR_CADASTRO_INTERESSE: 'Cadastro concluído após interesse em frete',
  CONFIGURAR_ALERTAS_GEOGRAFICOS: 'Alertas geográficos configurados',
  CONFIG_SAAS: 'Configurações da plataforma alteradas',
  CONFIG_SMTP_EMPRESA: 'E-mail da empresa configurado',
  CONFIG_WHATSAPP: 'WhatsApp configurado',
  CONSENTIMENTO_CATALOGO_MOTORISTA: 'Consentimento do catálogo de motoristas',
  CONSULTA_CNPJ: 'Consulta de CNPJ',
  COPIAR_FORMULARIO_MODELO: 'Modelo de formulário copiado',
  CRIACAO_EMPRESA: 'Empresa criada',
  CRIACAO_FORMULARIO: 'Formulário criado',
  CRIACAO_PRESTACAO_CONTAS: 'Prestação de contas criada',
  CRIACAO_USUARIO: 'Usuário criado',
  CRIAR_VEICULO_PROPRIO: 'Veículo próprio criado',
  DESATIVAR_EMPRESA: 'Empresa desativada',
  DESATIVAR_FORMULARIO: 'Formulário desativado',
  DESATIVAR_MOTORISTA: 'Motorista desativado',
  DESATIVAR_VEICULO: 'Veículo desativado',
  DESATIVAR_VEICULO_PROPRIO: 'Veículo próprio desativado',
  DESPUBLICAR_PAGINA: 'Página retirada do ar',
  DESPUBLICAR_POST: 'Post retirado do ar',
  DISPARO_COMPROVANTE_CHECKLIST: 'Comprovante de checklist enviado',
  DISPARO_WHATSAPP: 'Mensagem de WhatsApp enviada',
  EDICAO_FRETE: 'Frete editado',
  EDITAR_FORMULARIO: 'Formulário editado',
  EXCLUIR_FRETE: 'Frete excluído',
  INTERESSE_FRETE: 'Interesse em frete registrado',
  LOGIN: 'Entrada no sistema',
  LOGOUT: 'Saída do sistema',
  MFA_DISABLED: 'Verificação em duas etapas desativada',
  MFA_ENABLED: 'Verificação em duas etapas ativada',
  MIGRATE_SQL_DATABASE: 'Banco de dados migrado',
  NOTIFICATION_MODULE_FREE_SELECTED: 'WhatsApp da plataforma selecionado',
  OTP_REQUEST: 'Código de acesso solicitado',
  PASSWORD_RESET: 'Senha redefinida',
  PASSWORD_RESET_REQUEST: 'Redefinição de senha solicitada',
  PUBLICACAO_FRETE: 'Frete publicado',
  REFRESH_ROTATED: 'Sessão renovada',
  REGISTRO_EMPRESA: 'Empresa registrada',
  REMOVER_VINCULO_MOTORISTA_EMPRESA: 'Vínculo de motorista removido',
  SOLICITAR_AVALIACAO_MOTORISTA: 'Avaliação de motorista solicitada',
  SUPORTE_ENCERRADO: 'Acesso de suporte encerrado',
  SUPORTE_INICIADO: 'Acesso de suporte iniciado',
  TENANT_NOTIFICATION_TEMPLATE_UPDATED: 'Modelo de mensagem atualizado',
  TENANT_REPORT_TEMPLATE_UPDATED: 'Modelo de relatório atualizado',
  TESTE_WHATSAPP: 'Teste de WhatsApp',
  UNIFICAR_USUARIOS: 'Usuários unificados',
  UPDATE_PROFILE: 'Perfil atualizado',
  VINCULO_MOTORISTA_INTERNO: 'Vínculo interno de motorista'
};

const ENTITY_LABELS: Record<string, string> = {
  AdBanner: 'Propaganda',
  AsaasPayment: 'Cobrança',
  AsaasSubscription: 'Assinatura',
  Auth: 'Acesso',
  BackupJob: 'Backup',
  BackupNotificationConfig: 'Alertas de backup',
  BlogPost: 'Post',
  CLIENT: 'Cliente',
  ChecklistReceipt: 'Comprovante de checklist',
  CompanyVehicle: 'Veículo da empresa',
  Database: 'Banco de dados',
  DemoSession: 'Demonstração',
  Driver: 'Motorista',
  DriverCompanyLink: 'Vínculo de motorista',
  FormDefinition: 'Formulário',
  FormResponse: 'Resposta de formulário',
  Freight: 'Frete',
  FreightInterest: 'Interesse em frete',
  NotificationModule: 'Módulo de notificações',
  NotificationTemplate: 'Modelo de mensagem',
  SaaSConfig: 'Configurações da plataforma',
  SupportSession: 'Acesso de suporte',
  Tenant: 'Empresa',
  TenantEmailConfig: 'E-mail da empresa',
  TenantReportTemplate: 'Modelo de relatório',
  TripExpenseReport: 'Prestação de contas',
  User: 'Usuário',
  UserSession: 'Sessão',
  Vehicle: 'Veículo',
  WebPage: 'Página',
  WhatsAppGateway: 'Canal de WhatsApp',
  WhatsAppNotification: 'Notificação de WhatsApp'
};

const actionLabel = (action?: string | null) => {
  if (!action) return 'Ação registrada';
  if (ACTION_LABELS[action]) return ACTION_LABELS[action];
  const text = action.replace(/_/g, ' ').toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
};

const entityLabel = (entity?: string | null) => (entity && ENTITY_LABELS[entity]) || 'Registro';

// Nunca mostrar telefone completo (nem sequência longa de dígitos) na trilha.
const maskPhones = (text: string) => text
  .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '•••@•••')
  .replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, '***.***.***-**')
  .replace(/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, '**.***.***/****-**')
  .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '••••••••')
  .replace(/(token|secret|senha|password|chave|key)\s*[:=]\s*\S+/gi, '$1: ••••••••')
  .replace(/\+?55[\s.-]?\(?\d{2}\)?[\s.-]?9?[\s.-]?\d{4}[\s.-]?\d{4}/g, '(••) •••••-••••')
  .replace(/\(?\d{2}\)?[\s.-]?9[\s.-]?\d{4}[\s.-]?\d{4}/g, '(••) •••••-••••')
  .replace(/\b\d[\d\s.-]{8,}\d\b/g, '•••••••••••');

const detailsText = (details: unknown): string => {
  if (details === null || details === undefined || details === '') return 'Sem detalhes adicionais.';
  if (typeof details === 'string') return maskPhones(details);
  if (typeof details === 'object') {
    const parts = Object.entries(details as Record<string, unknown>)
      .filter(([, value]) => value !== null && value !== undefined && value !== '')
      .map(([key, value]) => `${key}: ${typeof value === 'object' ? 'registrado' : String(value)}`);
    return parts.length ? maskPhones(parts.join(' · ')) : 'Sem detalhes adicionais.';
  }
  return maskPhones(String(details));
};

const PAGE_SIZE = 25;

export const AuditLogViewer: React.FC = () => {
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [actionFilter, setActionFilter] = useState('ALL');
  const [visible, setVisible] = useState(PAGE_SIZE);

  const fetchLogs = async () => {
    try {
      setLoading(true);
      setError('');
      const data = await api.getAuditLogs();
      const sorted = [...(Array.isArray(data) ? data : [])].sort((a, b) =>
        new Date((b as any).createdAt || (b as any).timestamp || 0).getTime() -
        new Date((a as any).createdAt || (a as any).timestamp || 0).getTime());
      setLogs(sorted);
    } catch (err: any) {
      console.error('Erro ao carregar auditoria:', err);
      setError(err?.message || 'Não foi possível carregar a trilha de auditoria.');
      setLogs([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void fetchLogs(); }, []);
  useEffect(() => { setVisible(PAGE_SIZE); }, [search, actionFilter]);

  const actions = useMemo<string[]>(() => [...new Set<string>(logs.map(log => log.action).filter(Boolean))].sort((a, b) => actionLabel(a).localeCompare(actionLabel(b), 'pt-BR')), [logs]);

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    return logs.filter(log => {
      if (actionFilter !== 'ALL' && log.action !== actionFilter) return false;
      if (!term) return true;
      return [actionLabel(log.action), entityLabel(log.entity), log.userName, detailsText(log.details)]
        .some(value => String(value || '').toLowerCase().includes(term));
    });
  }, [logs, search, actionFilter]);

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-black tracking-tight text-slate-900 dark:text-white flex items-center gap-2.5">
            <History className="w-6 h-6 text-emerald-600" />
            <span>Trilha de Auditoria e Segurança</span>
          </h1>
          <p className="text-xs sm:text-sm text-slate-500 mt-0.5">
            Registro das ações sensíveis: aceites de fretes, alterações de status, formulários e configurações. Telefones aparecem mascarados.
          </p>
        </div>
        <button
          onClick={() => void fetchLogs()}
          className="inline-flex items-center gap-2 self-start rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2 text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
          title="Recarregar registros"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} /> Atualizar
        </button>
      </div>

      <div className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-xs dark:border-slate-800 dark:bg-slate-900 sm:flex-row sm:items-center">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="search"
            value={search}
            onChange={event => setSearch(event.target.value)}
            placeholder="Filtrar por ação, usuário ou detalhe..."
            aria-label="Filtrar registros de auditoria"
            className="w-full rounded-xl border border-slate-200 bg-slate-50 py-2 pl-11 pr-4 text-xs font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
          />
        </div>
        <label className="flex items-center gap-2 text-xs font-bold text-slate-500">
          Ação
          <select value={actionFilter} onChange={event => setActionFilter(event.target.value)} className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-emerald-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200">
            <option value="ALL">Todas as ações</option>
            {actions.map(action => <option key={action} value={action}>{actionLabel(action)}</option>)}
          </select>
        </label>
      </div>

      {error && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => void fetchLogs()} disabled={loading} className="rounded-lg bg-red-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50">Tentar de novo</button>
        </div>
      )}

      <p className="text-xs text-slate-500" role="status">
        {loading ? 'Carregando registros...' : `Mostrando ${Math.min(visible, filtered.length)} de ${filtered.length} registro${filtered.length === 1 ? '' : 's'}${filtered.length !== logs.length ? ` (filtrado de ${logs.length})` : ''}, do mais recente para o mais antigo.`}
      </p>

      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-500 font-bold uppercase tracking-wider text-[10px]">
              <tr>
                <th className="py-3.5 px-4">Data / Hora</th>
                <th className="py-3.5 px-4">Ação</th>
                <th className="py-3.5 px-4">Área</th>
                <th className="py-3.5 px-4">Usuário</th>
                <th className="py-3.5 px-4">IP de origem</th>
                <th className="py-3.5 px-4">Detalhes</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {loading ? (
                <tr><td colSpan={6} className="py-12 text-center text-slate-400">Carregando registros...</td></tr>
              ) : filtered.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-12 text-center text-slate-400">
                    {logs.length === 0 ? 'Nenhum registro de auditoria ainda. Ações sensíveis passam a aparecer aqui assim que acontecerem.' : 'Nenhum registro combina com o filtro. Limpe a busca ou escolha “Todas as ações”.'}
                  </td>
                </tr>
              ) : (
                filtered.slice(0, visible).map(log => (
                  <tr key={log.id} className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40">
                    <td className="py-3 px-4 text-slate-500 whitespace-nowrap">
                      {(() => { const raw = log.createdAt || (log as any).timestamp; const date = raw ? new Date(raw) : null; return date && !Number.isNaN(date.getTime()) ? date.toLocaleString('pt-BR') : 'Data não disponível'; })()}
                    </td>
                    <td className="py-3 px-4 font-bold text-emerald-700 dark:text-emerald-400">{actionLabel(log.action)}</td>
                    <td className="py-3 px-4 text-slate-700 dark:text-slate-300">
                      <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[10px] font-semibold">{entityLabel(log.entity)}</span>
                    </td>
                    <td className="py-3 px-4 text-slate-800 dark:text-slate-200 font-semibold">{log.userName || 'Sistema'}</td>
                    <td className="py-3 px-4 text-[11px] text-slate-500">{log.ip || 'IP não registrado'}</td>
                    <td className="py-3 px-4 text-[11px] leading-relaxed text-slate-500">{detailsText(log.details)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {filtered.length > visible && (
          <button type="button" onClick={() => setVisible(current => current + PAGE_SIZE)} className="w-full border-t border-slate-100 px-4 py-3 text-center text-xs font-bold text-emerald-700 hover:bg-emerald-50 dark:border-slate-800 dark:text-emerald-300 dark:hover:bg-slate-800 cursor-pointer">
            Mostrar mais {Math.min(PAGE_SIZE, filtered.length - visible)} registros ({filtered.length - visible} restantes)
          </button>
        )}
      </div>
    </div>
  );
};
