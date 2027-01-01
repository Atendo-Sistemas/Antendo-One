// Temas aprovados pelo dono (2027-01-01): Central de Controle é o
// padrão; Estrada Noturna é opcional, escolhido pelo nome no painel e
// salvo por usuário (servidor + aparelho).
export type ThemeName = 'central' | 'estrada';

export const THEMES: Array<{ id: ThemeName; name: string; description: string }> = [
  { id: 'central', name: 'Central de Controle', description: 'Padrão. Claro, denso, tabela forte e status por cor.' },
  { id: 'estrada', name: 'Estrada Noturna', description: 'Opcional. Preto quente com âmbar, para noite e cabine.' },
];

const storageKey = (userId?: string | null) => userId ? `atendo-one-theme:${userId}` : 'atendo-one-theme';

export function storedTheme(userId?: string | null): ThemeName {
  try {
    const perUser = userId ? localStorage.getItem(storageKey(userId)) : null;
    const value = perUser || localStorage.getItem(storageKey()) || localStorage.getItem('theme');
    if (value === 'estrada' || value === 'dark') return 'estrada';
    return 'central';
  } catch {
    return 'central';
  }
}

export function applyTheme(theme: ThemeName, userId?: string | null): void {
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.classList.toggle('dark', theme === 'estrada');
  try {
    localStorage.setItem(storageKey(userId), theme);
    localStorage.setItem(storageKey(), theme);
    localStorage.setItem('theme', theme === 'estrada' ? 'dark' : 'light');
  } catch { /* aparelho sem armazenamento: tema vale na sessão */ }
  window.dispatchEvent(new CustomEvent('atendo-theme-change', { detail: theme }));
}

export function currentTheme(): ThemeName {
  return document.documentElement.dataset.theme === 'estrada' ? 'estrada' : 'central';
}
