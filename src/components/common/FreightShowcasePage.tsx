import { cargoTypeLabel, vehicleTypeLabel, bodyTypeLabel } from '../../utils/labels';
import React, { useEffect, useMemo, useState } from 'react';
import { ArrowRight, CalendarDays, CheckCircle2, Filter, MapPin, Navigation, PackageSearch, RefreshCw, ShieldCheck, Truck } from 'lucide-react';
import { api } from '../../services/api';
import { PublicFreightSummary } from '../../types';
import { FreightInterestModal } from './FreightInterestModal';
import { PublicDriverRegistrationModal } from './PublicDriverRegistrationModal';

// Vitrine inteligente: aberta a todos. A localização do motorista logado só
// ordena e destaca (distância/selos calculados no servidor) — nenhum frete é
// escondido por distância, porque quem não está na região hoje pode estar na
// data da coleta. Filtros de proximidade/compatibilidade são opcionais.
type SortMode = 'RELEVANCIA' | 'COLETA' | 'PERTO' | 'RECENTES';

const pickupDateValue = (freight: PublicFreightSummary): number => {
  if (!freight.date) return Number.POSITIVE_INFINITY;
  const parsed = new Date(`${freight.date.slice(0, 10)}T12:00:00`).getTime();
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
};
const publishedValue = (freight: PublicFreightSummary): number => {
  const parsed = freight.publishedAt ? new Date(freight.publishedAt).getTime() : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
};
const viewerDistanceValue = (freight: PublicFreightSummary): number => {
  if (typeof freight.viewerDistanceKm === 'number') return freight.viewerDistanceKm;
  if (freight.inYourCity) return 25;
  if (freight.inYourState) return 150;
  return Number.POSITIVE_INFINITY;
};
const relativePickupLabel = (freight: PublicFreightSummary): string => {
  if (!freight.date) return 'Data a combinar';
  const pickup = new Date(`${freight.date.slice(0, 10)}T12:00:00`);
  if (Number.isNaN(pickup.getTime())) return 'Data a combinar';
  const today = new Date();
  today.setHours(12, 0, 0, 0);
  const days = Math.round((pickup.getTime() - today.getTime()) / 86_400_000);
  const formatted = pickup.toLocaleDateString('pt-BR');
  if (days <= 0) return `Coleta hoje • ${formatted}`;
  if (days === 1) return `Coleta amanhã • ${formatted}`;
  return `Coleta em ${days} dias • ${formatted}`;
};

export const FreightShowcasePage: React.FC = () => {
  const [freights, setFreights] = useState<PublicFreightSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [vehicleType, setVehicleType] = useState('TODOS');
  const [sortChoice, setSortChoice] = useState<SortMode | ''>('');
  const [nearRadiusKm, setNearRadiusKm] = useState(0); // 0 = filtro desligado (padrão)
  const [compatibleOnly, setCompatibleOnly] = useState(false); // desligado por padrão
  const [selected, setSelected] = useState<PublicFreightSummary | null>(null);
  const [showDriverRegistration, setShowDriverRegistration] = useState(false);
  const load = async () => {
    try { setLoading(true); setError(null); setFreights(await api.getPublicFreights()); }
    catch (err: any) { setError(err.message || 'Não foi possível carregar os fretes públicos.'); }
    finally { setLoading(false); }
  };
  useEffect(() => { void load(); }, []);
  useEffect(() => { document.title = 'Fretes de mercadorias disponíveis | Atendo One'; }, []);
  // Personalização presente = motorista logado com localização/cadastro/veículo.
  const personalized = freights.some(f => typeof f.viewerDistanceKm === 'number' || f.inYourCity || f.inYourState || typeof f.vehicleCompatible === 'boolean');
  const hasViewerLocation = freights.some(f => typeof f.viewerDistanceKm === 'number' || f.inYourCity || f.inYourState);
  const sortMode: SortMode = sortChoice || (hasViewerLocation ? 'RELEVANCIA' : 'COLETA');
  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    const visible = freights.filter(f => {
      const matchesText = !term || [f.code, f.originCity, f.originState, f.destinationCity, f.destinationState, f.cargoType].some(value => String(value || '').toLowerCase().includes(term));
      const matchesNear = nearRadiusKm === 0
        || (typeof f.viewerDistanceKm === 'number' ? f.viewerDistanceKm <= nearRadiusKm : Boolean(f.inYourCity));
      const matchesCompatible = !compatibleOnly || f.vehicleCompatible === true;
      return matchesText && (vehicleType === 'TODOS' || f.vehicleType === vehicleType) && matchesNear && matchesCompatible;
    });
    const byPickup = (a: PublicFreightSummary, b: PublicFreightSummary) => pickupDateValue(a) - pickupDateValue(b) || publishedValue(b) - publishedValue(a);
    const sorted = [...visible];
    if (sortMode === 'COLETA') sorted.sort(byPickup);
    else if (sortMode === 'RECENTES') sorted.sort((a, b) => publishedValue(b) - publishedValue(a) || byPickup(a, b));
    else if (sortMode === 'PERTO') sorted.sort((a, b) => viewerDistanceValue(a) - viewerDistanceValue(b) || byPickup(a, b));
    else sorted.sort((a, b) => {
      // Relevância: perto + coleta próxima. Distância desconhecida não some,
      // só vai para o fim com a data de coleta desempatando.
      const score = (f: PublicFreightSummary) => {
        const distance = viewerDistanceValue(f);
        const days = Math.max(0, (pickupDateValue(f) - Date.now()) / 86_400_000);
        return (Number.isFinite(distance) ? distance : 400) + days * 20;
      };
      return score(a) - score(b) || byPickup(a, b);
    });
    return sorted;
  }, [freights, search, vehicleType, nearRadiusKm, compatibleOnly, sortMode]);
  const vehicleOptions = Array.from(new Set(freights.map(f => f.vehicleType).filter(Boolean)));
  const hasActiveFilters = Boolean(search) || vehicleType !== 'TODOS' || nearRadiusKm !== 0 || compatibleOnly;
  const clearFilters = () => { setSearch(''); setVehicleType('TODOS'); setNearRadiusKm(0); setCompatibleOnly(false); };
  const selectClass = 'pub-input-icon w-full min-h-[44px] rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 py-2.5 pl-9 pr-3 text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500/30';
  return <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
    <header className="border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900"><div className="max-w-6xl mx-auto px-4 py-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"><div><a href="/" className="text-xs font-bold text-emerald-600 hover:underline">← Voltar ao Atendo One</a><h1 className="text-2xl sm:text-3xl font-black mt-2">Fretes de mercadorias disponíveis</h1><p className="text-sm text-slate-500 mt-1">Encontre oportunidades publicadas por empresas e candidate-se com segurança.</p></div><div className="flex flex-wrap items-center gap-2"><div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/20 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-300 font-semibold">Vitrine pública • valores protegidos</div><button onClick={() => setShowDriverRegistration(true)} className="inline-flex min-h-[44px] items-center rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-extrabold text-white hover:bg-emerald-700 cursor-pointer">Cadastrar como motorista</button><a href="/cadastro-motorista" className="inline-flex min-h-[44px] items-center rounded-xl border border-emerald-600 px-4 py-2.5 text-xs font-extrabold text-emerald-700 hover:bg-emerald-50 dark:text-emerald-300 dark:hover:bg-emerald-950/30">Link público de cadastro</a></div></div></header>
    <main className="max-w-6xl mx-auto px-4 py-7 space-y-6"><div className="rounded-2xl border border-blue-200 dark:border-blue-900/40 bg-blue-50 dark:bg-blue-950/20 p-4 flex gap-3"><ShieldCheck className="w-5 h-5 text-blue-600 shrink-0" /><div className="text-xs text-blue-900 dark:text-blue-200"><strong>Como funciona:</strong> a empresa escolhe publicar o frete. Os dados exibidos são resumidos; o valor e a manifestação de interesse exigem cadastro e validação por WhatsApp. A aprovação é feita pela empresa responsável pelo frete.</div></div>
      <div className="grid grid-cols-1 md:grid-cols-[1fr_220px_auto] gap-3"><label className="relative"><span className="sr-only">Buscar frete</span><PackageSearch className="w-4 h-4 text-slate-400 absolute left-3 top-3.5" /><input value={search} onChange={e => setSearch(e.target.value)} className="pub-input-icon w-full min-h-[44px] rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 py-2.5 pl-9 pr-3 text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500/30" placeholder="Buscar por cidade, estado, carga ou código"  inputMode="numeric" /></label><label className="relative"><span className="sr-only">Filtrar veículo</span><Filter className="w-4 h-4 text-slate-400 absolute left-3 top-3.5" /><select value={vehicleType} onChange={e => setVehicleType(e.target.value)} className={selectClass}><option value="TODOS">Todos os veículos</option>{vehicleOptions.map(option => <option key={option} value={option}>{vehicleTypeLabel(String(option))}</option>)}</select></label><div className="flex gap-2"><button onClick={clearFilters} disabled={!hasActiveFilters} title={hasActiveFilters ? 'Limpar os filtros aplicados' : 'Nenhum filtro aplicado no momento'} className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-2.5 text-xs font-bold hover:border-emerald-400 disabled:opacity-50 cursor-pointer">Limpar filtros</button><button onClick={() => void load()} disabled={loading} className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-2.5 text-xs font-bold hover:border-emerald-400 disabled:opacity-50 cursor-pointer"><RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Atualizar</button></div></div>
      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-[260px_260px_auto] gap-3">
          <label className="relative"><span className="sr-only">Ordenar fretes</span><CalendarDays className="w-4 h-4 text-slate-400 absolute left-3 top-3.5" /><select value={sortMode} onChange={e => setSortChoice(e.target.value as SortMode)} className={selectClass} aria-label="Ordenar fretes">
            {hasViewerLocation && <option value="RELEVANCIA">Perto de mim + coleta próxima</option>}
            <option value="COLETA">Coleta mais próxima</option>
            {hasViewerLocation && <option value="PERTO">Perto de mim</option>}
            <option value="RECENTES">Mais recentes</option>
          </select></label>
          <div>
            <label className="relative block"><span className="sr-only">Filtrar por proximidade</span><Navigation className="w-4 h-4 text-slate-400 absolute left-3 top-3.5" /><select value={nearRadiusKm} onChange={e => setNearRadiusKm(Number(e.target.value))} disabled={!hasViewerLocation} className={`${selectClass} disabled:opacity-50`} aria-label="Filtrar por proximidade" aria-describedby={!hasViewerLocation ? 'near-filter-hint' : undefined}>
              <option value={0}>Perto de mim: todos os fretes</option>
              <option value={50}>Perto de mim: até 50 km</option>
              <option value={100}>Perto de mim: até 100 km</option>
              <option value={200}>Perto de mim: até 200 km</option>
            </select></label>
            {!hasViewerLocation && <p id="near-filter-hint" className="mt-1 text-[11px] text-slate-500">Filtro de proximidade disponível para motorista logado com a localização ativada.</p>}
          </div>
          <div>
            <button type="button" aria-pressed={compatibleOnly} disabled={!personalized} onClick={() => setCompatibleOnly(value => !value)} aria-describedby={!personalized ? 'compatible-filter-hint' : undefined} className={`inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border px-4 py-2.5 text-xs font-bold disabled:opacity-50 cursor-pointer ${compatibleOnly ? 'border-emerald-600 bg-emerald-600 text-white' : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-emerald-400'}`}><Truck className="w-3.5 h-3.5" /> Compatível com meu veículo</button>
            {!personalized && <p id="compatible-filter-hint" className="mt-1 text-[11px] text-slate-500">Disponível para motorista logado com veículo cadastrado: <button type="button" onClick={() => setShowDriverRegistration(true)} className="font-bold text-emerald-700 hover:underline dark:text-emerald-400">cadastre-se como motorista</button>.</p>}
          </div>
        </div>
        <p className="text-xs text-slate-500">{hasViewerLocation
          ? 'Sua localização só ordena e destaca os fretes perto de você — nenhum frete é escondido, porque você pode estar na região na data da coleta.'
          : 'Todos os fretes publicados aparecem aqui. Motorista logado com a localização ativada vê a distância até a coleta e os fretes perto dele em destaque, sem esconder nenhum.'}</p>
      </div>
      {error && <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 p-3 text-xs font-semibold text-red-700"><span>{error}</span><button onClick={() => void load()} disabled={loading} className="min-h-[44px] rounded-lg border border-red-300 bg-white px-3 py-1.5 font-bold text-red-700 disabled:opacity-50 cursor-pointer">Tentar de novo</button></div>}
      {loading && freights.length === 0 ? <div className="rounded-2xl bg-white dark:bg-slate-900 p-10 text-center text-sm text-slate-500">Carregando oportunidades...</div> : filtered.length === 0 && !error ? <div className="rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 p-12 text-center"><PackageSearch className="w-9 h-9 mx-auto text-slate-300" />{freights.length === 0 ? <>
            <p className="text-sm font-bold mt-3">Nenhum frete publicado no momento</p>
            <p className="mx-auto mt-1 max-w-md text-xs leading-relaxed text-slate-500">As empresas publicam fretes aqui conforme a demanda, e agora não há nenhuma oportunidade aberta. Cadastre-se como motorista para já deixar seu perfil pronto e ser avaliado pelas empresas quando surgirem fretes — o cadastro não garante frete, mas você não perde tempo quando aparecer.</p>
            <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
              <button type="button" onClick={() => setShowDriverRegistration(true)} className="inline-flex min-h-[44px] items-center rounded-xl bg-emerald-600 px-5 py-2.5 text-xs font-extrabold text-white hover:bg-emerald-700 cursor-pointer">Cadastrar como motorista</button>
              <button type="button" onClick={() => void load()} disabled={loading} className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-5 py-2.5 text-xs font-bold hover:border-emerald-400 disabled:opacity-50 cursor-pointer"><RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Verificar de novo</button>
            </div>
            <p className="mt-4 text-xs text-slate-500">É transportadora? <a href="/#cadastro" className="font-bold text-emerald-700 hover:underline dark:text-emerald-400">Cadastre sua empresa</a> e publique seus fretes nesta vitrine.</p>
          </> : <>
            <p className="text-sm font-bold mt-3">Nenhum frete encontrado com esses filtros</p>
            <p className="text-xs text-slate-500 mt-1">Há {freights.length} {freights.length === 1 ? 'frete publicado' : 'fretes publicados'}, mas nenhum bate com a busca atual.</p>
            <button type="button" onClick={clearFilters} className="mt-5 inline-flex min-h-[44px] items-center rounded-xl bg-emerald-600 px-5 py-2.5 text-xs font-extrabold text-white hover:bg-emerald-700 cursor-pointer">Limpar filtros e ver todos</button>
          </>}</div> : <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">{filtered.map(freight => <article key={freight.id} className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm p-5 flex flex-col gap-4">
        <div className="flex items-start justify-between gap-3"><div><span className="text-[10px] uppercase tracking-wider font-black text-emerald-600">{freight.code}</span><h2 className="text-base font-black mt-1">{cargoTypeLabel(freight.cargoType || 'CARGA_GERAL')}</h2></div><span className="rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-1 text-[10px] font-bold text-slate-600 dark:text-slate-300">{vehicleTypeLabel(freight.vehicleType)}</span></div>
        {(freight.nearYou || typeof freight.viewerDistanceKm === 'number' || freight.inYourCity || freight.inYourState || freight.vehicleCompatible) && <div className="flex flex-wrap gap-1.5">
          {freight.nearYou
            ? <span className="inline-flex items-center gap-1 rounded-full bg-emerald-600 px-2.5 py-1 text-[10px] font-extrabold text-white"><Navigation className="w-3 h-3" /> Perto de você • ≈ {freight.viewerDistanceKm} km da coleta</span>
            : typeof freight.viewerDistanceKm === 'number'
              ? <span className="inline-flex items-center gap-1 rounded-full bg-sky-50 dark:bg-sky-950/30 px-2.5 py-1 text-[10px] font-bold text-sky-700 dark:text-sky-300"><Navigation className="w-3 h-3" /> ≈ {freight.viewerDistanceKm} km da coleta</span>
              : freight.inYourCity
                ? <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 dark:bg-emerald-950/30 px-2.5 py-1 text-[10px] font-extrabold text-emerald-700 dark:text-emerald-300"><MapPin className="w-3 h-3" /> Na sua cidade</span>
                : freight.inYourState
                  ? <span className="inline-flex items-center gap-1 rounded-full bg-sky-50 dark:bg-sky-950/30 px-2.5 py-1 text-[10px] font-bold text-sky-700 dark:text-sky-300"><MapPin className="w-3 h-3" /> No seu estado</span>
                  : null}
          {freight.vehicleCompatible && <span className="inline-flex items-center gap-1 rounded-full bg-violet-50 dark:bg-violet-950/30 px-2.5 py-1 text-[10px] font-extrabold text-violet-700 dark:text-violet-300"><CheckCircle2 className="w-3 h-3" /> Compatível com meu veículo</span>}
        </div>}
        <div className="space-y-2 text-xs">
          <div className="flex items-start gap-2"><MapPin className="w-4 h-4 text-emerald-600 shrink-0" /><span><strong>{freight.originCity}/{freight.originState}</strong><ArrowRight className="inline w-3 h-3 mx-1" /><strong>{freight.destinationCity}/{freight.destinationState}</strong></span></div>
          <div className="flex items-start gap-2"><CalendarDays className="w-4 h-4 text-emerald-600 shrink-0" /><span><strong className="text-sm">{relativePickupLabel(freight)}</strong>{freight.pickupTimeWindow ? <span className="block text-slate-500">Janela de coleta: {freight.pickupTimeWindow}</span> : null}<span className="block text-slate-500">{freight.weightKg ? `${freight.weightKg.toLocaleString('pt-BR')} kg` : 'Peso sob consulta'}</span></span></div>
          <div className="flex items-center gap-2 text-slate-500"><Truck className="w-4 h-4" /> {freight.bodyType ? bodyTypeLabel(freight.bodyType) : 'Carroceria a definir'} • {freight.minCapacityKg ? `mín. ${freight.minCapacityKg.toLocaleString('pt-BR')} kg` : 'capacidade a confirmar'}</div>
        </div>
        <div className="mt-auto border-t border-slate-100 dark:border-slate-800 pt-3"><p className="text-xs text-slate-500 mb-3">Valor disponível após cadastro validado.</p><button disabled={!freight.interestEnabled} onClick={() => setSelected(freight)} className="w-full min-h-[44px] rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-extrabold text-white hover:bg-emerald-700 disabled:bg-slate-300 disabled:cursor-not-allowed cursor-pointer">{freight.interestEnabled ? 'Tenho interesse neste frete' : 'Interesse encerrado'}</button></div>
      </article>)}</div>}
      {!loading && !error && <p className="text-xs font-semibold text-slate-500">{filtered.length} {filtered.length === 1 ? 'frete encontrado' : 'fretes encontrados'}{hasActiveFilters ? ' com os filtros atuais' : ''}</p>}
      <p className="text-center text-xs text-slate-500">A publicação é feita voluntariamente pela empresa. Endereços exatos, contatos e dados internos não aparecem nesta vitrine.</p>
    </main>
    {selected && <FreightInterestModal freight={selected} onClose={() => setSelected(null)} onCompleted={() => setSelected(null)} />}
    {showDriverRegistration && <PublicDriverRegistrationModal onClose={() => setShowDriverRegistration(false)} />}
  </div>;
};
