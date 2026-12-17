import React, { useEffect, useState } from 'react';
import { api } from '../../services/api';
import { CompanyStop, LodgingPartner } from '../../types';
import { AddressAutocomplete } from '../common/AddressAutocomplete';
import { confirmDialog, notify } from '../common/feedback';

const emptyForm = { name: '', address: '', city: '', state: '', phone: '', discount: '', rules: '', type: 'PARADA' };

export const CompanyStopsPanel: React.FC = () => {
  const [stops, setStops] = useState<CompanyStop[]>([]);
  const [partners, setPartners] = useState<LodgingPartner[]>([]);
  const [tab, setTab] = useState<'stops' | 'lodging'>('stops');
  const [form, setForm] = useState(emptyForm);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [initialForm, setInitialForm] = useState(emptyForm);
  const dirty = JSON.stringify(form) !== JSON.stringify(initialForm);

  const load = async () => { 
    const [s, p] = await Promise.all([api.getCompanyStops(), api.getLodgingPartners()]); 
    setStops(s); 
    setPartners(p); 
  };

  useEffect(() => { void load(); }, []);

  const startEdit = (item: any) => { const filled = { name: item.name || '', address: item.address || '', city: item.city || '', state: item.state || '', phone: item.phone || '', discount: item.discount || '', rules: item.rules || '', type: item.type || 'PARADA' }; setEditingId(item.id); setError(''); setForm(filled); setInitialForm(filled); };
  const cancelEdit = async () => {
    if (dirty && !await confirmDialog('Você alterou os dados e ainda não salvou. Sair sem salvar?', { confirmLabel: 'Sair sem salvar' })) return;
    setEditingId(null); setForm(emptyForm); setInitialForm(emptyForm); setError('');
  };
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true); setError('');
    try {
      if (editingId) {
        if (tab === 'stops') await api.updateCompanyStop(editingId, form as any);
        else await api.updateLodgingPartner(editingId, form as any);
        notify(tab === 'stops' ? 'Local atualizado.' : 'Hospedagem atualizada.');
      } else {
        if (tab === 'stops') await api.createCompanyStop(form as any);
        else await api.createLodgingPartner(form as any);
        notify(tab === 'stops' ? 'Local cadastrado.' : 'Hospedagem cadastrada.');
      }
      setEditingId(null); setForm(emptyForm); setInitialForm(emptyForm);
      await load();
    } catch (err: any) {
      setError(err?.message || 'Não foi possível salvar. Confira os dados e tente de novo.');
    } finally { setSaving(false); }
  };

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
      <h1 className="text-xl font-black text-slate-900 dark:text-white">Paradas e hospedagens da empresa</h1>
      <p className="mt-1 text-sm text-slate-500">Cada empresa administra seus próprios pontos. Eles não são compartilhados publicamente com outras empresas.</p>
      
      <div className="mt-5 flex gap-2">
        <button onClick={() => setTab('stops')} className={`rounded-lg px-3 py-2 text-xs font-bold ${tab === 'stops' ? 'bg-emerald-600 text-white' : 'bg-slate-100 dark:bg-slate-800'}`}>Locais de parada</button>
        <button onClick={() => setTab('lodging')} className={`rounded-lg px-3 py-2 text-xs font-bold ${tab === 'lodging' ? 'bg-emerald-600 text-white' : 'bg-slate-100 dark:bg-slate-800'}`}>Hospedagens parceiras</button>
      </div>

      <form onSubmit={submit} className="mt-4 grid gap-3 sm:grid-cols-2">
        <label className="text-xs font-semibold">Nome *<input required placeholder="Nome" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} className="mt-1 w-full rounded-lg border border-slate-200 p-2 text-sm dark:border-slate-800 dark:bg-slate-950" /></label>
        
        <AddressAutocomplete 
          required 
          value={form.address} 
          placeholder="Buscar endereço..."
          onSelect={(data) => setForm(prev => ({ 
            ...prev, 
            address: data.address, 
            city: data.city || prev.city, 
            state: data.state || prev.state 
          }))} 
        />
        
        <label className="text-xs font-semibold">Cidade *<input required placeholder="Cidade" value={form.city} onChange={e => setForm({ ...form, city: e.target.value })} className="mt-1 w-full rounded-lg border border-slate-200 p-2 text-sm dark:border-slate-800 dark:bg-slate-950" /></label>
        <label className="text-xs font-semibold">UF *<input required maxLength={2} placeholder="UF" value={form.state} onChange={e => setForm({ ...form, state: e.target.value })} className="mt-1 w-full rounded-lg border border-slate-200 p-2 text-sm uppercase dark:border-slate-800 dark:bg-slate-950"  autoCapitalize="characters" /></label>
        <label className="text-xs font-semibold">Telefone/WhatsApp<input placeholder="Telefone/WhatsApp" value={form.phone} onChange={e => setForm({ ...form, phone: e.target.value })} className="mt-1 w-full rounded-lg border border-slate-200 p-2 text-sm dark:border-slate-800 dark:bg-slate-950"  autoComplete="tel" inputMode="tel" /></label>
        
        {tab === 'stops' ? (
          <label className="text-xs font-semibold">Tipo de local<select value={form.type} onChange={e => setForm({ ...form, type: e.target.value })} className="mt-1 w-full rounded-lg border border-slate-200 p-2 text-sm dark:border-slate-800 dark:bg-slate-950">
            <option value="PARADA">Parada</option>
            <option value="POSTO">Posto</option>
            <option value="RESTAURANTE">Restaurante</option>
            <option value="OFICINA">Oficina</option>
            <option value="OUTRO">Outro</option>
          </select></label>
        ) : (
          <>
            <label className="text-xs font-semibold">Desconto da parceria<input placeholder="Desconto" value={form.discount} onChange={e => setForm({ ...form, discount: e.target.value })} className="mt-1 w-full rounded-lg border border-slate-200 p-2 text-sm dark:border-slate-800 dark:bg-slate-950" /></label>
            <label className="text-xs font-semibold">Regras da parceria<input placeholder="Regras da parceria" value={form.rules} onChange={e => setForm({ ...form, rules: e.target.value })} className="mt-1 w-full rounded-lg border border-slate-200 p-2 text-sm dark:border-slate-800 dark:bg-slate-950 sm:col-span-2" /></label>
          </>
        )}
        
        {error && <p role="alert" className="field-error sm:col-span-2">{error}</p>}
        <div className="flex flex-wrap gap-2 sm:col-span-2">
          <button disabled={saving} className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-bold text-white hover:bg-emerald-700 disabled:opacity-50">
            {saving ? 'Salvando…' : editingId ? 'Salvar alterações' : `Cadastrar ${tab === 'stops' ? 'local' : 'hospedagem'}`}
          </button>
          {editingId && <button type="button" onClick={() => void cancelEdit()} className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-bold dark:border-slate-700">Cancelar</button>}
        </div>
      </form>

      <div className="mt-6 space-y-2">
        {(tab === 'stops' ? stops : partners).map(item => (
          <div key={item.id} className="mt-1 w-full rounded-lg border border-slate-200 p-3 text-sm dark:border-slate-700 dark:bg-slate-800/50">
            <strong>{item.name}</strong>
            <span className="ml-2 text-slate-500">{item.city}/{item.state} — {item.address}</span>
            {'discount' in item && item.discount && <span className="ml-2 text-emerald-600">Desconto: {item.discount}</span>}
            <button type="button" onClick={() => startEdit(item)} className="ml-3 rounded-lg border border-slate-300 px-3 py-1 text-xs font-bold dark:border-slate-600">Editar</button>
          </div>
        ))}
      </div>
    </section>
  );
};
