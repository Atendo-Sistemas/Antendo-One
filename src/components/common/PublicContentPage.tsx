import React, { useEffect, useState } from 'react';
import { ArrowLeft, FileText, Phone, RefreshCw } from 'lucide-react';
import { api } from '../../services/api';
import { BlogPost, WebPage } from '../../types';
import { stripLeadingHeading } from '../../utils/sanitizeHtml';
import { normalizePublicHtml, normalizePublicText } from './publicContentText';

type PublicItem = (WebPage | BlogPost) & { kind: 'page' | 'post' };
export const PublicContentPage: React.FC<{ slug: string }> = ({ slug }) => {
  const [item, setItem] = useState<PublicItem | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const section = window.location.pathname.startsWith('/elo-log/') ? 'elo-log' : 'conteudo';
    api.getPublicContent(slug, section).then(data => {
      if (!active) return;
      setItem(data as PublicItem);
      const title = data.metaTitle || data.title;
      document.title = title;
      const description = data.metaDescription || data.excerpt || '';
      let meta = document.querySelector('meta[name="description"]') as HTMLMetaElement | null;
      if (!meta) { meta = document.createElement('meta'); meta.name = 'description'; document.head.appendChild(meta); }
      meta.content = description;
      let canonical = document.querySelector('link[rel="canonical"]') as HTMLLinkElement | null;
      if (!canonical) { canonical = document.createElement('link'); canonical.rel = 'canonical'; document.head.appendChild(canonical); }
      canonical.href = data.canonicalUrl || window.location.href;
    }).catch(err => { if (active) setError(err.message || 'Conteúdo não encontrado.'); });
    return () => { active = false; };
  }, [slug]);
  if (error) return <main className="min-h-screen bg-slate-50 flex items-center justify-center p-6"><div className="text-center"><h1 className="text-xl font-black text-slate-800">Conteúdo indisponível</h1><p className="text-sm text-slate-500 mt-2">{error}</p><a href="/" className="inline-flex items-center gap-2 mt-5 px-4 py-2 rounded-lg bg-emerald-600 text-white text-sm font-bold"><ArrowLeft className="w-4 h-4" />Voltar à home</a></div></main>;
  if (!item) return <main className="min-h-screen bg-slate-50 flex items-center justify-center"><RefreshCw className="w-7 h-7 text-emerald-600 animate-spin" /></main>;
  return <main className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100"><header className="border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900"><div className="max-w-4xl mx-auto px-5 py-4 flex items-center justify-between"><a href="/" className="text-sm font-black text-emerald-700 dark:text-emerald-400">ATENDO ONE</a><span className="flex items-center gap-4"><a href="tel:+551731981705" className="inline-flex min-h-11 items-center gap-1.5 text-xs font-bold text-emerald-700 hover:underline dark:text-emerald-400"><Phone className="w-4 h-4" />(17) 3198-1705</a><a href="/" className="inline-flex min-h-11 items-center gap-2 text-xs font-bold text-slate-600 dark:text-slate-300"><ArrowLeft className="w-4 h-4" />Voltar</a></span></div></header><article className="max-w-4xl mx-auto px-5 py-12"><nav aria-label="Breadcrumb" className="mb-6 text-xs font-semibold text-slate-500"><a href="/" className="hover:text-emerald-700">Início</a><span className="mx-2">›</span><span>{(item as WebPage).publicPath === 'elo-log' ? 'Soluções' : 'Conteúdos'}</span><span className="mx-2">›</span><span aria-current="page">{normalizePublicText(item.title)}</span></nav><div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-emerald-600"><FileText className="w-4 h-4" />{item.kind === 'post' ? 'Artigo' : 'Página institucional'}</div><h1 className="mt-3 text-3xl md:text-5xl font-black tracking-tight">{normalizePublicText(item.title)}</h1>{item.excerpt && <p className="mt-4 text-lg text-slate-600 dark:text-slate-300">{normalizePublicText(item.excerpt)}</p>}<div className="pub-content-body mt-10 prose prose-slate dark:prose-invert max-w-none" dangerouslySetInnerHTML={{ __html: normalizePublicHtml(stripLeadingHeading(item.content), slug === 'termos-de-uso' ? 'terms' : slug === 'politica-de-privacidade' ? 'privacy' : null) }} /><section className="mt-14 rounded-3xl border border-emerald-200 bg-emerald-50/70 p-6 dark:border-emerald-900/60 dark:bg-emerald-950/20 sm:p-8" aria-labelledby="conteudo-cta">
        <h2 id="conteudo-cta" className="text-xl font-black tracking-tight">Organize sua operação de transporte no Atendo One</h2>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-600 dark:text-slate-300">Publique fretes, acompanhe viagens e gerencie motoristas e veículos em um só lugar. Veja os planos ou fale com a gente pelo telefone/WhatsApp <a href="tel:+551731981705" className="font-bold text-emerald-700 hover:underline dark:text-emerald-400">(17) 3198-1705</a> ou pelo e-mail <a href="mailto:contato@atendo.log.br" className="font-bold text-emerald-700 hover:underline dark:text-emerald-400">contato@atendo.log.br</a>.</p>
        <div className="mt-5 flex flex-wrap gap-2">
          <a href="/#cadastro" className="inline-flex min-h-11 items-center rounded-xl bg-emerald-600 px-5 py-2.5 text-sm font-extrabold text-white hover:bg-emerald-700">Cadastrar minha empresa</a>
          <a href="/#planos" className="inline-flex min-h-11 items-center rounded-xl border border-emerald-600 px-5 py-2.5 text-sm font-extrabold text-emerald-700 hover:bg-emerald-100 dark:text-emerald-300 dark:hover:bg-emerald-950/40">Ver planos</a>
          <a href="/vitrine-fretes" className="inline-flex min-h-11 items-center rounded-xl border border-slate-300 px-5 py-2.5 text-sm font-bold text-slate-700 hover:bg-white dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-900">Vitrine de fretes</a>
          <a href="https://wa.me/551731981705" target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center rounded-xl border border-slate-300 px-5 py-2.5 text-sm font-bold text-slate-700 hover:bg-white dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-900">WhatsApp (17) 3198-1705</a>
        </div>
      </section></article><footer className="border-t border-slate-200 dark:border-slate-800 px-4 py-6 pb-24 text-center text-xs leading-relaxed text-slate-500 sm:pb-6">Atendo One • Gestão Logística Integrada © {new Date().getFullYear()} • Todos os direitos reservados.<br />Atendo Sistemas • CNPJ 48.992.438/0001-20 • <a href="tel:+551731981705" className="font-bold text-emerald-700 hover:underline dark:text-emerald-400">(17) 3198-1705</a> • <a href="mailto:contato@atendo.log.br" className="font-bold text-emerald-700 hover:underline dark:text-emerald-400">contato@atendo.log.br</a></footer></main>;
};
