import { confirmDialog, notify } from '../common/feedback';
import React, { useEffect, useState } from 'react';
import { clientApi, userFacingError } from '../../services/api';
import { Client } from '../../types';
import { AddressAutocomplete } from '../common/AddressAutocomplete';
import { CepLookupField } from '../common/CepLookupField';
import { dedupeById, displayText, formatCnpjBR, formatPhoneBR } from '../../utils/format';
import { formatCnpj } from '../../services/api';

const empty = { cnpj: '', legalName: '', tradeName: '', email: '', phone: '', address: '', number: '', complement: '', neighborhood: '', zipCode: '', city: '', state: '' };

export const ClientManager: React.FC = () => {
  const [items, setItems] = useState<Client[]>([]);
  const [draft, setDraft] = useState<any>(empty);
  const [selected, setSelected] = useState<Client | null>(null);
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [lookupLoading, setLookupLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [success, setSuccess] = useState('');
  const [formOpen, setFormOpen] = useState(false);

  const refresh = async (term = search) => { 
    setLoading(true); 
    try { const data = await clientApi.list(term); setItems(dedupeById(Array.isArray(data) ? data : [])); } 
    catch (e: any) { setError(userFacingError(e, 'Não foi possível concluir esta operação.')); } 
    finally { setLoading(false); } 
  };
  
  useEffect(() => { void refresh(''); }, []);
  
  const lookup = async () => { 
    try { 
      setLookupLoading(true); 
      setError(''); 
      const result = await clientApi.lookupCnpj(draft.cnpj); 
      const data = result.data; 
      const e = data.estabelecimento || data; 
      setDraft({ 
        ...draft, 
        cnpj: result.cnpj, 
        legalName: data.razao_social || '', 
        tradeName: e.nome_fantasia || '', 
        email: e.email || '', 
        phone: e.telefone1 || '', 
        address: e.logradouro || '', 
        number: e.numero || '', 
        complement: e.complemento || '', 
        neighborhood: e.bairro || '', 
        zipCode: e.cep || '', 
        city: e.cidade?.nome || '', 
        state: e.estado?.sigla || '', 
        source: 'CNPJ_WS',
        cnpjData: data
      });
      setSuccess('Dados do CNPJ consultados e preenchidos no formulário. Nada foi salvo: confira e clique em Salvar cliente.');
    } 
    catch (e: any) { setError(userFacingError(e, 'Não foi possível concluir esta operação.')); } 
    finally { setLookupLoading(false); } 
  };
  
  const save = async () => {
    if (saving) return;
    try {
      setSaving(true);
      setError('');
      setSuccess('');
      const item = selected ? await clientApi.update(selected.id, draft) : await clientApi.create(draft);
      setSelected(item);
      setDraft(item);
      await refresh();
      setSuccess('Cliente salvo com sucesso.');
    }
    catch (e: any) { setError(userFacingError(e, 'Não foi possível concluir esta operação.')); }
    finally { setSaving(false); }
  };
  
  const archive = async () => {
    if (!selected) return;
    if (!await confirmDialog(`Arquivar o cliente ${selected.name || ''}? Ele sai da lista ativa, mas o histórico é mantido.`, { confirmLabel: 'Arquivar cliente' })) return;
    try { 
      await clientApi.remove(selected.id); 
      setSelected(null);
      setDraft(empty);
      setFormOpen(false);
      await refresh();
    } 
    catch (e: any) { setError(userFacingError(e, 'Não foi possível concluir esta operação.')); } 
  };
  
  const field = (key: string, label: string) => (
    <label htmlFor={`cliente-campo-${key}` } className="text-sm font-semibold">{label}
      <input id={`cliente-campo-${key}`} value={key === 'phone' ? (formatPhoneBR(draft[key]) === '—' ? (draft[key] || '') : formatPhoneBR(draft[key])) : (draft[key] || '')} onChange={e => setDraft({ ...draft, [key]: e.target.value })} className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2" inputMode={key === 'phone' ? 'tel' : undefined} />
    </label>
  );

  return (
    <section className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <p className="text-xs font-black uppercase tracking-widest text-indigo-600">Cadastro de Clientes</p>
          <h1 className="text-2xl font-black">Clientes e empresas</h1>
        </div>
        <button onClick={() => { setSelected(null); setDraft(empty); setSuccess(''); setError(''); setFormOpen(true); }} className="rounded-xl bg-indigo-600 px-4 py-2 text-sm font-bold text-white cursor-pointer hover:bg-indigo-700">Novo cliente</button>
      </div>
      
      {error && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900/40 dark:bg-red-950/20 dark:text-red-300">{error}</div>}
      {success && <div role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm font-semibold text-emerald-700 dark:border-emerald-900/40 dark:bg-emerald-950/20 dark:text-emerald-300">{success}</div>}
      
      <div className={`grid gap-6 ${formOpen ? 'lg:grid-cols-[280px_1fr]' : 'lg:grid-cols-[minmax(280px,560px)]'}`}>
        <div className="space-y-2">
          <div className="flex gap-2">
            <input value={search} onChange={e => setSearch(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void refresh(); }} placeholder="Buscar CNPJ ou razão social" className="min-w-0 flex-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-2 text-sm"  inputMode="numeric" />
            <button onClick={() => void refresh()} className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 text-sm font-bold cursor-pointer hover:bg-slate-50">Buscar</button>
          </div>
          {loading ? (
            <p>Carregando...</p>
          ) : items.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 text-center space-y-3">
              {error ? (
                <>
                  <p className="text-sm text-slate-500">Os clientes não puderam ser carregados.</p>
                  <button onClick={() => void refresh()} className="min-h-11 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-bold text-white cursor-pointer hover:bg-indigo-700">Tentar de novo</button>
                </>
              ) : search.trim() ? (
                <>
                  <p className="text-sm text-slate-500">Nenhum cliente encontrado para esta busca.</p>
                  <button onClick={() => { setSearch(''); void refresh(''); }} className="min-h-11 rounded-lg border border-slate-200 dark:border-slate-700 px-4 py-2 text-sm font-bold cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800">Limpar busca</button>
                </>
              ) : (
                <>
                  <p className="text-sm font-bold text-slate-700 dark:text-slate-200">Nenhum cliente cadastrado ainda.</p>
                  <p className="text-xs text-slate-500">Clique em Cadastrar cliente e informe o CNPJ para preencher os dados automaticamente.</p>
                  <button onClick={() => { setSelected(null); setDraft(empty); setSuccess(''); setError(''); setFormOpen(true); }} className="min-h-11 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-bold text-white cursor-pointer hover:bg-indigo-700">Cadastrar cliente</button>
                </>
              )}
            </div>
          ) : items.map(item => (
            <button key={item.id} onClick={() => { setSelected(item); setDraft({ ...item, cnpj: formatCnpjBR(item.cnpj), phone: formatPhoneBR(item.phone) === '—' ? (item.phone || '') : formatPhoneBR(item.phone) }); setSuccess(''); setFormOpen(true); }} className={`w-full rounded-xl border p-3 text-left cursor-pointer transition-colors ${selected?.id === item.id ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-950/40' : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 hover:bg-slate-50'}`}>
              <div className="font-bold">{displayText(item.legalName)}</div>
              <div className="text-xs text-slate-500 break-words">{formatCnpjBR(item.cnpj)} · {displayText(item.city, 'Sem cidade')}{item.phone ? <> · {formatPhoneBR(item.phone)}</> : null}</div>
            </button>
          ))}
        </div>
        
        {formOpen && (
        <div className="rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 p-5 shadow-sm">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-black">{selected ? 'Editar cliente' : 'Novo cliente'}</h2>
            <button type="button" onClick={() => { setFormOpen(false); setSelected(null); setDraft(empty); setSuccess(''); setError(''); }} className="min-h-11 rounded-lg border border-slate-200 dark:border-slate-700 px-4 py-2 text-sm font-bold cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800">Cancelar e voltar</button>
          </div>
          <div className="mb-4 flex gap-2">
            <input value={draft.cnpj || ''} onChange={e => setDraft({ ...draft, cnpj: formatCnpj(e.target.value) })} placeholder="00.000.000/0000-00" maxLength={18} className="min-w-0 flex-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2"  inputMode="numeric" aria-label="CNPJ" />
            <button type="button" onClick={() => void lookup()} disabled={lookupLoading} className="shrink-0 rounded-lg bg-emerald-600 px-3 text-sm font-bold text-white disabled:opacity-50 cursor-pointer hover:bg-emerald-700">{lookupLoading ? 'Consultando…' : 'Consultar CNPJ'}</button>
          </div>
          <p className="-mt-2 mb-4 text-xs text-slate-500">Consultar CNPJ e CEP só preenche o formulário. Nada é salvo até você clicar em Salvar cliente.</p>
          
          <div className="grid gap-3 md:grid-cols-2">
            {field('legalName', 'Razão social')}
            {field('tradeName', 'Nome fantasia')}
            {field('email', 'E-mail')}
            {field('phone', 'Telefone')}
            
            <label className="text-sm font-semibold">
              Logradouro (Endereço)
              <AddressAutocomplete 
                value={draft.address || ''} 
                className="mt-1"
                placeholder="Buscar rua, avenida..."
                onSelect={(data) => setDraft((prev: any) => ({ 
                  ...prev, 
                  address: data.address,
                  number: data.number || prev.number,
                  neighborhood: data.neighborhood || prev.neighborhood,
                  zipCode: data.zipCode || prev.zipCode,
                  city: data.city || prev.city,
                  state: data.state || prev.state
                }))} 
              />
            </label>
            
            {field('number', 'Número')}
            {field('complement', 'Complemento')}
            {field('neighborhood', 'Bairro')}
            <label className="text-sm font-semibold">CEP (consultar preenche o endereço)
              <CepLookupField value={draft.zipCode || ''} className="mt-1" onChange={zipCode => setDraft({ ...draft, zipCode })} onFound={data => setDraft((prev: any) => ({ ...prev, zipCode: data.zipCode, address: data.address || prev.address, neighborhood: data.neighborhood || prev.neighborhood, city: data.city || prev.city, state: data.state || prev.state }))} />
            </label>
            {field('city', 'Cidade')}
            {field('state', 'UF')}
          </div>
          
          <div className="mt-5 flex gap-2">
            <button onClick={() => void save()} disabled={saving} className="min-h-11 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-bold text-white cursor-pointer hover:bg-indigo-700 disabled:opacity-50">{saving ? 'Salvando…' : 'Salvar cliente'}</button>
            <button type="button" onClick={() => { setFormOpen(false); setSelected(null); setDraft(empty); setSuccess(''); setError(''); }} className="min-h-11 rounded-lg border border-slate-200 dark:border-slate-700 px-4 py-2 text-sm font-bold cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800">Cancelar</button>
            {selected && <button onClick={() => void archive()} className="rounded-lg border border-red-200 px-4 py-2 text-sm font-bold text-red-700 cursor-pointer hover:bg-red-50">Arquivar</button>}
          </div>
        </div>
        )}
      </div>
    </section>
  );
};

export default ClientManager;
