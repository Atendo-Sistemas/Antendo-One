import { notify } from '../common/feedback';
import React, { useEffect, useRef, useState } from 'react';
import { useAuth } from '../../context/AuthContext';
import { APP_VERSION } from '../../version';
import { useSaaS } from '../../context/SaaSContext';
import { RoleBadge } from '../common/Badge';
import { ThemeToggle } from '../common/ThemeToggle';
import { UserProfileModal } from '../common/UserProfileModal';
import { registerPushNotifications, testPushNotification } from '../../services/pushClient';
import {
  Truck,
  Building2,
  Bell,
  CheckCheck,
  Layers,
  Users,
  FileText,
  ShieldCheck,
  History,
  SlidersHorizontal,
  ChevronDown,
  Menu,
  X,
  Radio,
  Send,
  LogOut,
  User as UserIcon,
  Edit3
} from 'lucide-react';

interface NavbarProps {
  activeTab: string;
  setActiveTab: (tab: string) => void;
  onOpenCreateFreight?: () => void;
  onOpenRegisterDriver?: () => void;
  onOpenNotification?: (notification: { type: string; freightId?: string; message: string; title: string }) => void;
}

export const Navbar: React.FC<NavbarProps> = ({
  activeTab,
  setActiveTab,
  onOpenCreateFreight,
  onOpenRegisterDriver,
  onOpenNotification
}) => {
  const { user, tenant, driver, notifications, unreadCount, markNotificationAsRead, markAllNotificationsAsRead, logout, supportSession, endSupportSession } = useAuth();
  const { config } = useSaaS();
  const [showNotifications, setShowNotifications] = useState(false);
  const [showMobileMenu, setShowMobileMenu] = useState(false);
  const [openNavGroup, setOpenNavGroup] = useState<string | null>(null);
  const [isProfileOpen, setIsProfileOpen] = useState(false);
  const [pushStatus, setPushStatus] = useState<string | null>(null);
  const [pushLoading, setPushLoading] = useState(false);
  const [pushActivated, setPushActivated] = useState(false);
  const [visibleNotifications, setVisibleNotifications] = useState(10);
  const [endingSupport, setEndingSupport] = useState(false);
  const notificationMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!showNotifications) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && !notificationMenuRef.current?.contains(target)) setShowNotifications(false);
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer);
    return () => document.removeEventListener('pointerdown', closeOnOutsidePointer);
  }, [showNotifications]);

  // Testar só faz sentido depois de ativar: detecta assinatura já existente
  // neste aparelho para não bloquear quem ativou em visita anterior.
  useEffect(() => {
    if (!showNotifications || pushActivated) return;
    let cancelled = false;
    (async () => {
      try {
        if (!('serviceWorker' in navigator) || !('PushManager' in window) || Notification.permission !== 'granted') return;
        const registration = await navigator.serviceWorker.getRegistration('/');
        const subscription = await registration?.pushManager.getSubscription();
        if (!cancelled && subscription) setPushActivated(true);
      } catch { /* mantém Testar desabilitado até ativar */ }
    })();
    return () => { cancelled = true; };
  }, [showNotifications, pushActivated]);

  const handleEnablePush = async () => {
    setPushLoading(true);
    setPushStatus(null);
    const res = await registerPushNotifications();
    setPushLoading(false);
    if (res.success) setPushActivated(true);
    setPushStatus(res.message);
  };

  // Item da notificação leva direto à tela do assunto (sem modal no meio).
  const notificationTab = (n: { type: string; freightId?: string; targetPath?: string }): string | null => {
    if (n.targetPath && !n.targetPath.startsWith('/')) return n.targetPath;
    const type = String(n.type || '').toUpperCase();
    if (type.includes('EMPRESA')) return isSuperAdmin ? 'saas-tenants' : 'freights';
    if (type.includes('USUARIO')) return isSuperAdmin ? 'users' : 'users';
    if (type.includes('MOTORISTA')) return isDriver ? 'driver-portal' : 'drivers';
    if (type.includes('PAGAMENTO')) return isSuperAdmin ? 'saas-tenants' : 'billing';
    if (type.includes('FRETE') || n.freightId) return isDriver ? 'driver-portal' : 'freights';
    if (type.includes('SISTEMA')) return 'notification-preferences';
    return null;
  };

  const handleTestPush = async () => {
    setPushLoading(true);
    setPushStatus(null);
    const res = await testPushNotification();
    setPushLoading(false);
    setPushStatus(res.message);
  };

  const handleEndSupport = async () => {
    if (endingSupport) return;
    try {
      setEndingSupport(true);
      await endSupportSession();
    } catch (err: any) {
      notify(err.message || 'Não foi possível encerrar o acesso de suporte.');
    } finally {
      setEndingSupport(false);
    }
  };

  const isSuperAdmin = user?.role === 'SUPER_ADMIN';
  const isDriver = user?.role === 'MOTORISTA';
  const isCompanyStaff = !isDriver && !isSuperAdmin;
  const isDemo = user?.accountType === 'TEST' && tenant?.isDemo === true;
  const canManageBilling = !isDemo && (user?.role === 'EMPRESA_SUPER_ADMIN' || user?.role === 'ADMIN');
  const canManageDirectory = !isDemo && (user?.role === 'EMPRESA_SUPER_ADMIN' || user?.role === 'ADMIN');
  const canViewAudit = ['EMPRESA_SUPER_ADMIN', 'ADMIN', 'SUPERVISOR'].includes(user?.role || '');
  const canManageReportTemplates = !isDemo && canManageBilling;
  const companyNavGroups = [
    { key: 'operacao', label: 'Operação', items: [['freights', 'Fretes'], ['operations', 'Central'], ['drivers', 'Motoristas'], ['company-stops', 'Paradas e hospedagens'], ...(canManageBilling ? [['driver-directory', 'Banco de motoristas'], ['driver-approvals', 'Aprovação de motoristas'], ['company-vehicles', 'Veículos próprios']] : []), ['expenses', 'Prestação de contas']] },
    { key: 'gestao', label: 'Gestão', items: [['budgets', 'Orçamentos'], ['clients', 'Clientes'], ['forms', 'Formulários'], ...(canManageDirectory ? [['users', 'Usuários']] : []), ...(canViewAudit ? [['audit', 'Auditoria']] : [])] },
    { key: 'configuracoes', label: 'Configurações', items: [...(canManageBilling ? [['billing', 'Assinatura'], ['company-notification-templates', 'Mensagens'], ['company-email-config', 'E-mail da empresa'], ['freight-alerts', 'Alertas de frete']] : []), ...(canManageReportTemplates ? [['company-report-templates', 'Relatórios']] : []), ['notification-preferences', 'Preferências'], ['appearance', 'Aparência e identidade'], ['help', 'Ajuda']] }
  ];
  const renderMobileCompanyGroups = () => companyNavGroups.map((group) => (
    <div key={group.key} className="mt-3 first:mt-0">
      <div className="px-3 py-1.5 text-[10px] font-black uppercase tracking-widest text-slate-400 dark:text-slate-500">{group.label}</div>
      <div className="space-y-1">
        {group.items.map(([tab, label]) => (
          <button key={tab} type="button" onClick={() => { setActiveTab(tab); setShowMobileMenu(false); }} className={`w-full rounded-md px-3 py-2 text-left text-sm font-medium transition-colors ${activeTab === tab ? 'bg-emerald-600 text-white' : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800'}`}>
            {label}
          </button>
        ))}
      </div>
    </div>
  ));

  return (
    <header id="navbar-main-container" className="sticky top-0 z-40 w-full max-w-full bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 shadow-xs transition-colors">
      <div className="w-full max-w-7xl mx-auto px-3 sm:px-6 lg:px-8">
        <div className="flex items-center justify-between h-16 gap-1 sm:gap-4">

          {/* Brand Logo & Tenant Name */}
          <div className="flex items-center gap-2 min-w-0 shrink">
            <button
              onClick={() => setActiveTab(isDriver ? 'driver-portal' : 'freights')}
              className="flex items-center gap-2 text-left group cursor-pointer focus:outline-none min-w-0"
            >
              <div className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-gradient-to-tr from-emerald-600 to-teal-500 flex items-center justify-center text-white shadow-md shadow-emerald-500/20 group-hover:scale-105 transition-transform shrink-0 overflow-hidden">
                {config?.layout?.logoImageUrl ? <img src={config.layout.logoImageUrl} alt="" className="h-full w-full object-contain bg-white" /> : <Truck className="w-5 h-5" />}
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-1">
                  <span className="text-sm sm:text-base font-black tracking-tight text-slate-900 dark:text-white block leading-tight uppercase truncate">
                    {config?.layout?.logoText || config?.systemName || 'ATENDO ONE'}
                  </span>
                  <span className="text-emerald-600 dark:text-emerald-400 font-extrabold text-[9px] bg-emerald-50 dark:bg-emerald-950/40 px-1 py-0.5 rounded border border-emerald-200/50 dark:border-emerald-800/50 shrink-0">
                    SaaS
                  </span>
                  {((user?.role === 'SUPER_ADMIN') || (user?.role === 'EMPRESA_SUPER_ADMIN') || (user?.role === 'ADMIN')) && (
                    <span className="text-slate-500 dark:text-slate-400 font-mono text-[9px] bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 rounded border border-slate-200 dark:border-slate-700 shrink-0" title="Versão da Aplicação em Produção">
                      {APP_VERSION}
                    </span>
                  )}
                </div>
                <span className="text-[10px] sm:text-[11px] font-medium text-slate-500 dark:text-slate-400 block truncate max-w-[100px] sm:max-w-[200px]">
                  {isSuperAdmin ? 'Painel Global' : (tenant?.name || 'Portal de Fretes')}
                </span>
              </div>
            </button>
          </div>


          {/* Right Action Area */}
          <div className="flex items-center gap-1 sm:gap-2 shrink-0">

            {/* Quick Action Button for Company & Super Admin */}
            {(isCompanyStaff || isSuperAdmin) && onOpenCreateFreight && (
              <button
                id="btn-navbar-new-freight"
                onClick={onOpenCreateFreight}
                className="hidden sm:inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-semibold text-xs text-white bg-emerald-600 hover:bg-emerald-700 active:scale-98 transition-all shadow-xs cursor-pointer"
              >
                <span>+ Novo Frete</span>
              </button>
            )}

            {/* Theme Toggle */}
            <ThemeToggle />

            {/* Notification Bell with Dropdown */}
            <div ref={notificationMenuRef} className="relative">
              <button
                id="btn-notification-bell"
                onClick={() => setShowNotifications(!showNotifications)}
                aria-expanded={showNotifications}
                aria-controls="notification-popover"
                className="relative p-2 rounded-xl text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer flex items-center justify-center"
                title={showNotifications ? 'Fechar notificações' : 'Abrir notificações'}
                aria-label={showNotifications ? 'Fechar notificações' : 'Abrir notificações'}
              >
                <Bell className="w-4 h-4 sm:w-5 sm:h-5" />
                {unreadCount > 0 && (
                  <span className="absolute top-1 right-1 flex h-4 min-w-[16px] px-1 items-center justify-center rounded-full bg-rose-500 text-[10px] font-bold text-white shadow-xs animate-bounce">
                    {unreadCount}
                  </span>
                )}
              </button>

              {/* Notification Popover */}
              {showNotifications && (
                <>
                  <div
                    className="fixed inset-0 z-40 bg-black/20 md:hidden"
                    onClick={() => setShowNotifications(false)}
                  />
                  <div id="notification-popover" role="dialog" aria-label="Notificações da conta" className="fixed inset-x-3 top-18 sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-2 w-auto sm:w-80 md:w-96 bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden z-50 animate-in fade-in slide-in-from-top-2 duration-150">
                    <div className="px-4 py-3 bg-slate-50 dark:bg-slate-800/80 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Bell className="w-4 h-4 text-slate-700 dark:text-slate-300" />
                        <span className="text-sm font-semibold text-slate-900 dark:text-white">Notificações</span>
                        {unreadCount > 0 && (
                          <span className="text-xs bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-300 px-1.5 py-0.5 rounded-full font-medium">
                            {unreadCount} novas
                          </span>
                        )}
                      </div>
                      {unreadCount > 0 && (
                        <button
                          onClick={markAllNotificationsAsRead}
                          className="text-xs text-emerald-600 hover:text-emerald-700 dark:text-emerald-400 font-medium flex items-center gap-1 cursor-pointer"
                        >
                          <CheckCheck className="w-3.5 h-3.5" />
                          Marcar todas
                        </button>
                      )}
                    </div>

                    {!isDemo && <div className="p-3 bg-emerald-50/80 dark:bg-emerald-950/30 border-b border-emerald-100 dark:border-emerald-900/50">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-1.5 text-xs font-bold text-emerald-900 dark:text-emerald-200">
                          <Radio className="w-4 h-4 text-emerald-600 animate-pulse" />
                          <span>Notificações Push</span>
                        </div>
                      </div>
                      <p className="text-[11px] text-emerald-700 dark:text-emerald-300 mt-1">
                        Receba alertas instantâneos de novos fretes. Primeiro ative neste aparelho; depois use Testar para conferir.
                      </p>
                      <div className="flex items-center gap-2 mt-2">
                        <button
                          disabled={pushLoading}
                          onClick={handleEnablePush}
                          className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded text-[11px] font-bold shadow-xs cursor-pointer disabled:opacity-50"
                        >
                          {pushLoading ? 'Ativando...' : pushActivated ? 'Push ativado neste aparelho' : '1. Ativar Push'}
                        </button>
                        <button
                          disabled={pushLoading || !pushActivated}
                          onClick={handleTestPush}
                          title={pushActivated ? 'Enviar uma notificação de teste para este aparelho' : 'Ative o Push primeiro para poder testar'}
                          className="px-2.5 py-1 bg-slate-200 hover:bg-slate-300 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 rounded text-[11px] font-medium cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1"
                        >
                          <Send className="w-3 h-3" /> 2. Testar
                        </button>
                      </div>
                      {pushStatus && (
                        <p className="text-[10px] text-emerald-800 dark:text-emerald-300 font-medium mt-1.5">
                          {pushStatus}
                        </p>
                      )}
                    </div>}

                    <div className="max-h-80 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
                      {notifications.length === 0 ? (
                        <div className="p-6 text-center text-slate-400 text-xs">
                          Nenhuma notificação no momento.
                        </div>
                      ) : (
                        notifications.slice(0, visibleNotifications).map((n) => (
                          <div
                            key={n.id}
                            role="button"
                            tabIndex={0}
                            onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); (event.currentTarget as HTMLDivElement).click(); } }}
                            onClick={() => { void markNotificationAsRead(n.id); const tab = notificationTab(n); if (tab) setActiveTab(tab); else onOpenNotification?.(n); setShowNotifications(false); }}
                            className={`p-3.5 transition-colors cursor-pointer ${
                              n.read
                                ? 'bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800/50'
                                : 'bg-emerald-50/50 dark:bg-emerald-950/20 hover:bg-emerald-50 dark:hover:bg-emerald-950/40'
                            }`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <p className="text-xs font-bold text-slate-900 dark:text-slate-100 leading-snug">
                                {n.title}
                              </p>
                              {!n.read && <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0 mt-1"></span>}
                            </div>
                            <p className="text-xs text-slate-600 dark:text-slate-400 mt-1 leading-relaxed">
                              {n.message}
                            </p>
                            <span className="text-[10px] text-slate-400 mt-2 block">
                              {new Date(n.createdAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })} • {new Date(n.createdAt).toLocaleDateString('pt-BR')}
                            </span>
                            {!n.read && (
                              <button
                                type="button"
                                onClick={(event) => { event.stopPropagation(); void markNotificationAsRead(n.id); }}
                                className="mt-2 inline-flex items-center gap-1 rounded-md border border-emerald-200 bg-white px-2 py-1 text-[10px] font-bold text-emerald-700 hover:bg-emerald-50 dark:border-emerald-900/60 dark:bg-slate-900 dark:text-emerald-300 cursor-pointer"
                              >
                                <CheckCheck className="w-3 h-3" /> Marcar como lida
                              </button>
                            )}
                          </div>
                        ))
                      )}
                    </div>
                    {notifications.length > visibleNotifications && (
                      <button
                        type="button"
                        onClick={() => setVisibleNotifications(current => current + 10)}
                        className="w-full border-t border-slate-100 px-4 py-2.5 text-center text-xs font-bold text-emerald-700 hover:bg-emerald-50 dark:border-slate-800 dark:text-emerald-300 dark:hover:bg-slate-800 cursor-pointer"
                      >
                        Mostrar mais ({notifications.length - visibleNotifications} restantes de {notifications.length})
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>

            {/* User Profile Pill - Clickable to edit profile */}
            <button
              onClick={() => setIsProfileOpen(true)}
              className="group flex items-center gap-2 pl-1 sm:pl-2 pr-2 py-1 rounded-xl border border-transparent hover:border-slate-200 dark:hover:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800/60 transition-all cursor-pointer shrink-0 text-left"
              title="Clique para ver e editar seu perfil"
            >
              <div className="relative">
                <div className="w-8 h-8 rounded-full bg-gradient-to-tr from-emerald-600 to-teal-500 text-white flex items-center justify-center font-bold text-xs shadow-xs group-hover:scale-105 transition-transform shrink-0">
                  {user?.name?.charAt(0) || 'U'}
                </div>
                <span className="absolute -bottom-0.5 -right-0.5 w-3 h-3 bg-emerald-500 rounded-full border-2 border-white dark:border-slate-900 flex items-center justify-center text-[7px] text-white">
                  <Edit3 className="w-2 h-2" />
                </span>
              </div>
              <div className="hidden lg:block text-left">
                <div className="flex items-center gap-1">
                  <span className="text-xs font-bold text-slate-900 dark:text-white block leading-tight truncate max-w-[130px] group-hover:text-emerald-600 dark:group-hover:text-emerald-400 transition-colors">
                    {user?.name}
                  </span>
                </div>
                {user && <RoleBadge role={user.role} />}
              </div>
            </button>

            {/* Logout button */}
            <button
              onClick={() => {
                logout();
              }}
              className="p-2 text-slate-400 hover:text-rose-500 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
              title="Sair do Sistema"
            >
              <LogOut className="w-4 h-4 sm:w-5 sm:h-5" />
            </button>

            {/* Mobile menu button */}
            <button
              onClick={() => setShowMobileMenu(!showMobileMenu)}
              type="button"
              className="md:hidden p-2 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 transition-all cursor-pointer flex items-center justify-center shadow-xs active:scale-95 shrink-0"
              title={showMobileMenu ? 'Fechar Menu' : 'Abrir Menu'}
              aria-label="Menu Principal"
            >
              {showMobileMenu ? <X className="w-5 h-5 text-rose-500" /> : <Menu className="w-5 h-5 text-slate-700 dark:text-slate-200" />}
            </button>

          </div>
        </div>
      </div>

      {isDemo && (
        <div className="border-t border-indigo-200 bg-indigo-50 dark:border-indigo-900/60 dark:bg-indigo-950/30">
          <div className="w-full max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 py-2 flex items-center gap-2 text-xs text-indigo-900 dark:text-indigo-100">
            <ShieldCheck className="w-4 h-4 shrink-0" />
            <span><strong>Ambiente de demonstração.</strong> Dados fictícios, modo somente leitura e configurações, pagamentos e credenciais protegidos.</span>
          </div>
        </div>
      )}

      {supportSession && (
        <div className="border-t border-amber-300 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/60">
          <div className="w-full max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 py-2 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
            <div className="flex items-start gap-2 text-xs text-amber-900 dark:text-amber-100">
              <ShieldCheck className="w-4 h-4 mt-0.5 shrink-0" />
              <span><strong>Acesso de suporte ativo.</strong> Você está visualizando o painel de {supportSession.targetUser.name} para atendimento. Expira em {new Date(supportSession.expiresAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}. Todas as ações são auditadas.</span>
            </div>
            <button type="button" onClick={handleEndSupport} disabled={endingSupport} className="self-end sm:self-auto px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold disabled:opacity-50 cursor-pointer whitespace-nowrap">
              {endingSupport ? 'Retornando...' : 'Retornar ao Super Admin'}
            </button>
          </div>
        </div>
      )}

      {/* Secondary Row for Navigation Menu - Placed below the main header row */}
      <div className="hidden md:block border-t border-slate-200/50 dark:border-slate-800/50 bg-slate-50/80 dark:bg-slate-900/40 transition-colors">
        <div className="w-full max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 py-2">
          <nav className="flex items-center gap-1.5 no-scrollbar overflow-visible" aria-label="Navegação principal">
            <div className="flex items-center gap-1.5 pr-2 mr-1 border-r border-slate-200 dark:border-slate-700 shrink-0">
              <button type="button" onClick={() => setActiveTab(isDriver ? 'driver-portal' : isSuperAdmin ? 'saas-tenants' : 'freights')} className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-black shadow-sm hover:bg-emerald-700 transition-colors">Início</button>
              {!isDriver && <button type="button" onClick={() => setActiveTab('operations')} className={`px-3 py-1.5 rounded-lg text-xs font-black transition-colors ${activeTab === 'operations' ? 'bg-indigo-600 text-white' : 'text-indigo-700 bg-indigo-50 hover:bg-indigo-100 dark:bg-indigo-950/30 dark:text-indigo-300'}`}>Central</button>}
            </div>
            <span className="hidden xl:inline text-[9px] font-black uppercase tracking-widest text-slate-400 shrink-0">Mais opções</span>
            {isDriver ? (
              <>
                <button
                  onClick={() => setActiveTab('driver-portal')}
                  className={`px-3 py-1.5 rounded-lg text-xs lg:text-sm font-semibold whitespace-nowrap shrink-0 transition-all cursor-pointer ${
                    activeTab === 'driver-portal'
                      ? 'bg-emerald-600 text-white font-extrabold shadow-xs'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800'
                  }`}
                >
                  🚚 Fretes Disponíveis & Meus Fretes
                </button>
                <button
                  onClick={() => setActiveTab('driver-profile')}
                  className={`px-3 py-1.5 rounded-lg text-xs lg:text-sm font-semibold whitespace-nowrap shrink-0 transition-all cursor-pointer ${
                    activeTab === 'driver-profile'
                      ? 'bg-emerald-600 text-white font-extrabold shadow-xs'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800'
                  }`}
                >
                  👤 Meu Perfil & Veículos
                </button>
                <button
                  onClick={() => setActiveTab('expenses')}
                  className={`px-3 py-1.5 rounded-lg text-xs lg:text-sm font-semibold whitespace-nowrap shrink-0 transition-all cursor-pointer ${
                    activeTab === 'expenses'
                      ? 'bg-emerald-600 text-white font-extrabold shadow-xs'
                      : 'text-emerald-700 dark:text-emerald-300 hover:bg-slate-200 dark:hover:bg-slate-800'
                  }`}
                >
                  💰 Prestação de Contas
                </button>
                <button
                  onClick={() => setActiveTab('notification-preferences')}
                  className={`px-3 py-1.5 rounded-lg text-xs lg:text-sm font-semibold whitespace-nowrap shrink-0 transition-all cursor-pointer ${activeTab === 'notification-preferences' ? 'bg-indigo-600 text-white font-extrabold shadow-xs' : 'text-indigo-700 dark:text-indigo-300 hover:bg-slate-200 dark:hover:bg-slate-800'}`}
                >
                  Preferências
                </button>
                <button
                  onClick={() => setActiveTab('help')}
                  className={`px-3 py-1.5 rounded-lg text-xs lg:text-sm font-semibold whitespace-nowrap shrink-0 transition-all cursor-pointer ${
                    activeTab === 'help'
                      ? 'bg-amber-500 text-white font-extrabold shadow-xs'
                      : 'text-amber-700 dark:text-amber-300 hover:bg-slate-200 dark:hover:bg-slate-800'
                  }`}
                >
                  📖 Ajuda
                </button>
              </>
            ) : isDemo ? (
              <>
                {[
                  ['freights', 'Fretes'], ['operations', 'Central'], ['budgets', 'Orçamentos'],
                  ['clients', 'Clientes'], ['drivers', 'Motoristas'], ['company-vehicles', 'Veículos próprios'],
                  ['expenses', 'Prestação de contas'], ['forms', 'Formulários'], ['users', 'Usuários'],
                  ['audit', 'Auditoria'], ['notification-preferences', 'Preferências'], ['appearance', 'Aparência e identidade'], ['help', 'Ajuda']
                ].map(([tab, label]) => (
                  <button key={tab} type="button" onClick={() => setActiveTab(tab)} className={`px-3 py-1.5 rounded-lg text-xs lg:text-sm font-semibold whitespace-nowrap shrink-0 transition-all cursor-pointer ${activeTab === tab ? 'bg-indigo-600 text-white font-extrabold shadow-xs' : 'text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-800'}`}>{label}</button>
                ))}
              </>
            ) : isSuperAdmin ? (
              <>
                {[
                  { key: 'saas', label: '👑 SaaS', color: 'purple', items: [['saas-tenants', 'Empresas'], ['content-management', 'Conteúdos']] },
                  { key: 'operacao', label: 'Operação', color: 'indigo', items: [['freights', 'Fretes'], ['clients', 'Clientes'], ['budgets', 'Orçamentos'], ['drivers', 'Motoristas'], ['company-vehicles', 'Veículos próprios'], ['company-stops', 'Paradas e hospedagens']] },
                  { key: 'controle', label: 'Controle', color: 'slate', items: [['expenses', 'Prestação de contas'], ['forms', 'Formulários'], ['users', 'Usuários'], ['audit', 'Auditoria']] },
                  { key: 'sistema', label: 'Configurações', color: 'emerald', items: [['saas-config', 'Configurações'], ['notification-preferences', 'Preferências'], ['appearance', 'Aparência e identidade'], ['help', 'Ajuda']] }
                ].map((group) => {
                  const active = group.items.some(([tab]) => tab === activeTab);
                  return (
                    <div key={group.key} className="relative shrink-0">
                      <button type="button" onClick={() => setOpenNavGroup(openNavGroup === group.key ? null : group.key)} className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs lg:text-sm font-bold whitespace-nowrap transition-colors ${active ? 'bg-indigo-600 text-white' : 'text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-800'}`} aria-expanded={openNavGroup === group.key}>
                        {group.label}<ChevronDown className={`w-3.5 h-3.5 transition-transform ${openNavGroup === group.key ? 'rotate-180' : ''}`} />
                      </button>
                      {openNavGroup === group.key && (
                        <div className="absolute left-0 top-full mt-1 z-50 min-w-44 rounded-xl border border-slate-200 bg-white p-1.5 shadow-xl dark:border-slate-700 dark:bg-slate-900">
                          {group.items.map(([tab, label]) => (
                            <button key={tab} type="button" onClick={() => { setActiveTab(tab); setOpenNavGroup(null); }} className={`block w-full rounded-lg px-3 py-2 text-left text-xs font-semibold whitespace-nowrap ${activeTab === tab ? 'bg-emerald-600 text-white' : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800'}`}>{label}</button>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </>
            ) : (
              <>
                {companyNavGroups.map((group) => {
                  const active = group.items.some(([tab]) => tab === activeTab);
                  return (
                    <div key={group.key} className="relative shrink-0">
                      <button type="button" onClick={() => setOpenNavGroup(openNavGroup === group.key ? null : group.key)} className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs lg:text-sm font-bold whitespace-nowrap transition-colors ${active ? 'bg-indigo-600 text-white' : 'text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-800'}`} aria-expanded={openNavGroup === group.key}>
                        {group.label}<ChevronDown className={`w-3.5 h-3.5 transition-transform ${openNavGroup === group.key ? 'rotate-180' : ''}`} />
                      </button>
                      {openNavGroup === group.key && (
                        <div className="absolute left-0 top-full mt-1 z-[70] min-w-48 rounded-xl border border-slate-200 bg-white p-1.5 shadow-xl dark:border-slate-700 dark:bg-slate-900">
                          {group.items.map(([tab, label]) => (
                            <button key={tab} type="button" onClick={() => { setActiveTab(tab); setOpenNavGroup(null); }} className={`block w-full rounded-lg px-3 py-2 text-left text-xs font-semibold whitespace-nowrap ${activeTab === tab ? 'bg-emerald-600 text-white' : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800'}`}>{label}</button>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </>
            )}
          </nav>
        </div>
      </div>

      {/* Mobile navigation drawer */}
      {showMobileMenu && (
        <div className="md:hidden border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 pt-2 pb-4 space-y-1">
          <button onClick={() => { setActiveTab(isDriver ? 'driver-portal' : isSuperAdmin ? 'saas-tenants' : 'freights'); setShowMobileMenu(false); }} className="w-full text-left px-3 py-2.5 rounded-xl text-sm font-black text-white bg-emerald-600 hover:bg-emerald-700">Início</button>
          {!isDriver && <button onClick={() => { setActiveTab('operations'); setShowMobileMenu(false); }} className="w-full text-left px-3 py-2.5 rounded-xl text-sm font-black text-indigo-700 bg-indigo-50 dark:bg-indigo-950/30 dark:text-indigo-300">Central de Operação</button>}
          <div className="my-2 border-t border-slate-100 dark:border-slate-800" />
          <div className="px-3 pt-1 pb-1 text-[10px] font-black uppercase tracking-widest text-slate-400">Demais opções</div>
          {isDriver ? (
            <>
              <button
                onClick={() => { setActiveTab('driver-portal'); setShowMobileMenu(false); }}
                className="w-full text-left px-3 py-2 rounded-md text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                🚚 Fretes & Meus Fretes
              </button>
              <button
                onClick={() => { setActiveTab('driver-profile'); setShowMobileMenu(false); }}
                className="w-full text-left px-3 py-2 rounded-md text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                👤 Meu Perfil & Veículos
              </button>
              <button
                onClick={() => { setActiveTab('driver-profile'); setShowMobileMenu(false); }}
                className="w-full text-left px-3 py-2 rounded-md text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                Veículos próprios
              </button>
              <button
                onClick={() => { setActiveTab('expenses'); setShowMobileMenu(false); }}
                className="w-full text-left px-3 py-2 rounded-md text-sm font-bold text-emerald-600 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950"
              >
                💰 Prestação de Contas
              </button>
              <button
                onClick={() => { setActiveTab('help'); setShowMobileMenu(false); }}
                className="w-full text-left px-3 py-2 rounded-md text-sm font-bold text-amber-600 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-950"
              >
                📖 Ajuda
              </button>
            </>
          ) : isSuperAdmin ? (
            <>
              <button
                onClick={() => { setActiveTab('saas-tenants'); setShowMobileMenu(false); }}
                className="w-full text-left px-3 py-2 rounded-md text-sm font-bold text-purple-700 dark:text-purple-300 hover:bg-purple-50 dark:hover:bg-purple-950"
              >
                👑 Empresas
              </button>
              <button
                onClick={() => { setActiveTab('content-management'); setShowMobileMenu(false); }}
                className="w-full text-left px-3 py-2 rounded-md text-sm font-bold text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-950"
              >
                Conteúdos
              </button>
              <button
                onClick={() => { setActiveTab('saas-config'); setShowMobileMenu(false); }}
                className="w-full text-left px-3 py-2 rounded-md text-sm font-bold text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950"
              >
                ⚙️ Configurações SaaS
              </button>
              <button
                onClick={() => { setActiveTab('freights'); setShowMobileMenu(false); }}
                className="w-full text-left px-3 py-2 rounded-md text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                📦 Fretes
              </button>
              <button
                onClick={() => { setActiveTab('drivers'); setShowMobileMenu(false); }}
                className="w-full text-left px-3 py-2 rounded-md text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                🚛 Motoristas
              </button>
              <button onClick={() => { setActiveTab('budgets'); setShowMobileMenu(false); }} className="w-full text-left px-3 py-2 rounded-md text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800">🧾 Orçamentos</button>
              <button onClick={() => { setActiveTab('company-vehicles'); setShowMobileMenu(false); }} className="w-full text-left px-3 py-2 rounded-md text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800">🚚 Veículos próprios</button>
              <button
                onClick={() => { setActiveTab('expenses'); setShowMobileMenu(false); }}
                className="w-full text-left px-3 py-2 rounded-md text-sm font-bold text-emerald-600 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950"
              >
                💰 Prestação de contas
              </button>
              <button
                onClick={() => { setActiveTab('notification-preferences'); setShowMobileMenu(false); }}
                className="w-full text-left px-3 py-2 rounded-md text-sm font-bold text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950"
              >
                Preferências
              </button>
              <button
                onClick={() => { setActiveTab('forms'); setShowMobileMenu(false); }}
                className="w-full text-left px-3 py-2 rounded-md text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                📝 Formulários
              </button>
              <button onClick={() => { setActiveTab("clients"); setShowMobileMenu(false); }} className="w-full text-left px-3 py-2 rounded-md text-sm font-medium text-indigo-700 dark:text-indigo-300 hover:bg-slate-100 dark:hover:bg-slate-800">👥 Clientes</button>
              <button onClick={() => { setActiveTab("company-stops"); setShowMobileMenu(false); }} className="w-full text-left px-3 py-2 rounded-md text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800">📍 Paradas e hospedagens</button>
              <button
                onClick={() => { setActiveTab('users'); setShowMobileMenu(false); }}
                className="w-full text-left px-3 py-2 rounded-md text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                👥 Usuários
              </button>
              <button
                onClick={() => { setActiveTab('audit'); setShowMobileMenu(false); }}
                className="w-full text-left px-3 py-2 rounded-md text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                🛡️ Auditoria
              </button>
              <button
                onClick={() => { setActiveTab('notification-preferences'); setShowMobileMenu(false); }}
                className="w-full text-left px-3 py-2 rounded-md text-sm font-bold text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950"
              >
                Preferências
              </button>
              <button
                onClick={() => { setActiveTab('help'); setShowMobileMenu(false); }}
                className="w-full text-left px-3 py-2 rounded-md text-sm font-bold text-amber-600 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-950"
              >
                📖 Ajuda
              </button>
            </>
          ) : isDemo ? (
            <div className="space-y-1">
              {[
                ['freights', 'Fretes'], ['operations', 'Central'], ['budgets', 'Orçamentos'],
                ['clients', 'Clientes'], ['drivers', 'Motoristas'], ['company-vehicles', 'Veículos próprios'],
                ['expenses', 'Prestação de contas'], ['forms', 'Formulários'], ['users', 'Usuários'],
                ['audit', 'Auditoria'], ['notification-preferences', 'Preferências'], ['appearance', 'Aparência e identidade'], ['help', 'Ajuda']
              ].map(([tab, label]) => <button key={tab} type="button" onClick={() => { setActiveTab(tab); setShowMobileMenu(false); }} className="w-full text-left px-3 py-2 rounded-md text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800">{label}</button>)}
            </div>
          ) : (
            <div className="space-y-1">
              {renderMobileCompanyGroups()}
            </div>
          )}

          <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-1">
            <button
              onClick={() => { setIsProfileOpen(true); setShowMobileMenu(false); }}
              className="w-full text-left px-3 py-2 rounded-md text-sm font-bold text-emerald-600 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950 flex items-center gap-2"
            >
              <UserIcon className="w-4 h-4" />
              <span>👤 Meu Perfil (Editar Dados)</span>
            </button>
            <button
              onClick={() => { logout(); setShowMobileMenu(false); }}
              className="w-full text-left px-3 py-2 rounded-md text-sm font-bold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950 flex items-center gap-2"
            >
              <LogOut className="w-4 h-4" />
              <span>🚪 Sair do Sistema</span>
            </button>
          </div>
        </div>
      )}

      {/* Universal User Profile Edit Modal */}
      <UserProfileModal
        isOpen={isProfileOpen}
        onClose={() => setIsProfileOpen(false)}
      />
    </header>
  );
};
