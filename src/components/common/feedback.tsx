import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, X } from 'lucide-react';

/**
 * Feedback visual único do app (substitui alert/confirm/prompt nativos).
 * - notify(message, type): toast no padrão visual existente (ReportTemplatesPanel).
 * - confirmDialog(message, opts): modal de confirmação, resolve true/false.
 * - promptDialog(message, opts): modal com campo de texto, resolve string|null.
 * O <FeedbackHost/> precisa estar montado uma vez (App).
 */

type ToastType = 'success' | 'error' | 'info';
type Toast = { id: number; type: ToastType; message: string };

type ConfirmRequest = {
  id: number;
  kind: 'confirm' | 'prompt';
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  danger: boolean;
  placeholder?: string;
  resolve: (value: boolean | string | null) => void;
};

let toastSeq = 0;
let requestSeq = 0;
const toastListeners = new Set<(toast: Toast) => void>();
const requestListeners = new Set<(request: ConfirmRequest) => void>();

const inferType = (message: string): ToastType =>
  /sucesso|salva|salvo|enviada|enviado|criada|criado|copiad|ativad|registrada|conclu/i.test(message)
    ? 'success'
    : /erro|falha|não foi|nao foi|informe|selecione|preencha|somente|inválid|invalid/i.test(message)
      ? 'error'
      : 'info';

export const notify = (message: string, type?: ToastType) => {
  const toast: Toast = { id: ++toastSeq, type: type || inferType(message), message };
  toastListeners.forEach((listener) => listener(toast));
};

export const notifyError = (error: unknown, fallback: string) => {
  const message = error instanceof Error && error.message ? error.message : fallback;
  notify(message, 'error');
};

export const confirmDialog = (
  message: string,
  opts: { confirmLabel?: string; cancelLabel?: string; danger?: boolean } = {},
): Promise<boolean> =>
  new Promise((resolve) => {
    const request: ConfirmRequest = {
      id: ++requestSeq,
      kind: 'confirm',
      message,
      confirmLabel: opts.confirmLabel || 'Confirmar',
      cancelLabel: opts.cancelLabel || 'Cancelar',
      danger: opts.danger ?? /excluir|remover|desativar|arquivar|encerrar/i.test(message),
      resolve: (value) => resolve(value === true),
    };
    if (requestListeners.size === 0) { resolve(false); return; }
    requestListeners.forEach((listener) => listener(request));
  });

export const promptDialog = (
  message: string,
  opts: { confirmLabel?: string; placeholder?: string } = {},
): Promise<string | null> =>
  new Promise((resolve) => {
    const request: ConfirmRequest = {
      id: ++requestSeq,
      kind: 'prompt',
      message,
      confirmLabel: opts.confirmLabel || 'Confirmar',
      cancelLabel: 'Cancelar',
      danger: false,
      placeholder: opts.placeholder,
      resolve: (value) => resolve(typeof value === 'string' ? value : null),
    };
    if (requestListeners.size === 0) { resolve(null); return; }
    requestListeners.forEach((listener) => listener(request));
  });

export const FeedbackHost: React.FC = () => {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [request, setRequest] = useState<ConfirmRequest | null>(null);
  const [promptValue, setPromptValue] = useState('');
  const confirmButtonRef = useRef<HTMLButtonElement>(null);
  const promptInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onToast = (toast: Toast) => {
      setToasts((current) => [...current.slice(-3), toast]);
      window.setTimeout(() => setToasts((current) => current.filter((item) => item.id !== toast.id)), 5200);
    };
    const onRequest = (next: ConfirmRequest) => { setPromptValue(''); setRequest(next); };
    toastListeners.add(onToast);
    requestListeners.add(onRequest);
    return () => { toastListeners.delete(onToast); requestListeners.delete(onRequest); };
  }, []);

  useEffect(() => {
    if (!request) return;
    if (request.kind === 'prompt') promptInputRef.current?.focus();
    else confirmButtonRef.current?.focus();
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') answer(request.kind === 'prompt' ? null : false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  const answer = (value: boolean | string | null) => {
    if (!request) return;
    request.resolve(value);
    setRequest(null);
  };

  return (
    <>
      <div className="fixed bottom-5 right-5 z-[90] flex w-[min(92vw,24rem)] flex-col gap-2" aria-live="polite">
        {toasts.map((toast) => (
          <div
            key={toast.id}
            role="alert"
            className={`flex items-start gap-2 rounded-2xl border px-4 py-3 shadow-2xl ${toast.type === 'success' ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : toast.type === 'error' ? 'border-rose-200 bg-rose-50 text-rose-900' : 'border-slate-200 bg-white text-slate-900'}`}
          >
            {toast.type === 'success'
              ? <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600" />
              : <AlertCircle className={`mt-0.5 h-5 w-5 shrink-0 ${toast.type === 'error' ? 'text-rose-600' : 'text-slate-500'}`} />}
            <p className="flex-1 text-sm font-semibold">{toast.message}</p>
            <button type="button" onClick={() => setToasts((current) => current.filter((item) => item.id !== toast.id))} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg opacity-70 hover:opacity-100" aria-label="Fechar aviso">
              <X className="h-4 w-4" />
            </button>
          </div>
        ))}
      </div>

      {request && (
        <div className="fixed inset-0 z-[95] flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-label="Confirmação">
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl dark:border-slate-700 dark:bg-slate-900">
            <p className="text-sm leading-relaxed text-slate-800 dark:text-slate-100">{request.message}</p>
            {request.kind === 'prompt' && (
              <input
                ref={promptInputRef}
                value={promptValue}
                onChange={(event) => setPromptValue(event.target.value)}
                onKeyDown={(event) => { if (event.key === 'Enter') answer(promptValue); }}
                placeholder={request.placeholder}
                className="mt-4 w-full rounded-xl border border-slate-300 px-3 py-2.5 text-sm dark:border-slate-600 dark:bg-slate-800"
              />
            )}
            <div className="mt-6 flex flex-wrap justify-end gap-2">
              <button type="button" onClick={() => answer(request.kind === 'prompt' ? null : false)} className="min-h-[44px] rounded-xl border border-slate-300 px-4 py-2 text-sm font-bold text-slate-700 dark:border-slate-600 dark:text-slate-200">
                {request.cancelLabel}
              </button>
              <button
                ref={confirmButtonRef}
                type="button"
                onClick={() => answer(request.kind === 'prompt' ? promptValue : true)}
                className={`min-h-[44px] rounded-xl px-4 py-2 text-sm font-bold text-white ${request.danger ? 'bg-rose-600 hover:bg-rose-700' : 'bg-emerald-600 hover:bg-emerald-700'}`}
              >
                {request.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
