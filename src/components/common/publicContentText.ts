// Normalização do conteúdo público/legal vindo do banco (editável pelo
// Super Admin): o que é exibido ao visitante nunca pode mostrar a marca
// antiga, markdown cru, foro em aberto ou promessa de emissão fiscal que
// o produto não faz. A correção é na exibição para valer também para o
// conteúdo já persistido em produção, sem reescrever o banco.

const FORO_TERMS = '<h2>Foro e legislação aplicável</h2><p>Estes Termos são regidos pela legislação brasileira. Fica eleito o foro da comarca de São José do Rio Preto/SP para dirimir as controvérsias decorrentes destes Termos, ressalvadas as hipóteses de competência legal obrigatória, inclusive as de proteção ao consumidor quando aplicáveis.</p>';
const FORO_PRIVACY = '<h2>Foro e legislação aplicável</h2><p>Esta Política é regida pela legislação brasileira, em especial a Lei Geral de Proteção de Dados (LGPD). Fica eleito o foro da comarca de São José do Rio Preto/SP para dirimir as controvérsias decorrentes desta Política, ressalvadas as hipóteses de competência legal obrigatória, inclusive as de proteção ao consumidor e os direitos do titular de dados quando aplicáveis.</p>';
const FISCAL_DISCLAIMER = '<h2>Documentos fiscais</h2><p>O Atendo One organiza a operação de transporte. <strong>O módulo de emissão de documentos ainda não está disponível</strong> e hoje o Atendo One não emite CT-e nem MDF-e. A emissão dos documentos fiscais é feita pelo emissor que a empresa já utiliza; o Atendo One trabalha junto com ele, sem substituí-lo.</p>';

export type LegalKind = 'terms' | 'privacy' | null;

// Texto puro (meta description, excerpt): sem marca antiga nem markdown.
export function normalizePublicText(value: unknown): string {
  return String(value || '')
    .replace(/[\w.+-]+@elolog\.com\.br/gi, 'contato@atendo.log.br')
    .replace(/Elo[\s_-]?Log/gi, 'Atendo One')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*\*/g, '')
    .trim();
}

export function normalizePublicHtml(html: string, legal: LegalKind = null): string {
  let out = String(html || '')
    .replace(/[\w.+-]+@elolog\.com\.br/gi, 'contato@atendo.log.br')
    .replace(/Elo[\s_-]?Log/gi, 'Atendo One');

  // Markdown cru que vazou para o HTML exibido.
  out = out
    .replace(/<p>\s*#{3}\s+([^<]+)<\/p>/gi, '<h3>$1</h3>')
    .replace(/<p>\s*#{1,2}\s+([^<]+)<\/p>/gi, '<h2>$1</h2>')
    .replace(/\*\*([^*<>]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_<>]+)__/g, '<strong>$1</strong>')
    .replace(/\*([^*<>]+)\*/g, '<em>$1</em>')
    .replace(/`([^`<>]+)`/g, '$1')
    .replace(/\[([^\]<>]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2">$1</a>')
    .replace(/<p>\s*[-*]\s+([^<]+)<\/p>/gi, '<p>• $1</p>')
    .replace(/\*\*/g, '');

  if (legal) {
    // Sem contradição com o aviso de que o produto não emite CT-e/MDF-e.
    out = out
      .replace(/emitir e organizar documentos/gi, 'organizar documentos')
      .replace(/emissão ou organização de documentos/gi, 'organização de documentos')
      .replace(/emissão de documentos/gi, 'organização de documentos')
      .replace(/emitir documentos/gi, 'organizar documentos')
      .replace(/emiss[aã]o de (CT-e|MDF-e|documentos fiscais)/gi, 'organização de documentos')
      .replace(/emit(e|imos|ir) (CT-e|MDF-e|documentos fiscais)/gi, 'organiza documentos')
      .replace(/emissor de (CT-e|MDF-e)/gi, 'organizador da operação');

    // Foro: troca qualquer trecho em aberto/placeholder pela cláusula
    // fechada; se não houver menção a foro, acrescenta a seção.
    const foro = legal === 'terms' ? FORO_TERMS : FORO_PRIVACY;
    const foroSection = /<h[23][^>]*>(?:<[^>]+>)*[^<]*foro[^<]*(?:<\/[^>]+>)*<\/h[23]>[\s\S]*?(?=<h2[\s>]|$)/i;
    const foroParagraph = /<p>(?:<[^>]+>)*[^<]*(\bforo\b|\[comarca\]|devem indicar)[^<]*(?:<\/[^>]+>)*<\/p>/i;
    if (foroSection.test(out)) out = out.replace(foroSection, foro);
    else if (foroParagraph.test(out)) out = out.replace(foroParagraph, foro);
    else out += foro;

    if (!/módulo de emissão de documentos ainda não está disponível/i.test(out)) out += FISCAL_DISCLAIMER;
  }

  return out;
}
