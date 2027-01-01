import { confirmDialog, promptDialog } from '../common/feedback';
import React, { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Clock3, FileSearch, ShieldAlert, XCircle } from 'lucide-react';
import { api } from '../../services/api';
import { Driver, DriverCompanyLink } from '../../types';
import { displayText, formatDateBR, formatPhoneBR, maskCpfBR } from '../../utils/format';
import { linkStatusLabel } from '../../utils/labels';

type LinkRow = DriverCompanyLink & { driver?: Driver; freightCode?: string; originCity?: string; destinationCity?: string };
export const DriverCompanyLinkPanel: React.FC = () => {
  const [links, setLinks] = useState<LinkRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const load = async () => {
    try { setLoading(true); setError(null); const data = await api.getDriverCompanyLinks() as LinkRow[]; setLinks(Array.isArray(data) ? data.filter((item, index) => data.findIndex(other => other.id === item.id) === index) : []); }
    catch (err: any) { setError(err.message || 'Não foi possível carregar as solicitações de motoristas.'); }
    finally { setLoading(false); }
  };
  useEffect(() => { void load(); }, []);
  const pending = useMemo(() => links.filter(item => item.status === 'PENDENTE'), [links]);
  const visible = showAll ? links : pending;
  const decide = async (link: LinkRow, status: 'APROVADO' | 'RECUSADO' | 'BLOQUEADO', scope?: 'FRETE' | 'EMPRESA') => {
    const companyDecision = scope === 'EMPRESA' || (link.scope === 'EMPRESA' && !link.freightId);
    const label = status === 'APROVADO' ? (companyDecision ? 'marcar como apto nesta empresa' : 'aprovar para este frete') : status === 'BLOQUEADO' ? 'bloquear nesta empresa' : companyDecision ? 'marcar como não apto nesta empresa' : 'recusar o interesse neste frete';
    const reason = status === 'RECUSADO' && companyDecision ? await promptDialog('Informe o motivo da avaliação “não apto” (opcional):') : undefined;
    if (status === 'RECUSADO' && companyDecision && reason === null) return;
    if (!await confirmDialog(`Deseja ${label} o vínculo de ${link.driver?.name || 'motorista'}${link.freightCode ? ` para o frete ${link.freightCode}` : ''}? Essa decisão vale somente para sua empresa.`)) return;
    try { setBusyId(link.id); setError(null); await api.updateDriverCompanyLinkStatus(link.id, status, undefined, scope, reason); await load(); }
    catch (err: any) { setError(err.message || 'Não foi possível atualizar o vínculo.'); }
    finally { setBusyId(null); }
  };
  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4 dark:border-slate-800 dark:bg-slate-900">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 className="flex items-center gap-2 text-base font-black text-slate-900 dark:text-white"><FileSearch className="h-5 w-5 text-emerald-600" /> Solicitações de motoristas</h2>
          <p className="mt-1 text-xs text-slate-500">Aprove ou recuse vínculos individualmente. Uma decisão desta empresa não bloqueia o cadastro do motorista em outras empresas.</p>
        </div>
        <div className="flex items-center gap-2">
          <span className="rounded-full bg-amber-100 px-2.5 py-1 text-[10px] font-extrabold text-amber-700 dark:bg-amber-950/50 dark:text-amber-300">{pending.length} pendente(s)</span>
          <button onClick={() => setShowAll(value => !value)} className="cursor-pointer text-[11px] font-bold text-emerald-700 hover:underline dark:text-emerald-300">{showAll ? 'Só pendentes' : 'Ver histórico'}</button>
        </div>
      </div>
      {error && <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-700 dark:border-red-900/40 dark:bg-red-950/20 dark:text-red-300">{error}</div>}
      {loading ? <p className="py-4 text-xs text-slate-500">Carregando solicitações...</p> : visible.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 p-6 text-center text-xs text-slate-500 dark:border-slate-700"><Clock3 className="mx-auto mb-2 h-5 w-5 text-slate-300" />Nenhuma solicitação pendente.</div>
      ) : (
        <div className="space-y-3">
          {visible.map(link => {
            const driver = link.driver;
            const statusStyle = link.status === 'APROVADO'
              ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
              : link.status === 'RECUSADO'
                ? 'bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-300'
                : link.status === 'REMOVIDO'
                  ? 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                : 'bg-amber-100 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300';
            return (
              <article key={link.id} className="rounded-xl border border-slate-100 p-4 dark:border-slate-800">
                <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                  <div>
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-extrabold text-slate-900 dark:text-white">{displayText(driver?.name, 'Motorista')}</h3>
                      <span className={`rounded-full px-2 py-1 text-[10px] font-extrabold ${statusStyle}`}>{link.scope === 'EMPRESA' ? link.status === 'APROVADO' ? 'Apto nesta empresa' : link.status === 'RECUSADO' ? 'Não apto nesta empresa' : link.status === 'REMOVIDO' ? 'Vínculo removido' : linkStatusLabel(link.status) : linkStatusLabel(link.status)}</span>
                    </div>
                    <p className="mt-1 text-xs text-slate-500">{displayText(driver?.city, 'Cidade não informada')}/{displayText(driver?.state)} • {driver?.phone ? formatPhoneBR(driver.phone) : 'Telefone não informado'}</p>
                    <p className="mt-2 text-xs text-slate-600 dark:text-slate-300">{link.freightCode ? `Interesse no frete ${link.freightCode}: ${displayText(link.originCity)} → ${displayText(link.destinationCity)}` : 'Solicitação de vínculo com a empresa'}</p>
                  </div>
                  {link.status === 'PENDENTE' && (
                    <div className="flex flex-wrap gap-2">
                      {link.scope === 'FRETE' && <button disabled={busyId === link.id} onClick={() => void decide(link, 'APROVADO', 'FRETE')} className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-2 text-[11px] font-extrabold text-white hover:bg-emerald-700 disabled:opacity-50"><CheckCircle2 className="h-3.5 w-3.5" /> Aprovar frete</button>}
                      <button disabled={busyId === link.id} onClick={() => void decide(link, 'APROVADO', 'EMPRESA')} className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-3 py-2 text-[11px] font-extrabold text-white hover:bg-blue-700 disabled:opacity-50"><CheckCircle2 className="h-3.5 w-3.5" /> Apto nesta empresa</button>
                      <button disabled={busyId === link.id} onClick={() => void decide(link, 'RECUSADO', link.scope === 'EMPRESA' ? 'EMPRESA' : undefined)} className="inline-flex items-center gap-1 rounded-lg bg-red-50 px-3 py-2 text-[11px] font-extrabold text-red-700 hover:bg-red-100 disabled:opacity-50 dark:bg-red-950/30 dark:text-red-300"><XCircle className="h-3.5 w-3.5" /> {link.scope === 'EMPRESA' ? 'Não apto nesta empresa' : 'Recusar frete'}</button>
                      <button disabled={busyId === link.id} onClick={() => void decide(link, 'BLOQUEADO')} className="inline-flex items-center gap-1 rounded-lg bg-slate-700 px-3 py-2 text-[11px] font-extrabold text-white hover:bg-slate-800 disabled:opacity-50"><ShieldAlert className="h-3.5 w-3.5" /> Bloquear</button>
                    </div>
                  )}
                </div>
                {driver && (
                  <div className="mt-3 grid grid-cols-2 gap-2 rounded-lg bg-slate-50 p-3 text-[11px] text-slate-600 dark:bg-slate-950/60 dark:text-slate-300 sm:grid-cols-4">
                    <span>CPF: <strong>{maskCpfBR(driver.cpf)}</strong></span>
                    <span>CNH: <strong>{driver.cnh || '--'}</strong></span>
                    <span>Categoria: <strong>{driver.cnhCategory || '--'}</strong></span>
                    <span>Validade: <strong>{formatDateBR(driver.cnhExpiresAt)}</strong></span>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
      <div className="flex items-start gap-2 text-[10px] text-slate-400"><ShieldAlert className="h-3.5 w-3.5 shrink-0" />A empresa é responsável pela sua própria conferência. Uma aprovação ou recusa não altera os vínculos do motorista com outras empresas.</div>
    </section>
  );
};
