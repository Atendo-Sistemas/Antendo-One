import React from 'react';

/**
 * Padrão único de campo de formulário do Atendo One (formato Elo):
 * rótulo acima do campo, obrigatório marcado com *, ajuda e erro junto
 * ao campo em português. O visual do campo em si (44px, cantos, foco,
 * fonte sem zoom no celular) é garantido pela camada global em index.css,
 * então formulários antigos e novos ficam no mesmo formato.
 */
export const FormField: React.FC<{
  label: string;
  required?: boolean;
  help?: string;
  error?: string;
  children: React.ReactNode;
}> = ({ label, required, help, error, children }) => (
  <label className="block text-xs font-semibold">
    {label}
    {required ? <span aria-hidden="true"> *</span> : null}
    {children}
    {help && !error ? <span className="field-help">{help}</span> : null}
    {error ? (
      <span className="field-error" role="alert">
        {error}
      </span>
    ) : null}
  </label>
);

export const formInputClass =
  'mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm font-medium text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-white';
