/**
 * Formatadores seguros de apresentação (pt-BR).
 * Só exibição: nunca alteram o dado gravado. Valor ausente/inválido
 * vira "—" (ou R$ 0,00 onde o contexto é monetário), nunca NaN,
 * "Invalid Date" ou decimal com ponto.
 */

export const safeNumber = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value).replace(/\s/g, '').replace(/^R\$/, '');
  const normalized = text.includes(',') ? text.replace(/\./g, '').replace(',', '.') : text;
  const parsed = typeof value === 'number' ? value : Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
};

const brlFormatter = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });

/** Moeda pt-BR; inválido/ausente => R$ 0,00 (nunca R$ NaN). */
export const formatBRL = (value: unknown): string => brlFormatter.format(safeNumber(value) ?? 0);

/** Moeda pt-BR; inválido/ausente => — (quando zero seria mentira). */
export const formatBRLOrDash = (value: unknown): string => {
  const parsed = safeNumber(value);
  return parsed === null ? '—' : brlFormatter.format(parsed);
};

/** Número pt-BR com casas fixas; inválido => —. */
export const formatNumberBR = (value: unknown, fractionDigits = 0): string => {
  const parsed = safeNumber(value);
  if (parsed === null) return '—';
  return parsed.toLocaleString('pt-BR', { minimumFractionDigits: fractionDigits, maximumFractionDigits: fractionDigits });
};

/** Distância sempre com 1 casa decimal pt-BR: "1.234,5 km". */
export const formatKm = (value: unknown): string => {
  const parsed = safeNumber(value);
  return parsed === null ? '—' : `${formatNumberBR(parsed, 1)} km`;
};

const parseDate = (value: unknown): Date | null => {
  if (!value) return null;
  const text = String(value).trim();
  if (!text) return null;
  // Data pura YYYY-MM-DD: interpreta como data local, sem deslocar o dia.
  const pure = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const parsed = pure
    ? new Date(Number(pure[1]), Number(pure[2]) - 1, Number(pure[3]))
    : new Date(text);
  if (Number.isNaN(parsed.getTime())) return null;
  if (pure && (parsed.getFullYear() !== Number(pure[1]) || parsed.getMonth() !== Number(pure[2]) - 1 || parsed.getDate() !== Number(pure[3]))) return null;
  return parsed;
};

/** Data dd/mm/aaaa; inválida/ausente => —. */
export const formatDateBR = (value: unknown): string => {
  const parsed = parseDate(value);
  return parsed ? parsed.toLocaleDateString('pt-BR') : '—';
};

/** Data e hora pt-BR; inválida/ausente => —. */
export const formatDateTimeBR = (value: unknown): string => {
  const parsed = parseDate(value);
  return parsed ? parsed.toLocaleString('pt-BR') : '—';
};

/**
 * Repara texto com encoding quebrado na exibição (UTF-8 lido como
 * Latin-1: "SÃƒO JOSÃ‰" -> "SÃO JOSÉ", "BrasÃ­lia" -> "Brasília").
 * Não altera o dado gravado; texto já correto passa intacto.
 */
export const fixEncoding = (value: unknown): string => {
  if (value === null || value === undefined) return '';
  let text = String(value);
  // Aplica até 2 passadas (dupla codificação) só quando há sinal de mojibake.
  for (let pass = 0; pass < 2; pass += 1) {
    if (!/[ÃÂ]/.test(text)) break;
    try {
      // Bytes originais podem ter passado por Windows-1252 (ƒ = 0x83 etc.).
      const cp1252: Record<number, number> = { 0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88, 0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b, 0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f };
      const bytes = Uint8Array.from(text, char => cp1252[char.charCodeAt(0)] ?? (char.charCodeAt(0) & 0xff));
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (decoded === text) break;
      text = decoded;
    } catch {
      break;
    }
  }
  return text;
};

/** Texto de exibição: encoding reparado, espaços normalizados. */
export const displayText = (value: unknown, fallback = '—'): string => {
  const text = fixEncoding(value).replace(/\s+/g, ' ').trim();
  return text || fallback;
};

const onlyDigits = (value: unknown): string => String(value ?? '').replace(/\D/g, '');

/** CNPJ 00.000.000/0000-00 completo, sem truncar; parcial formata o que há. */
export const formatCnpjBR = (value: unknown): string => {
  const digits = onlyDigits(value).slice(0, 14);
  if (!digits) return '—';
  return digits
    .replace(/^(\d{2})(\d)/, '$1.$2')
    .replace(/^(\d{2})\.(\d{3})(\d)/, '$1.$2.$3')
    .replace(/^(\d{2})\.(\d{3})\.(\d{3})(\d)/, '$1.$2.$3/$4')
    .replace(/^(\d{2})\.(\d{3})\.(\d{3})\/(\d{4})(\d)/, '$1.$2.$3/$4-$5');
};

/** CPF mascarado para listas: ***.456.789-** (nunca o número inteiro). */
export const maskCpfBR = (value: unknown): string => {
  const digits = onlyDigits(value);
  if (digits.length < 9) return digits ? '***.***.***-**' : '—';
  return `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**`;
};

/** Telefone (00) 00000-0000 / (00) 0000-0000 completo, sem truncar. */
export const formatPhoneBR = (value: unknown): string => {
  let digits = onlyDigits(value);
  if (digits.length > 11 && digits.startsWith('55')) digits = digits.slice(2);
  if (!digits) return '—';
  if (digits.length === 11) return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
  if (digits.length === 10) return `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`;
  return fixEncoding(value).trim() || '—';
};

/** CEP 00000-000. */
export const formatCepBR = (value: unknown): string => {
  const digits = onlyDigits(value).slice(0, 8);
  if (!digits) return '—';
  return digits.length > 5 ? `${digits.slice(0, 5)}-${digits.slice(5)}` : digits;
};

/** Remove duplicados por id mantendo a primeira ocorrência. */
export const dedupeById = <T extends { id?: unknown }>(items: T[] | null | undefined): T[] => {
  const seen = new Set<unknown>();
  return (items || []).filter(item => {
    const id = item?.id;
    if (id === null || id === undefined || id === '') return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
};
