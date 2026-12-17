import { useEffect } from 'react';

/**
 * Acessibilidade básica de modal: fecha com Esc e move o foco para dentro
 * do diálogo ao abrir (primeiro campo/botão visível do modal aberto).
 * Uso: useModalA11y(isOpen, onClose) + role="dialog" aria-modal="true" no contêiner.
 */
export const useModalA11y = (isOpen: boolean, onClose: () => void) => {
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    const timer = window.setTimeout(() => {
      const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');
      const target = dialog?.querySelector<HTMLElement>(
        'input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])',
      );
      target?.focus({ preventScroll: true });
    }, 60);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.clearTimeout(timer);
    };
  }, [isOpen, onClose]);
};
