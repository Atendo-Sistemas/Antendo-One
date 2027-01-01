import React, { useEffect, useState } from 'react';
import { useAuth } from '../../context/AuthContext';
import { api } from '../../services/api';
import { applyTheme, currentTheme, THEMES, type ThemeName } from '../../theme';
import { notify } from '../common/feedback';

const SWATCHES = ['#0a7a4b', '#0057a8', '#b45309', '#7c3aed', '#b42318', '#0f766e', '#334155', '#f5a623'];

// Aparência e identidade: tema pelo nome (salvo por usuário), cor de
// ação, logo e nome exibido da empresa, tema padrão da empresa.
export const AppearancePanel: React.FC = () => {
  const { user, tenant, refreshSession } = useAuth() as any;
  const [theme, setTheme] = useState<ThemeName>(() => currentTheme());
  const [accentColor, setAccentColor] = useState(tenant?.appearance?.accentColor || '#0a7a4b');
  const [logoUrl, setLogoUrl] = useState(tenant?.appearance?.logoUrl || '');
  const [displayName, setDisplayName] = useState(tenant?.appearance?.displayName || tenant?.name || '');
  const [defaultTheme, setDefaultTheme] = useState<ThemeName>(tenant?.appearance?.defaultTheme || 'central');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const canEditCompany = user?.role === 'SUPER_ADMIN' || ['EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(user?.role || '');

  useEffect(() => {
    setAccentColor(tenant?.appearance?.accentColor || '#0a7a4b');
    setLogoUrl(tenant?.appearance?.logoUrl || '');
    setDisplayName(tenant?.appearance?.displayName || tenant?.name || '');
    setDefaultTheme(tenant?.appearance?.defaultTheme || 'central');
  }, [tenant?.id]);

  const chooseTheme = (next: ThemeName) => {
    applyTheme(next, user?.id);
    setTheme(next);
    if (user) void api.updateProfile({ uiTheme: next }).catch(() => undefined);
    notify(`Tema ${THEMES.find(item => item.id === next)?.name} aplicado e salvo para você.`);
  };

  const saveCompany = async () => {
    setSaving(true); setError('');
    try {
      await api.updateTenantAppearance({ tenantId: tenant?.id, accentColor, logoUrl, displayName, defaultTheme });
      document.documentElement.style.setProperty('--ao-acc', accentColor);
      notify('Aparência e identidade salvas para a empresa.');
      if (refreshSession) await refreshSession();
    } catch (err: any) {
      setError(err?.message || 'Não foi possível salvar a aparência. Confira os campos e tente de novo.');
    } finally { setSaving(false); }
  };

  return (
    <section className="max-w-4xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-black text-slate-900 dark:text-white">Aparência e identidade</h1>
        <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">Tema pelo nome, cor de ação, logo e nome exibido — sem mexer no código. O módulo de emissão de documentos ainda não está disponível.</p>
      </div>

      <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
        <h2 className="font-black text-slate-900 dark:text-white">Tema do painel</h2>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">A escolha fica salva para o seu usuário, em qualquer aparelho.</p>
        <div className="grid sm:grid-cols-2 gap-3 mt-4">
          {THEMES.map(item => (
            <button key={item.id} type="button" onClick={() => chooseTheme(item.id)} aria-pressed={theme === item.id}
              className={`text-left rounded-2xl border-2 p-4 cursor-pointer bg-white dark:bg-slate-900 ${theme === item.id ? 'border-emerald-600' : 'border-slate-200 dark:border-slate-700'}`}>
              <span className="block h-16 rounded-xl mb-3" style={{ background: item.id === 'central' ? 'linear-gradient(180deg,#132433 28%,#f3f5f7 28%)' : 'linear-gradient(180deg,#100d0a 28%,#241d16 28%)', boxShadow: item.id === 'estrada' ? 'inset 0 -8px 0 #f5a623' : undefined }} />
              <span className="block font-black text-slate-900 dark:text-white">{item.name}{theme === item.id ? ' · tema atual' : ''}</span>
              <span className="block text-xs text-slate-500 dark:text-slate-400 mt-1">{item.description}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-5">
        <div>
          <h2 className="font-black text-slate-900 dark:text-white">Identidade da empresa</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">{canEditCompany ? 'Vale para o painel e para as páginas da empresa.' : 'Somente o administrador da empresa pode alterar. Você pode trocar o seu tema acima.'}</p>
        </div>
        <div className="flex items-center gap-4">
          {logoUrl ? <img src={logoUrl} alt="Logo da empresa" className="w-16 h-16 rounded-2xl object-contain border border-slate-200 dark:border-slate-700" />
            : <span className="w-16 h-16 rounded-2xl grid place-items-center text-2xl font-black text-white" style={{ background: accentColor }}>{(displayName || 'A').slice(0, 1).toUpperCase()}</span>}
          <div>
            <p className="font-black text-slate-900 dark:text-white">{displayName || 'Nome exibido'}</p>
            <p className="text-xs text-slate-500 dark:text-slate-400">Prévia da marca no painel</p>
          </div>
        </div>
        <div>
          <label className="field-label" htmlFor="aparencia-nome">Nome exibido</label>
          <input id="aparencia-nome" className="form-control" value={displayName} disabled={!canEditCompany} onChange={e => setDisplayName(e.target.value)} placeholder="Ex.: Transportadora Exemplo" />
        </div>
        <div>
          <label className="field-label" htmlFor="aparencia-logo">Logo (endereço https da imagem)</label>
          <input id="aparencia-logo" className="form-control" value={logoUrl} disabled={!canEditCompany} onChange={e => setLogoUrl(e.target.value)} placeholder="https://…" inputMode="url" />
          <p className="text-[11px] text-slate-400 mt-1">Deixe vazio para usar a inicial do nome na cor de ação.</p>
        </div>
        <div>
          <span className="field-label">Cor de ação</span>
          <div className="flex flex-wrap items-center gap-3 mt-2">
            {SWATCHES.map(color => (
              <button key={color} type="button" disabled={!canEditCompany} onClick={() => setAccentColor(color)} aria-label={`Cor ${color}`} aria-pressed={accentColor === color}
                className="w-11 h-11 rounded-full cursor-pointer disabled:opacity-50" style={{ background: color, outline: accentColor === color ? '3px solid currentColor' : 'none', outlineOffset: 2 }} />
            ))}
            <input type="color" aria-label="Escolher outra cor" disabled={!canEditCompany} value={accentColor} onChange={e => setAccentColor(e.target.value)} className="w-11 h-11 cursor-pointer bg-transparent" />
            <span className="text-xs font-bold text-slate-500">{accentColor}</span>
          </div>
        </div>
        <div>
          <label className="field-label" htmlFor="aparencia-tema-padrao">Tema padrão da empresa</label>
          <select id="aparencia-tema-padrao" className="form-control" value={defaultTheme} disabled={!canEditCompany} onChange={e => setDefaultTheme(e.target.value as ThemeName)}>
            {THEMES.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
          <p className="text-[11px] text-slate-400 mt-1">Quem já escolheu o próprio tema continua com a escolha dele.</p>
        </div>
        {error && <p role="alert" className="rounded-xl bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 text-sm font-semibold px-4 py-3">{error}</p>}
        {canEditCompany && (
          <button type="button" onClick={saveCompany} disabled={saving} className="min-h-11 px-5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-sm cursor-pointer disabled:opacity-60">
            {saving ? 'Salvando…' : 'Salvar aparência'}
          </button>
        )}
      </div>
    </section>
  );
};
