import React, { useEffect, useState } from 'react';

// Instalação guiada do PWA (decisão do dono: PWA para Android e iOS).
// Android/Chrome: usa o beforeinstallprompt do navegador.
// iOS/Safari: não existe prompt programático, então mostra o passo a passo
// curto (Compartilhar → Adicionar à Tela de Início).
// Quem já abriu pelo app instalado (display-mode standalone) nunca vê;
// quem dispensar não é incomodado de novo por 30 dias.

const DISMISS_KEY = 'atendo-one-install-dismissed-at';
const DISMISS_DAYS = 30;

type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
};

const isStandalone = () =>
  window.matchMedia('(display-mode: standalone)').matches ||
  (window.navigator as Navigator & { standalone?: boolean }).standalone === true;

const isIos = () =>
  /iphone|ipad|ipod/i.test(window.navigator.userAgent) ||
  // iPad moderno se apresenta como Mac com toque.
  (window.navigator.platform === 'MacIntel' && window.navigator.maxTouchPoints > 1);

const wasDismissedRecently = () => {
  try {
    const at = Number(window.localStorage.getItem(DISMISS_KEY) || 0);
    return at > 0 && Date.now() - at < DISMISS_DAYS * 24 * 60 * 60 * 1000;
  } catch {
    return false;
  }
};

export const InstallAppBanner: React.FC = () => {
  const [installEvent, setInstallEvent] = useState<BeforeInstallPromptEvent | null>(null);
  const [showIosHelp, setShowIosHelp] = useState(false);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (isStandalone() || wasDismissedRecently()) return;
    if (isIos()) {
      setShowIosHelp(true);
      setVisible(true);
      return;
    }
    const onPrompt = (event: Event) => {
      event.preventDefault();
      setInstallEvent(event as BeforeInstallPromptEvent);
      setVisible(true);
    };
    const onInstalled = () => setVisible(false);
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  if (!visible) return null;

  const dismiss = () => {
    try {
      window.localStorage.setItem(DISMISS_KEY, String(Date.now()));
    } catch {
      // Sem localStorage, só fecha nesta visita.
    }
    setVisible(false);
  };

  const install = async () => {
    if (!installEvent) return;
    await installEvent.prompt();
    const choice = await installEvent.userChoice.catch(() => null);
    setInstallEvent(null);
    if (choice?.outcome === 'accepted') setVisible(false);
    else dismiss();
  };

  return (
    <div
      role="region"
      aria-label="Instalar aplicativo Atendo One"
      className="fixed inset-x-4 bottom-4 z-50 rounded-2xl border border-emerald-200 bg-white p-4 shadow-2xl dark:border-emerald-900 dark:bg-slate-900 sm:inset-x-auto sm:left-4 sm:max-w-sm"
    >
      <div className="flex items-start gap-3">
        <img src="/icons/atendo-one-192.png" alt="" className="h-11 w-11 shrink-0 rounded-xl" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-black text-slate-900 dark:text-white">Instalar o aplicativo</p>
          {showIosHelp ? (
            <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
              No iPhone: toque em <strong>Compartilhar</strong> e depois em{' '}
              <strong>Adicionar à Tela de Início</strong>. O Atendo One abre como aplicativo, sem loja.
            </p>
          ) : (
            <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
              Tenha o Atendo One na tela inicial, abrindo como aplicativo. Avisos de frete exigem conta, vínculo com a empresa e consentimento.
            </p>
          )}
          <div className="mt-3 flex items-center gap-2">
            {!showIosHelp && (
              <button
                type="button"
                onClick={() => void install()}
                className="min-h-11 rounded-xl bg-emerald-600 px-4 text-sm font-bold text-white hover:bg-emerald-700"
              >
                Instalar aplicativo
              </button>
            )}
            <button
              type="button"
              onClick={dismiss}
              className="min-h-11 rounded-xl px-3 text-sm font-bold text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-white"
            >
              Agora não
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
