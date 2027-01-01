import React, { lazy, Suspense, useState, useEffect, useRef } from 'react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { SaaSProvider, useSaaS } from './context/SaaSContext';
import { Navbar } from './components/layout/Navbar';
const DriverDashboard = lazy(() => import('./components/driver/DriverDashboard').then(m => ({ default: m.DriverDashboard })));
const DriverProfileView = lazy(() => import('./components/driver/DriverProfileView').then(m => ({ default: m.DriverProfileView })));
const CompanyDashboard = lazy(() => import('./components/company/CompanyDashboard').then(m => ({ default: m.CompanyDashboard })));
const DriverManager = lazy(() => import('./components/drivers/DriverManager').then(m => ({ default: m.DriverManager })));
const FormBuilder = lazy(() => import('./components/forms/FormBuilder').then(m => ({ default: m.FormBuilder })));
const FormFillModal = lazy(() => import('./components/forms/FormFillModal').then(m => ({ default: m.FormFillModal })));
const FreightFormModal = lazy(() => import('./components/freight/FreightFormModal').then(m => ({ default: m.FreightFormModal })));
const UserManager = lazy(() => import('./components/users/UserManager').then(m => ({ default: m.UserManager })));
const AuditLogViewer = lazy(() => import('./components/audit/AuditLogViewer').then(m => ({ default: m.AuditLogViewer })));
const HelpPanel = lazy(() => import('./components/common/HelpPanel').then(m => ({ default: m.HelpPanel })));
const AppearancePanel = lazy(() => import('./components/company/AppearancePanel').then(m => ({ default: m.AppearancePanel })));
const SuperAdminDashboard = lazy(() => import('./components/superadmin/SuperAdminDashboard').then(m => ({ default: m.SuperAdminDashboard })));
const SaaSConfigPanel = lazy(() => import('./components/superadmin/SaaSConfigPanel').then(m => ({ default: m.SaaSConfigPanel })));
const ContentManagementPanel = lazy(() => import('./components/superadmin/ContentManagementPanel').then(m => ({ default: m.ContentManagementPanel })));
const ExpenseManager = lazy(() => import('./components/expenses/ExpenseManager').then(m => ({ default: m.ExpenseManager })));
import { GuestInstitutionalPage } from './components/common/GuestInstitutionalPage';
import { TermsOfUse } from './components/common/TermsOfUse';
import { PrivacyPolicy } from './components/common/PrivacyPolicy';
import { PublicContentPage } from './components/common/PublicContentPage';
import { PublicContentIndexPage } from './components/common/PublicContentIndexPage';
import { FreightShowcasePage } from './components/common/FreightShowcasePage';
import { PublicDriverRegistrationPage } from './components/common/PublicDriverRegistrationPage';
import { PublicExpensePage } from './components/common/PublicExpensePage';
const CompanyVehicleManager = lazy(() => import('./components/company/CompanyVehicleManager').then(m => ({ default: m.CompanyVehicleManager })));
const CompanyBillingPanel = lazy(() => import('./components/company/CompanyBillingPanel').then(m => ({ default: m.CompanyBillingPanel })));
const NotificationConsentPanel = lazy(() => import('./components/common/NotificationConsentPanel').then(m => ({ default: m.NotificationConsentPanel })));
const NotificationTemplatesPanel = lazy(() => import('./components/superadmin/NotificationTemplatesPanel').then(m => ({ default: m.NotificationTemplatesPanel })));
const CompanyEmailConfigPanel = lazy(() => import('./components/company/CompanyEmailConfigPanel').then(m => ({ default: m.CompanyEmailConfigPanel })));
const ReportTemplatesPanel = lazy(() => import('./components/company/ReportTemplatesPanel').then(m => ({ default: m.ReportTemplatesPanel })));
const DriverCompanyLinkPanel = lazy(() => import('./components/drivers/DriverCompanyLinkPanel').then(m => ({ default: m.DriverCompanyLinkPanel })));
const DriverDirectoryPanel = lazy(() => import('./components/drivers/DriverDirectoryPanel').then(m => ({ default: m.DriverDirectoryPanel })));
const CompanyStopsPanel = lazy(() => import('./components/company/CompanyStopsPanel').then(m => ({ default: m.CompanyStopsPanel })));
const BudgetManager = lazy(() => import('./components/budgets/BudgetManager').then(m => ({ default: m.BudgetManager })));
const ClientManager = lazy(() => import('./components/clients/ClientManager').then(m => ({ default: m.ClientManager })));
const OperationsCenter = lazy(() => import('./components/operations/OperationsCenter').then(m => ({ default: m.OperationsCenter })));
import { PermissionsRequestModal } from './components/common/PermissionsRequestModal';
import { FeedbackHost, notify } from './components/common/feedback';
import { InstallAppBanner } from './components/common/InstallAppBanner';
const LiveRouteTrackingModal = lazy(() => import('./components/tracking/LiveRouteTrackingModal').then(m => ({ default: m.LiveRouteTrackingModal })));
import { FormDefinition, Freight } from './types';
import { api } from './services/api';

const DemoRestrictedNotice: React.FC<{ title: string; description: string }> = ({ title, description }) => (
  <div className="max-w-2xl mx-auto rounded-2xl border border-indigo-200 bg-indigo-50 dark:border-indigo-900/60 dark:bg-indigo-950/30 p-6">
    <p className="text-xs font-black uppercase tracking-widest text-indigo-700 dark:text-indigo-300">Ambiente de demonstração</p>
    <h2 className="mt-2 text-xl font-black text-slate-900 dark:text-white">{title}</h2>
    <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-300">{description}</p>
  </div>
);

const AppContent: React.FC = () => {
  const { user, tenant, supportSession, startDemoSession } = useAuth();
  const { config } = useSaaS();
  const [activeTab, setActiveTab] = useState<string>('freights');
  const [publicTrackingFreight, setPublicTrackingFreight] = useState<Freight | null>(null);
  const [publicTrackingError, setPublicTrackingError] = useState(false);
  const publicTrackingLoadedRef = useRef(false);
  const [notificationContext, setNotificationContext] = useState<{ type: string; freightId?: string; message: string; title: string } | null>(null);

  useEffect(() => {
    const url = new URL(window.location.href);
    const referrer = document.referrer;
    const refHost = referrer ? (() => { try { return new URL(referrer).hostname.toLowerCase(); } catch { return ''; } })() : '';
    const source = url.searchParams.get('utm_source') || (refHost.includes('google.') ? 'Google' : refHost.includes('bing.') ? 'Bing' : /facebook|instagram|linkedin|tiktok|youtube/.test(refHost) ? 'Rede social' : refHost ? refHost : 'Acesso direto');
    void api.recordPublicVisit({ path: window.location.pathname, referrer, source, medium: url.searchParams.get('utm_medium') || (refHost ? 'referência web' : 'direto'), campaign: url.searchParams.get('utm_campaign') || '', device: /Mobi|Android/i.test(navigator.userAgent) ? 'mobile' : 'desktop' }).catch(() => undefined);
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const trackingCode = params.get('rastreio')?.trim();
    if (!trackingCode) return;
    if (trackingCode.length > 100) { setPublicTrackingError(true); return; }
    let cancelled = false;
    const loadTracking = () => api.getPublicTracking(trackingCode)
      .then(freight => { if (!cancelled) { publicTrackingLoadedRef.current = true; setPublicTrackingError(false); setPublicTrackingFreight(freight); } })
      .catch(() => {
        if (cancelled) return;
        // Link inválido/expirado não cai na home em silêncio. Se o rastreio já
        // estava aberto, uma falha de atualização não fecha o modal.
        if (!publicTrackingLoadedRef.current) { setPublicTrackingFreight(null); setPublicTrackingError(true); }
      });
    void loadTracking();
    const intervalId = window.setInterval(loadTracking, 15000);
    return () => { cancelled = true; window.clearInterval(intervalId); };
  }, []);
  
  // State for filling form dynamically
  const [activeFormModal, setActiveFormModal] = useState<{ form: FormDefinition; freightId?: string } | null>(null);
  
  // State for creating new freight modal directly from Navbar quick-action
  const [isCreateFreightOpen, setIsCreateFreightOpen] = useState(false);

  const isDriver = user?.role === 'MOTORISTA';
  const isSuperAdmin = user?.role === 'SUPER_ADMIN';
  const isCompanyAdmin = user?.role === 'EMPRESA_SUPER_ADMIN' || user?.role === 'ADMIN';
  const isDemo = user?.accountType === 'TEST' && tenant?.isDemo === true;
  const canAccessTab = (tab: string): boolean => {
    if (!user) return false;
    if (isDemo) return ['freights', 'budgets', 'clients', 'operations', 'drivers', 'company-vehicles', 'expenses', 'forms', 'users', 'audit', 'notification-preferences', 'appearance', 'help'].includes(tab);
    if (isDriver) return ['driver-portal', 'driver-profile', 'expenses', 'notification-preferences', 'appearance', 'help'].includes(tab);
    if (isSuperAdmin) return ['saas-tenants', 'freights', 'budgets', 'clients', 'operations', 'drivers', 'company-vehicles', 'company-stops', 'expenses', 'forms', 'users', 'audit', 'saas-config', 'content-management', 'notification-preferences', 'freight-alerts', 'appearance', 'help'].includes(tab);
    if (tab === 'driver-approvals') return isCompanyAdmin;
    if (tab === 'driver-directory') return isCompanyAdmin;
    if (['billing', 'company-notification-templates', 'company-email-config', 'freight-alerts', 'company-report-templates'].includes(tab)) return ['EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(user.role);
    if (tab === 'users') return ['EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(user.role);
    if (tab === 'audit') return ['EMPRESA_SUPER_ADMIN', 'ADMIN', 'SUPERVISOR'].includes(user.role);
    return ['freights', 'budgets', 'clients', 'operations', 'drivers', 'company-vehicles', 'company-stops', 'expenses', 'forms', 'notification-preferences', 'appearance', 'help'].includes(tab);
  };
  const defaultTab = isDriver ? 'driver-portal' : isSuperAdmin ? 'saas-tenants' : 'freights';
  const safeActiveTab = canAccessTab(activeTab) ? activeTab : defaultTab;

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (!params.get('frete')) return;
    setActiveTab(user?.role === 'MOTORISTA' ? 'driver-portal' : 'freights');
  }, [user?.role]);

  // Automatically adjust active tab when switching demo roles
  useEffect(() => {
    if (isDemo) {
      const validDemoTabs = ['freights', 'budgets', 'clients', 'operations', 'drivers', 'company-vehicles', 'expenses', 'forms', 'users', 'audit', 'notification-preferences', 'appearance', 'help'];
      if (!validDemoTabs.includes(activeTab)) setActiveTab('freights');
      return;
    }
    if (supportSession && user?.id === supportSession.targetUser.id) {
      setActiveTab(user?.role === 'MOTORISTA' ? 'driver-portal' : 'freights');
      return;
    }
    if (user?.role === 'MOTORISTA') {
      if (activeTab !== 'driver-portal' && activeTab !== 'driver-profile' && activeTab !== 'expenses' && activeTab !== 'notification-preferences' && activeTab !== 'appearance' && activeTab !== 'help') {
        setActiveTab('driver-portal');
      }
    } else if (user?.role === 'SUPER_ADMIN') {
      const validSuperAdminTabs = ['saas-tenants', 'freights', 'budgets', 'clients', 'operations', 'drivers', 'company-vehicles', 'company-stops', 'expenses', 'forms', 'users', 'audit', 'saas-config', 'content-management', 'notification-preferences', 'freight-alerts', 'appearance', 'help'];
      if (!validSuperAdminTabs.includes(activeTab)) {
        setActiveTab('saas-tenants');
      }
    } else {
      // Company roles (ADMIN, SUPERVISOR, USUARIO)
      if (activeTab === 'driver-portal' || activeTab === 'driver-profile' || activeTab === 'saas-tenants') {
        setActiveTab('freights');
      }
    }
  }, [user?.role, user?.id, tenant?.isDemo, isDemo, activeTab, supportSession?.id, supportSession?.targetUser.id]);

  useEffect(() => {
    if (user && !canAccessTab(activeTab)) setActiveTab(defaultTab);
  }, [user?.role, user?.accountType, tenant?.isDemo, activeTab, defaultTab]);

  const handleOpenFormModal = async (formId: string, freightId?: string) => {
    try {
      const forms = await api.getForms();
      const target = forms.find(f => f.id === formId)
        || forms.find(f => f.category === 'CHECKLIST_ENTREGA' && f.active)
        || forms.find(f => f.active)
        || forms[0];
      if (target) {
        setActiveFormModal({ form: target, freightId });
      }
    } catch (err) {
      console.error('Erro ao abrir formulário:', err);
    }
  };

  const dismissPublicTrackingError = () => {
    setPublicTrackingError(false);
    window.history.replaceState({}, '', window.location.pathname);
  };
  const publicTrackingErrorNotice = publicTrackingError ? (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" role="alertdialog" aria-modal="true" aria-labelledby="tracking-error-title">
      <div className="w-full max-w-md rounded-3xl border border-slate-200 bg-white p-6 text-center shadow-2xl dark:border-slate-700 dark:bg-slate-900">
        <h2 id="tracking-error-title" className="text-lg font-black text-slate-900 dark:text-white">Link de rastreamento inválido ou expirado</h2>
        <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-300">Não foi possível abrir o rastreamento deste link. Confira se o endereço foi copiado por completo ou peça um novo link de acompanhamento para a empresa responsável pelo frete.</p>
        <button type="button" onClick={dismissPublicTrackingError} className="mt-5 min-h-11 rounded-xl bg-emerald-600 px-5 py-2.5 text-sm font-bold text-white hover:bg-emerald-700 cursor-pointer">Entendi</button>
      </div>
    </div>
  ) : null;

  const publicPath = typeof window !== 'undefined' ? window.location.pathname : '';
  const publicExpenseMatch = publicPath.match(/^\/prestacao\/([a-f0-9]{32,64})$/i);
  if (publicExpenseMatch) return <PublicExpensePage token={publicExpenseMatch[1]} />;
  if (publicPath === '/termos-de-uso' || publicPath === '/conteudo/termos-de-uso') return <main className="min-h-screen bg-slate-100 p-4 sm:p-8"><TermsOfUse /></main>;
  if (publicPath === '/politica-de-privacidade' || publicPath === '/conteudo/politica-de-privacidade') return <main className="min-h-screen bg-slate-100 p-4 sm:p-8"><PrivacyPolicy /></main>;
  const publicSlug = publicPath.startsWith('/conteudo/') || publicPath.startsWith('/elo-log/')
    ? decodeURIComponent(publicPath.replace(/^\/(?:conteudo|elo-log)\//, '').split('/')[0])
    : '';
  if (publicSlug) return <PublicContentPage slug={publicSlug} />;
  if (publicPath === '/elo-log' || (typeof window !== 'undefined' && window.location.pathname === '/elo-log')) return <PublicContentIndexPage section="elo-log" />;
  if (publicPath === '/conteudo') return <PublicContentIndexPage section="conteudo" />;
  if (publicPath === '/vitrine-fretes') return <FreightShowcasePage />;
  if (publicPath === '/cadastro-motorista') return <PublicDriverRegistrationPage />;

  if (!user) {
    return (
      <div className="min-h-screen w-full max-w-full overflow-x-hidden bg-slate-100 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col font-sans transition-colors">
        {/* Visitante deslogado não recebe pedido de câmera/GPS: o modal de
            permissões só aparece para usuário logado (ramo abaixo). */}
        <GuestInstitutionalPage initialTab={typeof window !== 'undefined' && window.location.pathname === '/login' ? 'login' : undefined} onLoginSuccess={() => setActiveTab('freights')} onDemoStart={startDemoSession} />
        {publicTrackingFreight && (
          <Suspense fallback={null}>
            <LiveRouteTrackingModal
              freight={publicTrackingFreight}
              onClose={() => {
                setPublicTrackingFreight(null);
                window.history.replaceState({}, '', window.location.pathname);
              }}
            />
          </Suspense>
        )}
        {publicTrackingErrorNotice}
      </div>
    );
  }

  return (
    <div className="min-h-screen w-full max-w-full overflow-x-hidden bg-slate-100 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col font-sans transition-colors">
      <PermissionsRequestModal />

      {/* Universal Top Navigation */}
      <Navbar 
        activeTab={activeTab} 
        setActiveTab={setActiveTab}
        onOpenCreateFreight={!isDemo ? () => setIsCreateFreightOpen(true) : undefined}
        onOpenNotification={setNotificationContext}
      />

      {/* Main Content Area */}
      <main className="flex-1 w-full max-w-full pb-16">
        {isDriver ? (
          safeActiveTab === 'driver-profile' ? (
            <DriverProfileView />
          ) : safeActiveTab === 'expenses' ? (
            <div className="max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 py-6">
              <ExpenseManager currentUser={user} />
            </div>
          ) : safeActiveTab === 'notification-preferences' ? (
            <div className="max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 py-6">
              <NotificationConsentPanel />
            </div>
          ) : safeActiveTab === 'appearance' ? (
            <div className="max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 py-6">
              <AppearancePanel />
            </div>
          ) : safeActiveTab === 'help' ? (
            <div className="max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 py-6">
              <HelpPanel role={user.role} />
            </div>
          ) : (
            <DriverDashboard onOpenFormModal={handleOpenFormModal} />
          )
        ) : (
          <div className="max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 py-6">
            {safeActiveTab === 'freights' && <CompanyDashboard onOpenDriverRegistration={!isDemo && isCompanyAdmin ? () => setActiveTab('drivers') : undefined} />}
            {safeActiveTab === 'budgets' && <BudgetManager />}
            {safeActiveTab === 'clients' && <ClientManager />}
            {safeActiveTab === 'operations' && <OperationsCenter />}
            {safeActiveTab === 'company-stops' && <CompanyStopsPanel />}
            {safeActiveTab === 'billing' && (isDemo ? <DemoRestrictedNotice title="Assinatura e pagamentos indisponíveis" description="A demonstração não acessa cobrança, Asaas, faturas ou dados financeiros. Essas operações pertencem à empresa contratante e ficam protegidas no ambiente SaaS." /> : <CompanyBillingPanel onOpenNotificationTemplates={() => setActiveTab('company-notification-templates')} />)}
            {safeActiveTab === 'company-notification-templates' && (isDemo ? <DemoRestrictedNotice title="Mensagens protegidas no modo demo" description="A demonstração utiliza a operação SaaS configurada, mas não permite consultar ou alterar tokens, URLs ou modelos de comunicação." /> : <NotificationTemplatesPanel scope="tenant" />)}
            {safeActiveTab === 'company-email-config' && (isDemo ? <DemoRestrictedNotice title="SMTP indisponível no modo demo" description="A configuração de e-mail pertence à empresa contratante." /> : <CompanyEmailConfigPanel />)}
            {safeActiveTab === 'company-report-templates' && (isDemo ? <DemoRestrictedNotice title="Modelos protegidos no modo demo" description="A demonstração permite visualizar relatórios fictícios, mas não permite editar ou salvar modelos de relatório." /> : <ReportTemplatesPanel />)}
            {safeActiveTab === 'drivers' && <DriverManager />}
            {safeActiveTab === 'driver-approvals' && (isDemo ? <DemoRestrictedNotice title="Aprovação indisponível no modo demo" description="A demonstração não permite alterar aprovações ou vínculos de motoristas." /> : isCompanyAdmin ? <DriverCompanyLinkPanel /> : <DemoRestrictedNotice title="Acesso restrito" description="Somente administradores da empresa podem aprovar solicitações de motoristas." />)}
            {safeActiveTab === 'driver-directory' && isCompanyAdmin && <DriverDirectoryPanel onOpenApprovals={() => setActiveTab('driver-approvals')} />}
            {safeActiveTab === 'company-vehicles' && <CompanyVehicleManager />}
            {safeActiveTab === 'expenses' && <ExpenseManager currentUser={user} />}
            {safeActiveTab === 'forms' && <FormBuilder />}
            {safeActiveTab === 'users' && <UserManager />}
            {safeActiveTab === 'audit' && <AuditLogViewer />}
            {safeActiveTab === 'help' && <HelpPanel role={user.role} />}
            {safeActiveTab === 'saas-tenants' && <SuperAdminDashboard />}
            {safeActiveTab === 'saas-config' && <SaaSConfigPanel onOpenContentManagement={() => setActiveTab('content-management')} />}
            {safeActiveTab === 'content-management' && <ContentManagementPanel />}
            {safeActiveTab === 'notification-preferences' && <NotificationConsentPanel mode="preferences" />}
            {safeActiveTab === 'appearance' && <AppearancePanel />}
            {safeActiveTab === 'freight-alerts' && (isDemo ? <DemoRestrictedNotice title="Alertas indisponíveis no modo demo" description="A demonstração não permite alterar configurações de alertas da empresa." /> : isCompanyAdmin && tenant?.id ? <NotificationConsentPanel mode="freight-alerts" /> : <DemoRestrictedNotice title="Acesso restrito" description="Somente administradores da empresa podem configurar os alertas de frete." />)}
          </div>
        )}
      </main>

      {/* Global Quick Create Freight Modal */}
      {!isDemo && <FreightFormModal
        isOpen={isCreateFreightOpen}
        onClose={() => setIsCreateFreightOpen(false)}
        onSuccess={() => {
          setIsCreateFreightOpen(false);
          // If on another tab, go to freights
          setActiveTab('freights');
        }}
      />}

      {/* Dynamic Form Fill Modal */}
      {activeFormModal && (
        <FormFillModal
          form={activeFormModal.form}
          freightId={activeFormModal.freightId}
          onClose={() => setActiveFormModal(null)}
          onSuccess={() => {
            notify('Formulário enviado com sucesso!');
            setActiveFormModal(null);
          }}
        />
      )}

      {publicTrackingFreight && (
        <Suspense fallback={null}>
          <LiveRouteTrackingModal
            freight={publicTrackingFreight}
            onClose={() => {
              setPublicTrackingFreight(null);
              window.history.replaceState({}, '', window.location.pathname);
            }}
          />
        </Suspense>
      )}

      {publicTrackingErrorNotice}

      {notificationContext && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true">
          <div className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl dark:border-slate-700 dark:bg-slate-900">
            <div className="flex items-start justify-between gap-4"><div><p className="text-xs font-black uppercase tracking-wider text-emerald-600">Detalhes da notificação</p><h2 className="mt-1 text-lg font-black text-slate-900 dark:text-white">{notificationContext.title}</h2></div><button onClick={() => setNotificationContext(null)} className="text-slate-400 hover:text-slate-700 dark:hover:text-white">×</button></div>
            <p className="mt-4 rounded-xl bg-slate-50 p-4 text-sm leading-relaxed text-slate-700 dark:bg-slate-800 dark:text-slate-200">{notificationContext.message}</p>
            <div className="mt-5 flex justify-end gap-2"><button onClick={() => setNotificationContext(null)} className="rounded-lg border border-slate-300 px-4 py-2 text-xs font-bold text-slate-700 dark:border-slate-600 dark:text-slate-200">Fechar</button><button onClick={() => { setActiveTab(notificationContext.type.includes('USUARIO') ? 'users' : notificationContext.type.includes('FRETE') ? 'freights' : notificationContext.type.includes('PAGAMENTO') ? (isSuperAdmin ? 'saas-tenants' : 'billing') : isSuperAdmin ? 'saas-tenants' : 'freights'); setNotificationContext(null); }} className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-bold text-white">Abrir área para modificar</button></div>
          </div>
        </div>
      )}

      {/* Footer */}
      <footer className="border-t border-slate-200 dark:border-slate-800 bg-white/70 dark:bg-slate-900/70 py-4 text-center text-xs text-slate-500">
        <div className="max-w-7xl mx-auto px-4 flex flex-col sm:flex-row items-center justify-between gap-2">
          <span>{config?.layout?.footerText || `${config?.systemName || 'Atendo One'} • Gestão Logística Integrada © 2026`}</span>
          <span className="font-mono text-[11px] text-slate-400">Arquitetura Multi-tenant • Controle de Concorrência Atômico</span>
        </div>
      </footer>

    </div>
  );
};

export default function App() {
  return (
    <SaaSProvider>
      <AuthProvider>
        <Suspense fallback={
          <div className="min-h-screen flex items-center justify-center bg-slate-100 dark:bg-slate-950" role="status" aria-label="Carregando aplicação">
            <span className="h-8 w-8 rounded-full border-2 border-emerald-200 border-t-emerald-600 animate-spin" aria-hidden="true" />
            <span className="sr-only">Carregando aplicação</span>
          </div>
        }>
          <AppContent />
          <FeedbackHost />
          <InstallAppBanner />
        </Suspense>
      </AuthProvider>
    </SaaSProvider>
  );
}
