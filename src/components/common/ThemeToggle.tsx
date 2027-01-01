import React, { useEffect, useRef, useState } from 'react';
import { Moon, Sun } from 'lucide-react';
import { applyTheme, currentTheme, storedTheme, THEMES, type ThemeName } from '../../theme';
import { useAuth } from '../../context/AuthContext';
import { api } from '../../services/api';

// Seletor de tema pelo nome: Central de Controle (padrão) ou
// Estrada Noturna (opcional). A escolha fica salva para o usuário.
export const ThemeToggle: React.FC = () => {
  const { user } = useAuth();
  const [theme, setTheme] = useState<ThemeName>(() => currentTheme());
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const saved = (user as any)?.uiTheme as ThemeName | undefined;
    const initial = saved === 'estrada' || saved === 'central' ? saved : storedTheme(user?.id);
    applyTheme(initial, user?.id);
    setTheme(initial);
  }, [user?.id, (user as any)?.uiTheme]);

  useEffect(() => {
    const onDoc = (event: MouseEvent) => { if (!ref.current?.contains(event.target as Node)) setOpen(false); };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey); };
  }, []);

  const choose = (next: ThemeName) => {
    applyTheme(next, user?.id);
    setTheme(next);
    setOpen(false);
    if (user) void api.updateProfile({ uiTheme: next }).catch(() => undefined);
  };

  const current = THEMES.find(item => item.id === theme) || THEMES[0];

  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen(value => !value)}
        type="button"
        className="min-h-11 px-3 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 transition-all cursor-pointer flex items-center gap-2 shadow-xs active:scale-95 text-xs font-bold"
        title={`Tema atual: ${current.name}. Toque para trocar.`}
        aria-label={`Tema do painel: ${current.name}`}
        aria-expanded={open}
      >
        {theme === 'estrada' ? <Moon className="w-5 h-5 text-amber-400" /> : <Sun className="w-5 h-5 text-amber-500" />}
        <span className="hidden lg:inline">{current.name}</span>
      </button>
      {open && (
        <div className="absolute right-0 top-full mt-2 z-50 w-72 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl p-2" role="menu" aria-label="Escolher tema do painel">
          <p className="px-3 pt-2 pb-1 text-[11px] font-black uppercase tracking-wider text-slate-400">Tema do painel</p>
          {THEMES.map(item => (
            <button
              key={item.id}
              type="button"
              role="menuitemradio"
              aria-checked={theme === item.id}
              onClick={() => choose(item.id)}
              className={`w-full text-left rounded-xl px-3 py-3 cursor-pointer border-2 ${theme === item.id ? 'border-emerald-600 bg-emerald-50 dark:bg-emerald-950/40' : 'border-transparent hover:bg-slate-50 dark:hover:bg-slate-800'}`}
            >
              <span className="block h-10 rounded-lg mb-2" style={{ background: item.id === 'central' ? 'linear-gradient(180deg,#132433 30%,#f3f5f7 30%)' : 'linear-gradient(180deg,#100d0a 30%,#241d16 30%)', boxShadow: item.id === 'estrada' ? 'inset 0 -6px 0 #f5a623' : undefined }} />
              <span className="block text-sm font-black text-slate-900 dark:text-white">{item.name}{theme === item.id ? ' · tema atual' : ''}</span>
              <span className="block text-xs text-slate-500 dark:text-slate-400 mt-0.5">{item.description}</span>
            </button>
          ))}
          <p className="px-3 py-2 text-[11px] text-slate-400">A escolha fica salva para você.</p>
        </div>
      )}
    </div>
  );
};
