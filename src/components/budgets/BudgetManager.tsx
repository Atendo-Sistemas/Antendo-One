import { confirmDialog } from '../common/feedback';
import { budgetStatusLabel } from '../../utils/labels';
import { dedupeById, displayText, formatBRL, formatCnpjBR, formatDateBR, safeNumber } from '../../utils/format';
import React, { useEffect, useState } from 'react';
import { budgetApi, clientApi, tenantApi, publicTrackingApi, formatCnpj, normalizeCnpj } from '../../services/api';
import { Budget, Client, BudgetExpense } from '../../types';
import { AddressAutocomplete } from '../common/AddressAutocomplete';
import { CepLookupField } from '../common/CepLookupField';
import { useAuth } from '../../context/AuthContext';
import { calculateBudget } from '../../services/budgetCalculation';

const empty = { clientId: undefined, clientName: '', date: new Date().toISOString().substring(0, 10), origin: { address: '', city: '', state: '' }, destination: { address: '', city: '', state: '' }, distanceKm: 0, pricePerKm: 0, tolls: 0, insurance: 0, cargoType: '', weightKg: 0, quantity: 0, vehicleType: '', bodyType: '', bodyTypeOther: '', dailyRate: 0, dailyCount: 0, assistantCount: 0, assistantDailyRate: 0, driverPassed: 0, driverPaid: 0, priceTableReference: '', status: 'RASCUNHO' as const, profitValue: 15, expenses: [] };

export const BudgetManager: React.FC = () => {
  const { user } = useAuth();
  const isSuperAdmin = user?.role === 'SUPER_ADMIN';
  const [items, setItems] = useState<Budget[]>([]);
  const [clients, setClients] = useState<Client[]>([]);
  const [selected, setSelected] = useState<Budget | null>(null);
  const [draft, setDraft] = useState<any>(empty);
  const [search, setSearch] = useState('');
  const [cnpj, setCnpj] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [success, setSuccess] = useState('');
  const [cnpjLoading, setCnpjLoading] = useState(false);
  const [routeLoading, setRouteLoading] = useState(false);
  const [tenants, setTenants] = useState<any[]>([]);
  const [selectedTenantId, setSelectedTenantId] = useState(user?.tenantId || '');
  const [formOpen, setFormOpen] = useState(false);
  const [preview, setPreview] = useState({ routeCost: 0, expenseTotal: 0, subtotal: 0, taxes: 0, cost: 0, profit: 0, total: 0 });

  const refresh = async () => {
    setLoading(true);
    try {
      const tenantId = isSuperAdmin ? selectedTenantId : undefined;
      const [b, c] = await Promise.all([budgetApi.list(search, tenantId), clientApi.list('', tenantId)]);
      setItems(dedupeById(Array.isArray(b) ? b : []));
      setClients(dedupeById(Array.isArray(c) ? c : []));
    } catch (e: any) { setError(e.message); }
    finally { setLoading(false); }
  };

  useEffect(() => {
    if (isSuperAdmin) void tenantApi.getTenants().then(setTenants).catch((e: any) => setError(e.message));
  }, [isSuperAdmin]);
  useEffect(() => {
    if (!isSuperAdmin && user?.tenantId) setSelectedTenantId(user.tenantId);
  }, [isSuperAdmin, user?.tenantId]);
  useEffect(() => { void refresh(); }, [search, selectedTenantId]);

  useEffect(() => {
    if (!draft) return;
    // Mesmo cálculo do servidor (taxes/profitType do rascunho), para o
    // preview mostrar exatamente o total que será salvo.
    const financials = calculateBudget(draft);
    setPreview({ routeCost: financials.routeCost, expenseTotal: financials.totalExpenses, subtotal: financials.subtotal, taxes: financials.totalTaxes, cost: financials.totalCost, profit: financials.profit, total: financials.totalFreight });
  }, [draft]);

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setError('');
    setSuccess('');
    try {
      const payload = { ...draft, ...(isSuperAdmin ? { tenantId: selectedTenantId } : {}), totalValue: preview.total };
      const item = selected ? await budgetApi.update(selected.id, payload) : await budgetApi.create(payload);
      setSelected(item);
      setDraft(item);
      await refresh();
      setSuccess('Orçamento salvo com sucesso.');
    } catch (e: any) { setError(e.message); }
    finally { setSaving(false); }
  };

  const status = async (s: Budget['status']) => {
    if (!selected) return;
    setError('');
    try {
      await budgetApi.status(selected.id, s);
      const updated = { ...selected, status: s };
      setSelected(updated);
      setDraft(updated);
      await refresh();
    } catch (e: any) { setError(e.message); }
  };

  const lookupClient = async () => {
    const normalizedCnpj = normalizeCnpj(cnpj);
    if (normalizedCnpj.length !== 14) {
      setError('Informe um CNPJ válido com 14 dígitos.');
      return;
    }
    if (isSuperAdmin && !selectedTenantId) {
      setError('Selecione a empresa do orçamento antes de consultar o CNPJ.');
      return;
    }
    setCnpjLoading(true);
    try {
      // The API client performs the final digit-only normalization as well;
      // keep the field value here so formatted input remains compatible with
      // existing integrations and invariant tests.
      const r = await clientApi.lookupCnpj(cnpj, isSuperAdmin ? selectedTenantId : undefined);
      const data = r.data;
      const establishment = data?.estabelecimento || data || {};
      // Consulta apenas: nenhum cliente é criado/salvo aqui. Os dados só
      // preenchem o formulário; gravar é ação explícita (Salvar orçamento).
      if (r.existingClient) {
        setDraft({ ...draft, clientId: r.existingClient.id, clientName: r.existingClient.legalName });
        setSuccess('Cliente já cadastrado nesta empresa e selecionado no orçamento. Nada foi salvo pela consulta.');
      } else {
        const legalName = data.razao_social || data.razaoSocial || data.legalName || establishment.nome_empresarial || establishment.razao_social || '';
        setDraft({ ...draft, clientId: undefined, clientName: legalName });
        setSuccess('Dados do CNPJ consultados e preenchidos no formulário. Nada foi salvo: confira e salve o orçamento quando estiver pronto.');
      }
    } catch (e: any) { setError(e.message); }
    finally { setCnpjLoading(false); }
  };

  const calculateRoute = async () => {
    if (!draft.origin?.address || !draft.destination?.address) {
      setError('Informe os endereços completos de origem e destino.');
      return;
    }
    setRouteLoading(true);
    setError('');
    try {
      const resolvePoint = async (point: any) => {
        if (Number.isFinite(point?.lat) && Number.isFinite(point?.lng)) return point;
        const query = [point.address, point.number, point.neighborhood, point.city, point.state, 'Brasil'].filter(Boolean).join(', ');
        // Geocoding is server-side and does not require the user's session.
        // This also supports older saved addresses that have no coordinates.
        const results = await publicTrackingApi.geocode(query);
        const first = results[0];
        if (!first || !Number.isFinite(first.lat) || !Number.isFinite(first.lng)) {
          throw new Error(`Não foi possível localizar o endereço: ${point.address}.`);
        }
        return { ...point, lat: first.lat, lng: first.lng, mapboxPlaceId: first.id };
      };
      const origin = await resolvePoint(draft.origin);
      const destination = await resolvePoint(draft.destination);
      const r = await budgetApi.directions(origin, destination);
      setDraft({
        ...draft,
        origin,
        destination,
        distanceKm: Math.round((safeNumber(r.distanceKm) ?? 0) * 10) / 10,
        // Persist the route geometry so the approved budget and any freight
        // created from it retain the exact Mapbox route.
        routeGeometry: r.geometry || null,
        tolls: Number.isFinite(Number(r.estimatedTolls)) ? Number(r.estimatedTolls) : (draft.tolls || 0)
      });
    } catch (e: any) { setError(e.message || 'Não foi possível calcular a rota.'); }
    finally { setRouteLoading(false); }
  };

  const isConverted = Boolean(selected && (selected.status === 'CONVERTIDO' || (selected as any).convertedFreightId));
  const convert = async () => {
    if (!selected || isConverted) return;
    if (!await confirmDialog('Converter este orçamento em frete? O orçamento ficará marcado como convertido e o frete será criado com os dados dele.', { confirmLabel: 'Converter em frete' })) return;
    try {
      await budgetApi.convert(selected.id);
      const updated = { ...selected, status: 'CONVERTIDO' as const };
      setSelected(updated);
      setDraft(updated);
      await refresh();
      setSuccess('Orçamento convertido em frete. Ele não pode ser convertido novamente.');
    } catch (e: any) { setError(e.message); }
  };

  const downloadPdf = async () => {
    if (!selected) return;
    const [{ default: JsPDF }, { default: autoTable }] = await Promise.all([import('jspdf'), import('jspdf-autotable')]);
    const doc = new JsPDF();
    doc.setFontSize(20);
    doc.text(`Orçamento ${displayText((selected as any).code, '')}`.trim(), 14, 20);
    doc.setFontSize(12);
    doc.text(`Cliente: ${displayText(draft.clientName, 'Sem cliente')}`, 14, 30);
    doc.text(`Data: ${formatDateBR(draft.date)}`, 14, 38);
    autoTable(doc, {
      startY: 50,
      head: [['Item', 'Valor']],
      body: [
        ['Custo da Rota', formatBRL(preview.routeCost)],
        ['Despesas', formatBRL(preview.expenseTotal)],
        ['Impostos', formatBRL(preview.taxes)],
        ['Lucro Estimado', formatBRL(preview.profit)],
        ['Total Geral', formatBRL(preview.total)]
      ],
    });
    doc.save(`orcamento-${displayText((selected as any).code, 'orcamento').replace(/[^\w-]+/g, '-')}.pdf`);
  };


  const brl = (v: unknown) => formatBRL(v);

  const addExpense = () => {
    setDraft({ ...draft, expenses: [...(draft.expenses || []), { id: crypto.randomUUID(), description: 'Nova despesa', quantity: 1, unitPrice: 0 }] });
  };

  const addressField = (key: 'origin' | 'destination', label: string, placeholder: string) => {
    const val = draft[key] || { address: '', city: '', state: '' };
    return (
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4">
        <h3 className="font-bold text-sm mb-3">{label}</h3>
        <div className="space-y-3">
          <label className="text-xs font-semibold block">
            Buscar por CEP
            <CepLookupField
              value={val.zipCode || ''}
              onChange={zipCode => setDraft({ ...draft, [key]: { ...val, zipCode } })}
              onFound={data => setDraft({ ...draft, [key]: { ...val, zipCode: data.zipCode, address: data.address || val.address, neighborhood: data.neighborhood || val.neighborhood, city: data.city || val.city, state: data.state || val.state, mapboxPlaceId: undefined, lat: undefined, lng: undefined }, distanceKm: 0, routeGeometry: null, tolls: 0 })}
            />
          </label>
          <label className="text-xs font-semibold block">
            Endereço Completo
            <AddressAutocomplete
              value={val.address}
              placeholder={placeholder}
              className="mt-1"
              onSelect={(data) => {
                setDraft({
                  ...draft,
                  [key]: {
                    ...val,
                    address: data.address,
                    city: data.city || val.city,
                    state: data.state || val.state,
                    number: data.number || val.number,
                    neighborhood: data.neighborhood || val.neighborhood,
                    zipCode: data.zipCode || val.zipCode,
                    mapboxPlaceId: data.mapboxPlaceId,
                    lat: data.lat,
                    lng: data.lng
                  },
                  distanceKm: 0,
                  routeGeometry: null,
                  tolls: 0
                });
              }}
            />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label htmlFor="orcamento-campo-23" className="text-xs font-semibold block">
              Cidade
              <input id="orcamento-campo-23" 
                value={val.city || ''} 
                onChange={e => setDraft({ ...draft, [key]: { ...val, city: e.target.value, mapboxPlaceId: undefined, lat: undefined, lng: undefined }, distanceKm: 0, routeGeometry: null, tolls: 0 })} 
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2" 
              />
            </label>
            <label htmlFor="orcamento-campo-22" className="text-xs font-semibold block">
              Estado (UF)
              <input id="orcamento-campo-22" 
                value={val.state || ''} 
                maxLength={2}
                onChange={e => setDraft({ ...draft, [key]: { ...val, state: e.target.value.toUpperCase(), mapboxPlaceId: undefined, lat: undefined, lng: undefined }, distanceKm: 0, routeGeometry: null, tolls: 0 })} 
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2 uppercase" 
               autoCapitalize="characters" />
            </label>
          </div>
        </div>
      </div>
    );
  };

  const isVehicleCargo = /ve[ií]culo|caminh[aã]o|implemento/i.test(String(draft.cargoType || ''));

  return (
    <section className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <p className="text-xs font-black uppercase tracking-widest text-indigo-600">Comercial</p>
          <h1 className="text-2xl font-black">Orçamentos</h1>
        </div>
        <button onClick={() => { setSelected(null); setDraft({ ...empty, date: new Date().toISOString().substring(0, 10) }); setSuccess(''); setError(''); setCnpj(''); if (isSuperAdmin) setSelectedTenantId(user?.tenantId || ''); setFormOpen(true); }} className="rounded-xl bg-indigo-600 px-4 py-2 text-sm font-bold text-white cursor-pointer hover:bg-indigo-700">
          Novo orçamento
        </button>
      </div>

      {error && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 dark:border-red-900/30 dark:bg-red-950/20 p-3 text-sm text-red-700 dark:text-red-300">{error}</div>}
      {success && <div role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 dark:border-emerald-900/30 dark:bg-emerald-950/20 p-3 text-sm font-semibold text-emerald-700 dark:text-emerald-300">{success}</div>}

      <div className={`grid gap-6 ${formOpen ? 'lg:grid-cols-[280px_1fr]' : 'lg:grid-cols-[minmax(280px,560px)]'}`}>
        <div className="space-y-2">
          <div className="flex gap-2">
            <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Buscar orçamento..." className="min-w-0 flex-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-2 text-sm" />
          </div>
          {loading ? (
            <p className="text-sm text-slate-500 py-4">Carregando...</p>
          ) : items.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 text-center space-y-3">
              {error ? (
                <>
                  <p className="text-sm text-slate-500">Os orçamentos não puderam ser carregados.</p>
                  <button onClick={() => void refresh()} className="min-h-11 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-bold text-white cursor-pointer hover:bg-indigo-700">Tentar de novo</button>
                </>
              ) : search.trim() ? (
                <>
                  <p className="text-sm text-slate-500">Nenhum orçamento encontrado para esta busca.</p>
                  <button onClick={() => setSearch('')} className="min-h-11 rounded-lg border border-slate-200 dark:border-slate-700 px-4 py-2 text-sm font-bold cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800">Limpar busca</button>
                </>
              ) : (
                <>
                  <p className="text-sm font-bold text-slate-700 dark:text-slate-200">Nenhum orçamento cadastrado ainda.</p>
                  <p className="text-xs text-slate-500">Clique em Novo orçamento, escolha o cliente, informe origem e destino e calcule a rota.</p>
                  <button onClick={() => { setSelected(null); setDraft({ ...empty, date: new Date().toISOString().substring(0, 10) }); setSuccess(''); setError(''); setCnpj(''); if (isSuperAdmin) setSelectedTenantId(user?.tenantId || ''); setFormOpen(true); }} className="min-h-11 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-bold text-white cursor-pointer hover:bg-indigo-700">Novo orçamento</button>
                </>
              )}
            </div>
          ) : (
            items.map(item => (
              <button
                key={item.id}
                onClick={() => { setSelected(item); setDraft(item); setSuccess(''); if (isSuperAdmin) setSelectedTenantId(item.tenantId || ''); setFormOpen(true); }}
                className={`w-full rounded-xl border p-3 text-left cursor-pointer transition-colors ${selected?.id === item.id ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-950/40' : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800'}`}
              >
                <div className="font-bold flex items-center justify-between">
                  {displayText(item.clientName, 'Sem cliente')}
                  <span className="text-[10px] uppercase bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 rounded">{budgetStatusLabel(item.status)}</span>
                </div>
                <div className="text-xs text-slate-500 mt-1">
                  {displayText(item.origin?.city)} → {displayText(item.destination?.city)}
                </div>
                <div className="text-xs font-bold text-emerald-600 mt-1">{brl((item as any).financials?.totalFreight ?? (item as any).totalValue)}</div>
              </button>
            ))
          )}
        </div>

        {formOpen && (
        <div className="rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 p-5 shadow-sm space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-black">{selected ? 'Editar orçamento' : 'Novo orçamento'}</h2>
            <button type="button" onClick={() => { setFormOpen(false); setSelected(null); setDraft(empty); setSuccess(''); setError(''); }} className="min-h-11 rounded-lg border border-slate-200 dark:border-slate-700 px-4 py-2 text-sm font-bold cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800">Cancelar e voltar</button>
          </div>
          {isConverted && <p role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm font-semibold text-emerald-700 dark:border-emerald-900/40 dark:bg-emerald-950/20 dark:text-emerald-300">Este orçamento já foi convertido em frete e não pode ser convertido novamente.</p>}
          <div className="grid gap-4 md:grid-cols-2">
            {isSuperAdmin && (
              <label htmlFor="orcamento-campo-21" className="text-sm font-semibold">Empresa do orçamento
                <select id="orcamento-campo-21" value={selectedTenantId} onChange={e => { const tenantId = e.target.value; if (tenantId === selectedTenantId) return; setSelectedTenantId(tenantId); setSelected(null); setDraft({ ...empty, tenantId }); setCnpj(''); setError(''); }} className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2" inputMode="numeric">
                  <option value="">Selecione a empresa</option>
                  {tenants.map(tenant => <option key={tenant.id} value={tenant.id}>{displayText(tenant.legalName || tenant.name)} · {formatCnpjBR(tenant.cnpj)}</option>)}
                </select>
                <span className="mt-1 block text-xs font-normal text-slate-500">A consulta de CNPJ usa somente esta empresa e não salva nada sozinha.</span>
              </label>
            )}
            <label htmlFor="orcamento-campo-20" className="text-sm font-semibold">Cliente
              <select id="orcamento-campo-20" value={draft.clientId || ''} onChange={e => {
                const c = clients.find(x => x.id === e.target.value);
                setDraft({ ...draft, clientId: c?.id || undefined, clientName: c?.legalName || draft.clientName });
              }} className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2">
                <option value="">Selecione ou informe abaixo</option>
                {clients.map(client => <option key={client.id} value={client.id}>{displayText(client.legalName)} · {formatCnpjBR(client.cnpj)}</option>)}
              </select>
              <input value={draft.clientName || ''} onChange={e => setDraft({ ...draft, clientId: undefined, clientName: e.target.value })} placeholder="Nome manual" className="mt-2 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2" />
            </label>

            <label htmlFor="orcamento-campo-19" className="text-sm font-semibold">Buscar por CNPJ
              <div className="mt-1 flex gap-2">
                <input id="orcamento-campo-19" value={cnpj} onChange={e => setCnpj(formatCnpj(e.target.value))} inputMode="numeric" maxLength={18} placeholder="00.000.000/0000-00" className="min-w-0 flex-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2" />
                <button type="button" onClick={() => void lookupClient()} disabled={cnpjLoading} className="rounded-lg bg-indigo-600 px-3 text-xs font-bold text-white disabled:opacity-50 cursor-pointer hover:bg-indigo-700">
                  {cnpjLoading ? 'Consultando…' : 'Consultar CNPJ'}
                </button>
              </div>
              <span className="mt-1 block text-xs font-normal text-slate-500">O botão só consulta e preenche o formulário. Nada é salvo até você salvar o orçamento.</span>
            </label>

            <label htmlFor="orcamento-campo-18" className="text-sm font-semibold">Data
              <input id="orcamento-campo-18" type="date" value={draft.date || ''} onChange={e => setDraft({ ...draft, date: e.target.value })} className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2" />
            </label>
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            {addressField('origin', 'Origem', 'Endereço de coleta')}
            {addressField('destination', 'Destino', 'Endereço de entrega')}
          </div>

          <div className="flex gap-2">
            <button type="button" onClick={() => void calculateRoute()} disabled={routeLoading} className="rounded-lg border border-indigo-200 bg-indigo-50 dark:bg-indigo-950/30 dark:border-indigo-900 px-4 py-2 text-sm font-bold text-indigo-700 dark:text-indigo-300 disabled:opacity-50 cursor-pointer hover:bg-indigo-100">
              {routeLoading ? 'Calculando rota…' : 'Calcular rota automaticamente'}
            </button>
            <p className="mt-1 text-[11px] text-slate-500">A distância e o trajeto são calculados automaticamente. O valor de pedágios deve ser conferido e informado no campo abaixo, pois o provedor de rotas atual não retorna tarifas de pedágio.</p>
          </div>

          <div className="grid gap-4 md:grid-cols-3">
            <label htmlFor="orcamento-campo-17" className="text-sm font-semibold">Tipo de carga
              <select id="orcamento-campo-17" value={draft.cargoType || ''} onChange={e => setDraft({ ...draft, cargoType: e.target.value, ...(e.target.value === 'VEICULO' ? { weightKg: 0, quantity: 0 } : {}) })} className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2">
                <option value="">Selecione</option>
                <option value="VEICULO">Veículo / Caminhão / Implemento</option>
                <option value="GERAL">Carga Geral</option>
                <option value="ALIMENTOS">Alimentos / Bebidas</option>
                <option value="REFRIGERADA">Refrigerada / Congelada</option>
                <option value="FRAGIL">Frágil</option>
                <option value="CONSTRUCAO">Material de Construção</option>
                <option value="MAQUINARIO">Maquinário / Peças</option>
                <option value="PERIGOSA">Perigosa</option>
              </select>
            </label>
            {!isVehicleCargo && <>
              <label htmlFor="orcamento-campo-16" className="text-sm font-semibold">Peso Total (kg)
                <input id="orcamento-campo-16" type="number" min="0" value={draft.weightKg || 0} onChange={e => setDraft({ ...draft, weightKg: Number(e.target.value) })} className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2"  inputMode="decimal" />
              </label>
              <label htmlFor="orcamento-campo-15" className="text-sm font-semibold">Volumes
                <input id="orcamento-campo-15" type="number" min="0" value={draft.quantity || 0} onChange={e => setDraft({ ...draft, quantity: Number(e.target.value) })} className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2"  inputMode="decimal" />
              </label>
            </>}
            {isVehicleCargo && <label htmlFor="orcamento-campo-14" className="text-sm font-semibold md:col-span-2">Tipo de veículo / caminhão / implemento (opcional)
              <input id="orcamento-campo-14" value={draft.vehicleType || ''} onChange={e => setDraft({ ...draft, vehicleType: e.target.value })} placeholder="Ex.: Caminhão VW 24.280, carreta, implemento" className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2" />
            </label>}
            <label htmlFor="orcamento-campo-13" className="text-sm font-semibold">Carroceria
              <select id="orcamento-campo-13" value={draft.bodyType || ''} onChange={e => setDraft({ ...draft, bodyType: e.target.value, ...(e.target.value !== 'OUTRO' ? { bodyTypeOther: '' } : {}) })} className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2">
                <option value="">Selecione</option>
                <option value="BAU">Baú Fechado</option>
                <option value="SIDER">Sider (Lona)</option>
                <option value="GRADE_BAIXA">Grade Baixa</option>
                <option value="GRANELEIRO">Graneleiro</option>
                <option value="REFRIGERADO">Refrigerado</option>
                <option value="PLATAFORMA">Plataforma</option>
                <option value="OUTRO">Outros</option>
              </select>
              {draft.bodyType === 'OUTRO' && <input value={draft.bodyTypeOther || ''} onChange={e => setDraft({ ...draft, bodyTypeOther: e.target.value })} placeholder="Informe o tipo de carroceria" className="mt-2 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2" />}
            </label>
            <label htmlFor="orcamento-campo-12" className="text-sm font-semibold">Distância (km)
              <input id="orcamento-campo-12" type="number" min="0" value={draft.distanceKm || 0} onChange={e => setDraft({ ...draft, distanceKm: Number(e.target.value) })} className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2"  inputMode="decimal" />
            </label>
            <label htmlFor="orcamento-campo-11" className="text-sm font-semibold">Valor por km rodado (R$/km)
              <input id="orcamento-campo-11" type="number" min="0" step="0.01" value={draft.pricePerKm || 0} onChange={e => setDraft({ ...draft, pricePerKm: Number(e.target.value) })} placeholder="Ex.: 4.50" className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2"  autoComplete="postal-code" inputMode="decimal" />
              <span className="mt-1 block text-xs font-normal text-slate-500">Cálculo: distância × valor por km = custo da rota.</span>
            </label>
            <label htmlFor="orcamento-campo-10" className="text-sm font-semibold">Tabela de preços
              <input id="orcamento-campo-10" value={draft.priceTableReference || ''} onChange={e => setDraft({ ...draft, priceTableReference: e.target.value })} placeholder="Referência manual" className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2" />
            </label>
            <label htmlFor="orcamento-campo-9" className="text-sm font-semibold">Pedágios Estimados
              <input id="orcamento-campo-9" type="number" min="0" step="0.01" value={draft.tolls || 0} onChange={e => setDraft({ ...draft, tolls: Number(e.target.value) })} className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2"  inputMode="decimal" />
            </label>
            <label htmlFor="orcamento-campo-8" className="text-sm font-semibold">Seguro (GRIS/Ad-Valorem)
              <input id="orcamento-campo-8" type="number" min="0" step="0.01" value={draft.insurance || 0} onChange={e => setDraft({ ...draft, insurance: Number(e.target.value) })} className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2"  inputMode="decimal" />
            </label>
            <label htmlFor="orcamento-campo-7" className="text-sm font-semibold">Diária do Motorista
              <input id="orcamento-campo-7" type="number" min="0" step="0.01" value={draft.dailyRate || 0} onChange={e => setDraft({ ...draft, dailyRate: Number(e.target.value) })} className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2"  inputMode="decimal" />
            </label>
            <label htmlFor="orcamento-campo-6" className="text-sm font-semibold">Quantidade de Diárias
              <input id="orcamento-campo-6" type="number" min="0" value={draft.dailyCount || 0} onChange={e => setDraft({ ...draft, dailyCount: Number(e.target.value) })} className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2"  inputMode="decimal" />
            </label>
            <label htmlFor="orcamento-campo-5" className="text-sm font-semibold">Quantidade de Ajudantes
              <input id="orcamento-campo-5" type="number" min="0" value={draft.assistantCount || 0} onChange={e => setDraft({ ...draft, assistantCount: Number(e.target.value) })} className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2"  inputMode="decimal" />
            </label>
            <label htmlFor="orcamento-campo-4" className="text-sm font-semibold">Valor Diário (Por Ajudante)
              <input id="orcamento-campo-4" type="number" min="0" step="0.01" value={draft.assistantDailyRate || 0} onChange={e => setDraft({ ...draft, assistantDailyRate: Number(e.target.value) })} className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2"  inputMode="decimal" />
            </label>
          </div>

          <div className="pt-6 border-t border-slate-200 dark:border-slate-800">
            <div className="flex items-center justify-between mb-4">
              <h2 className="font-black">Despesas Extras da Viagem</h2>
              <button onClick={addExpense} className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1 text-xs font-bold cursor-pointer hover:bg-slate-50">
                Adicionar despesa
              </button>
            </div>
            
            {(draft.expenses || []).map((expense: BudgetExpense, index: number) => (
              <div key={expense.id} className="mt-2 flex flex-wrap sm:flex-nowrap gap-2 items-center">
                <input 
                  value={expense.description} 
                  onChange={e => { const expenses = [...draft.expenses]; expenses[index] = { ...expense, description: e.target.value }; setDraft({ ...draft, expenses }); }} 
                  className="flex-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2 text-sm" 
                  placeholder="Descrição da despesa (ex: Chapa, Balsa)"
                />
                <input 
                  type="number" min="0" 
                  value={expense.quantity} 
                  onChange={e => { const expenses = [...draft.expenses]; expenses[index] = { ...expense, quantity: Number(e.target.value) }; setDraft({ ...draft, expenses }); }} 
                  className="w-20 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2 text-sm text-center" 
                  title="Quantidade"
                 inputMode="decimal" />
                <input 
                  type="number" min="0" step="0.01" 
                  value={expense.unitPrice} 
                  onChange={e => { const expenses = [...draft.expenses]; expenses[index] = { ...expense, unitPrice: Number(e.target.value) }; setDraft({ ...draft, expenses }); }} 
                  className="w-28 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2 text-sm text-right" 
                  title="Valor Unitário (R$)"
                 inputMode="decimal" />
                <button 
                  onClick={() => {
                    const expenses = [...draft.expenses];
                    expenses.splice(index, 1);
                    setDraft({ ...draft, expenses });
                  }}
                  className="p-2 text-red-500 hover:bg-red-50 dark:hover:bg-red-950/30 rounded-lg cursor-pointer"
                  title="Remover despesa"
                >
                  &times;
                </button>
              </div>
            ))}
            {(!draft.expenses || draft.expenses.length === 0) && (
              <p className="text-xs text-slate-500 text-center py-4 border border-dashed border-slate-300 dark:border-slate-700 rounded-lg">Nenhuma despesa extra adicionada.</p>
            )}
          </div>

          <div className="grid gap-4 md:grid-cols-3 pt-6 border-t border-slate-200 dark:border-slate-800">
            <label htmlFor="orcamento-campo-3" className="text-sm font-semibold">Lucro Previsto ({draft.profitType === 'FIXO' ? 'R$' : '%'})
              <input id="orcamento-campo-3" type="number" value={draft.profitValue || 0} onChange={e => setDraft({ ...draft, profitValue: Number(e.target.value) })} className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2"  inputMode="decimal" />
            </label>
            <label htmlFor="orcamento-campo-2" className="text-sm font-semibold">Valor informado ao motorista (R$)
              <input id="orcamento-campo-2" type="number" value={draft.driverPassed || 0} onChange={e => setDraft({ ...draft, driverPassed: Number(e.target.value) })} className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2"  inputMode="decimal" />
            </label>
            <label htmlFor="orcamento-campo-1" className="text-sm font-semibold">Valor pago ao motorista (R$)
              <input id="orcamento-campo-1" type="number" value={draft.driverPaid || 0} onChange={e => setDraft({ ...draft, driverPaid: Number(e.target.value) })} className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2"  inputMode="decimal" />
            </label>
          </div>

          <div className="grid grid-cols-2 gap-3 rounded-xl bg-slate-900 dark:bg-black p-5 text-white md:grid-cols-6 mt-6 shadow-inner">
            <div>
              <span className="text-xs text-slate-400">Despesas</span>
              <strong className="block text-sm">{brl(preview.expenseTotal)}</strong>
            </div>
            <div>
              <span className="text-xs text-slate-400">Rota (km + pedágios)</span>
              <strong className="block text-sm">{brl(preview.routeCost + (draft.tolls || 0))}</strong>
            </div>
            <div>
              <span className="text-xs text-slate-400">Impostos Estimados</span>
              <strong className="block text-sm">{brl(preview.taxes)}</strong>
            </div>
            <div>
              <span className="text-xs text-slate-400">Custo Total Estimado</span>
              <strong className="block text-sm">{brl(preview.cost)}</strong>
            </div>
            <div>
              <span className="text-xs text-slate-400">Lucro Estimado</span>
              <strong className="block text-sm">{brl(preview.profit)}</strong>
            </div>
            <div className="col-span-2 md:col-span-1 border-t md:border-t-0 md:border-l border-slate-700 pt-2 md:pt-0 md:pl-4">
              <span className="text-xs text-emerald-300">Valor cobrado do cliente (total do frete)</span>
              <strong className="block text-lg text-emerald-300">{brl(preview.total)}</strong>
            </div>
          </div>

          <div className="pt-6 flex flex-wrap gap-3">
            <button onClick={save} disabled={saving} className="rounded-xl bg-emerald-600 px-6 py-2.5 text-sm font-bold text-white disabled:opacity-50 cursor-pointer hover:bg-emerald-700 shadow-md">
              {saving ? 'Salvando…' : 'Salvar Orçamento'}
            </button>
            
            <button type="button" onClick={() => { setFormOpen(false); setSelected(null); setDraft(empty); setSuccess(''); setError(''); }} className="rounded-xl border border-slate-300 dark:border-slate-700 px-4 py-2 text-sm font-bold cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800">
              Cancelar
            </button>
            {selected && (
              <>
                <button onClick={downloadPdf} className="rounded-xl border border-slate-300 dark:border-slate-700 px-4 py-2 text-sm font-bold cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800">
                  Baixar PDF
                </button>
                {!isConverted && <>
                <div className="h-10 w-px bg-slate-200 dark:bg-slate-700 mx-1 hidden md:block"></div>
                <button onClick={() => status('EM_ANALISE')} className="rounded-xl border border-blue-200 bg-blue-50 dark:bg-blue-950/30 text-blue-700 dark:text-blue-400 px-4 py-2 text-sm font-bold cursor-pointer hover:bg-blue-100">
                  Enviar para Análise
                </button>
                <button onClick={() => status('APROVADO')} className="rounded-xl border border-emerald-200 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-400 px-4 py-2 text-sm font-bold cursor-pointer hover:bg-emerald-100">
                  Marcar Aprovado
                </button>
                <button onClick={convert} className="rounded-xl bg-indigo-600 px-4 py-2 text-sm font-bold text-white cursor-pointer hover:bg-indigo-700 shadow-sm ml-auto">
                  Converter em Frete
                </button>
                </>}
              </>
            )}
          </div>
        </div>
        )}
      </div>
    </section>
  );
};

export default BudgetManager;
