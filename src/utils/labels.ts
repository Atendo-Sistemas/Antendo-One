/**
 * Rótulos em português para valores internos (enums/status).
 * Só apresentação: valores de API/banco não mudam.
 */
const humanize = (value?: string | null): string => {
  if (!value) return '—';
  const text = value.replace(/_/g, ' ').toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
};

const pick = (map: Record<string, string>, value?: string | null): string =>
  (value && map[value]) || humanize(value);

export const operationTypeLabel = (value?: string | null) => pick({
  CARGA_GERAL: 'Carga geral',
  VEICULOS: 'Veículos',
  PASSAGENS: 'Passagens',
  FROTA_PROPRIA: 'Frota própria',
}, value);

export const cargoTypeLabel = (value?: string | null) => pick({
  CARGA_GERAL: 'Carga geral',
  FRAGIL: 'Frágil',
  CONSTRUCAO: 'Construção',
  VEICULO: 'Veículo',
  GRANEL: 'Granel',
  REFRIGERADA: 'Refrigerada',
  PERIGOSA: 'Perigosa',
  MUDANCA: 'Mudança',
}, value);

export const vehicleTypeLabel = (value?: string | null) => pick({
  TRUCK: 'Truck',
  TOCO: 'Toco',
  CARRETA: 'Carreta',
  BITREM: 'Bitrem',
  RODOTREM: 'Rodotrem',
  VUC: 'VUC',
  VAN: 'Van',
  UTILITARIO: 'Utilitário',
}, value);

export const bodyTypeLabel = (value?: string | null) => pick({
  GRADE_BAIXA: 'Grade baixa',
  GRADE_ALTA: 'Grade alta',
  BAU: 'Baú',
  SIDER: 'Sider',
  CACAMBA: 'Caçamba',
  TANQUE: 'Tanque',
  PLATAFORMA: 'Plataforma',
  OUTRO: 'Outro',
}, value);

export const paymentMethodLabel = (value?: string | null) => pick({
  TRANSFERENCIA: 'Transferência',
  A_VISTA: 'À vista',
  FATURADO_30D: 'Faturado 30 dias',
  PIX: 'Pix',
  BOLETO: 'Boleto',
  CARTAO: 'Cartão',
}, value);

/** Status de cobrança Asaas. */
export const billingStatusLabel = (value?: string | null) => pick({
  PENDING: 'Pendente',
  RECEIVED: 'Recebido',
  CONFIRMED: 'Confirmado',
  OVERDUE: 'Vencido',
  REFUNDED: 'Estornado',
  RECEIVED_IN_CASH: 'Recebido em dinheiro',
  REFUND_REQUESTED: 'Estorno solicitado',
  CHARGEBACK_REQUESTED: 'Contestação solicitada',
  AWAITING_CHARGEBACK_REVERSAL: 'Aguardando reversão da contestação',
  DUNNING_REQUESTED: 'Cobrança em negociação',
  DUNNING_RECEIVED: 'Negociação recebida',
  AWAITING_RISK_ANALYSIS: 'Em análise de risco',
  ACTIVE: 'Ativa',
  EXPIRED: 'Expirada',
  INACTIVE: 'Inativa',
}, value);

export const budgetStatusLabel = (value?: string | null) => pick({
  RASCUNHO: 'Rascunho',
  EM_ANALISE: 'Em análise',
  APROVADO: 'Aprovado',
  RECUSADO: 'Recusado',
  CONVERTIDO: 'Convertido em frete',
  EXPIRADO: 'Expirado',
}, value);

export const expenseStatusLabel = (value?: string | null) => pick({
  RASCUNHO: 'Rascunho',
  ENVIADO: 'Enviado',
  EM_ANALISE: 'Em análise',
  APROVADO: 'Aprovado',
  RECUSADO: 'Recusado',
  PAGO: 'Pago',
  QUITADO: 'Quitado',
  REJEITADO: 'Rejeitado',
}, value);

export const roleLabel = (value?: string | null) => pick({
  SUPER_ADMIN: 'Administrador da plataforma',
  EMPRESA_SUPER_ADMIN: 'Administrador da empresa',
  ADMIN: 'Administrador',
  SUPERVISOR: 'Supervisor',
  USUARIO: 'Usuário',
  MOTORISTA: 'Motorista',
}, value);

export const userStatusLabel = (value?: string | null) => pick({
  ATIVO: 'Ativo',
  INATIVO: 'Inativo',
  BLOQUEADO: 'Bloqueado',
  PENDENTE: 'Pendente',
}, value);

export const tenantStatusLabel = (value?: string | null) => pick({
  ATIVA: 'Ativa',
  INATIVA: 'Inativa',
  BLOQUEADA: 'Bloqueada',
  PENDENTE: 'Pendente',
  TESTE: 'Teste',
}, value);

export const planLabel = (value?: string | null) => pick({
  BASICO: 'Básico',
  PROFISSIONAL: 'Profissional',
  EMPRESARIAL: 'Empresarial',
  GRATIS: 'Grátis',
  TRIAL: 'Teste',
}, value);

export const provisioningStatusLabel = (value?: string | null) => pick({
  PROVISIONED: 'Provisionada',
  FAILED: 'Falhou',
  PENDING: 'Pendente',
  NOT_STARTED: 'Não iniciada',
}, value);

export const linkStatusLabel = (value?: string | null) => pick({
  PENDENTE: 'Pendente',
  APROVADO: 'Aprovado',
  RECUSADO: 'Recusado',
  BLOQUEADO: 'Bloqueado',
}, value);

export const freightStatusLabel = (value?: string | null) => pick({
  RASCUNHO: 'Rascunho',
  AGUARDANDO_APROVACAO: 'Aguardando aprovação',
  APROVADO: 'Aprovado',
  PUBLICADO: 'Publicado',
  DISPONIVEL: 'Disponível',
  RESERVADO: 'Reservado',
  EM_COLETA: 'Em coleta',
  COLETADO: 'Coletado',
  EM_TRANSITO: 'Em trânsito',
  ENTREGUE: 'Entregue',
  FINALIZADO: 'Finalizado',
  CANCELADO: 'Cancelado',
}, value);

/** Momento do frete em que o formulário/checklist é pedido. */
export const formTriggerLabel = (value?: string | null) => pick({
  DURANTE_COLETA: 'Durante a coleta',
  EM_TRANSITO: 'Durante o transporte',
  NA_ENTREGA: 'Na entrega',
  FINALIZACAO: 'Na finalização',
  MANUAL: 'Preenchimento manual',
}, value);

export const formCategoryLabel = (value?: string | null) => pick({
  CHECKLIST_COLETA: 'Checklist de coleta',
  CHECKLIST_ENTREGA: 'Checklist de entrega',
  CHECKLIST: 'Checklist',
  VISTORIA: 'Vistoria',
  OCORRENCIA: 'Ocorrência',
  COMPROVANTE: 'Comprovante',
  OUTRO: 'Outro',
}, value);

export const formFieldTypeLabel = (value?: string | null) => pick({
  text: 'Texto',
  textarea: 'Texto longo',
  number: 'Número',
  email: 'E-mail',
  phone: 'Telefone',
  date: 'Data',
  time: 'Hora',
  select: 'Lista de opções',
  radio: 'Escolha única',
  checkbox: 'Múltipla escolha',
  photo: 'Foto',
  signature: 'Assinatura',
}, value);
