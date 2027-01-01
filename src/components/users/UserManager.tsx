import { notify, confirmDialog } from '../common/feedback';
import React, { useState, useEffect } from 'react';
import { User, UserRole, UserStatus } from '../../types';
import { api, userFacingError } from '../../services/api';
import { useSaaS } from '../../context/SaaSContext';
import { useAuth } from '../../context/AuthContext';
import { RoleBadge } from '../common/Badge';
import { roleLabel, userStatusLabel } from '../../utils/labels';
import { 
  Shield, 
  Plus, 
  Mail, 
  UserCheck, 
  Trash2, 
  X, 
  Check, 
  Edit2, 
  Save, 
  Search, 
  Lock, 
  CheckCircle2, 
  AlertCircle,
  Users,
  Key,
  LifeBuoy,
  GitMerge
} from 'lucide-react';

export const UserManager: React.FC = () => {
  const { getField } = useSaaS();
  const { user, tenant, startSupportSession } = useAuth();
  const isDemo = user?.accountType === 'TEST' && tenant?.isDemo === true;
  const canManageUsers = user?.role === 'SUPER_ADMIN' || user?.role === 'EMPRESA_SUPER_ADMIN' || user?.role === 'ADMIN';
  const canAssignCompanyAdmin = user?.role === 'SUPER_ADMIN';
  const canAssignSaasAdmin = user?.role === 'SUPER_ADMIN';
  const [users, setUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [roleFilter, setRoleFilter] = useState<string>('ALL');

  // Invite Modal State
  const [isInviteOpen, setIsInviteOpen] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [role, setRole] = useState<UserRole>('ADMIN');

  // Combined Driver Registration State
  const [createAsDriver, setCreateAsDriver] = useState(false);
  const [cpf, setCpf] = useState('');
  const [rg, setRg] = useState('');
  const [birthDate, setBirthDate] = useState('1990-01-01');
  const [zipCode, setZipCode] = useState('');
  const [address, setAddress] = useState('');
  const [city, setCity] = useState('');
  const [state, setState] = useState('SP');
  const [cnh, setCnh] = useState('');
  const [cnhCategory, setCnhCategory] = useState<'B' | 'C' | 'D' | 'E'>('C');
  const [cnhExpiresAt, setCnhExpiresAt] = useState('2028-12-31');
  const [rntrc, setRntrc] = useState('');
  const [notes, setNotes] = useState('');

  // Driver Banking Details State
  const [bankName, setBankName] = useState('');
  const [bankAgency, setBankAgency] = useState('');
  const [bankAccount, setBankAccount] = useState('');
  const [pixKeyType, setPixKeyType] = useState('CPF');
  const [pixKey, setPixKey] = useState('');

  // Driver Vehicle Details State
  const [vehicleType, setVehicleType] = useState('TRUCK');
  const [vehicleBrand, setVehicleBrand] = useState('Mercedes-Benz');
  const [vehicleModel, setVehicleModel] = useState('Atego');
  const [vehicleYear, setVehicleYear] = useState('2022');
  const [vehiclePlate, setVehiclePlate] = useState('');
  const [vehicleRenavam, setVehicleRenavam] = useState('');
  const [capacityKg, setCapacityKg] = useState('12000');
  const [bodyType, setBodyType] = useState('BAU');

  // Edit Modal State
  const [isEditOpen, setIsEditOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<User | null>(null);
  const [editName, setEditName] = useState('');
  const [editEmail, setEditEmail] = useState('');
  const [editPhone, setEditPhone] = useState('');
  const [editRole, setEditRole] = useState<UserRole>('USUARIO');
  const [editStatus, setEditStatus] = useState<UserStatus>('ATIVO');
  const [editPassword, setEditPassword] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [feedbackMessage, setFeedbackMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [startingSupportFor, setStartingSupportFor] = useState<string | null>(null);
  const [duplicateCandidates, setDuplicateCandidates] = useState<any[]>([]);
  const [isDuplicatesOpen, setIsDuplicatesOpen] = useState(false);
  const [selectedDuplicate, setSelectedDuplicate] = useState<any | null>(null);
  const [mergeTargetId, setMergeTargetId] = useState('');
  const [isMerging, setIsMerging] = useState(false);
  const [availableTenants, setAvailableTenants] = useState<any[]>([]);
  const [selectedDuplicateTenantId, setSelectedDuplicateTenantId] = useState(tenant?.id || '');

  const fName = getField('userForm', 'name') || { label: 'Nome Completo', placeholder: 'Ex: Carlos Oliveira', enabled: true, required: true };
  const fEmail = getField('userForm', 'email') || { label: 'E-mail Corporativo', placeholder: 'carlos@translog.com.br', enabled: true, required: true };
  const fPhone = getField('userForm', 'phone') || { label: 'Telefone / WhatsApp', placeholder: '(11) 98765-4321', enabled: true, required: true };
  const fRole = getField('userForm', 'role') || { label: 'Nível de Permissão (Role)', placeholder: '', enabled: true, required: true };

  const loadUsers = async () => {
    try {
      setLoading(true);
      const list = await api.getUsers();
      setUsers(list);
      setLoadError('');
    } catch (err) {
      console.error('Erro ao carregar usuários:', err);
      setLoadError(userFacingError(err, 'Não foi possível carregar os usuários.'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadUsers();
    if (user?.role === 'SUPER_ADMIN') {
      api.getTenants().then(list => {
        setAvailableTenants(list);
        setSelectedDuplicateTenantId(current => current || list[0]?.id || '');
      }).catch(() => setFeedbackMessage({ type: 'error', text: 'Não foi possível carregar a lista de empresas.' }));
    }
  }, [user?.role]);

  const handleFindDuplicates = async () => {
    if (isDemo || !canManageUsers) return;
    const duplicateTenantId = user?.role === 'SUPER_ADMIN' ? selectedDuplicateTenantId : tenant?.id;
    if (!duplicateTenantId) {
      setFeedbackMessage({ type: 'error', text: 'Selecione uma empresa para verificar duplicidades.' });
      return;
    }
    try {
      const candidates = await api.getDuplicateUserCandidates(duplicateTenantId);
      setDuplicateCandidates(candidates);
      setSelectedDuplicate(null);
      setIsDuplicatesOpen(true);
    } catch (err: any) {
      setFeedbackMessage({ type: 'error', text: err?.message || 'Não foi possível verificar duplicidades.' });
    }
  };

  const handleMergeUsers = async () => {
    if (!selectedDuplicate || !mergeTargetId) return;
    const firstId = selectedDuplicate.first.user.id;
    const secondId = selectedDuplicate.second.user.id;
    const sourceId = mergeTargetId === firstId ? secondId : firstId;
    try {
      setIsMerging(true);
      await api.mergeUsers(sourceId, mergeTargetId);
      await loadUsers();
      setDuplicateCandidates(current => current.filter(item => item.id !== selectedDuplicate.id));
      setSelectedDuplicate(null);
      setFeedbackMessage({ type: 'success', text: 'Usuários unificados. O cadastro de origem foi preservado como bloqueado para auditoria.' });
    } catch (err: any) {
      setFeedbackMessage({ type: 'error', text: err?.message || 'Não foi possível unificar os usuários.' });
    } finally {
      setIsMerging(false);
    }
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isDemo) {
      const now = new Date().toISOString();
      const simulatedUser = {
        id: `demo-simulation-user-${Date.now()}`,
        tenantId: tenant?.id || 'tenant-demo-public',
        name: name || 'Usuário simulado',
        email: email || 'usuario.simulado@demo.example',
        phone: phone || '(11) 4000-0000',
        role,
        status: 'ATIVO',
        accountType: 'TEST',
        readOnly: true,
        createdAt: now
      } as User;
      setUsers(current => [...current, simulatedUser]);
      setIsInviteOpen(false);
      setName(''); setEmail(''); setPhone('');
      setFeedbackMessage({ type: 'success', text: 'Simulação de usuário criada localmente. Nada foi salvo no sistema.' });
      window.setTimeout(() => setFeedbackMessage(null), 4200);
      return;
    }
    if (isSaving) return;
    try {
      setIsSaving(true);
      const created = await api.createUser({
        name,
        email,
        phone: phone || '(11) 98765-4321',
        role,
        status: 'ATIVO'
      });
      setUsers([...users, created]);
      setIsInviteOpen(false);
      setName('');
      setEmail('');
      setPhone('');
      setFeedbackMessage({ type: 'success', text: `Usuário ${created.name} convidado com sucesso!` });
      setTimeout(() => setFeedbackMessage(null), 4000);
    } catch (err: any) {
      notify(err.message || 'Erro ao adicionar usuário');
    } finally {
      setIsSaving(false);
    }
  };

  const handleOpenEdit = (user: User) => {
    setEditingUser(user);
    setEditName(user.name);
    setEditEmail(user.email);
    setEditPhone(user.phone || '');
    setEditRole(user.role);
    setEditStatus(user.status || 'ATIVO');
    setEditPassword('');
    setIsEditOpen(true);
  };

  const handleSaveUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUser) return;
    if (isDemo) {
      setUsers(current => current.map(item => item.id === editingUser.id ? { ...item, name: editName, email: editEmail, phone: editPhone, role: editRole, status: editStatus, updatedAt: new Date().toISOString() } : item));
      setIsEditOpen(false);
      setEditingUser(null);
      setFeedbackMessage({ type: 'success', text: 'Simulação de edição aplicada localmente. Nada foi salvo no sistema.' });
      window.setTimeout(() => setFeedbackMessage(null), 4200);
      return;
    }

    try {
      setIsSaving(true);
      const updated = await api.updateUser(editingUser.id, {
        name: editName,
        email: editEmail,
        phone: editPhone,
        role: editRole,
        status: editStatus,
        password: editPassword || undefined
      });

      setUsers(prev => prev.map(u => u.id === updated.id ? updated : u));
      setIsEditOpen(false);
      setEditingUser(null);
      setFeedbackMessage({ type: 'success', text: `Perfil de ${updated.name} editado e salvo com sucesso!` });
      setTimeout(() => setFeedbackMessage(null), 4000);
    } catch (err: any) {
      notify(err.message || 'Erro ao salvar alterações no usuário');
    } finally {
      setIsSaving(false);
    }
  };

  const handleStartSupport = async (target: User) => {
    if (isDemo || user?.role !== 'SUPER_ADMIN' || target.role === 'SUPER_ADMIN') return;
    const confirmed = await confirmDialog(`Iniciar acesso de suporte para ${target.name}? Você entrará no painel desse usuário sem alterar a senha dele. A sessão expira em 30 minutos e será registrada na auditoria.`);
    if (!confirmed) return;
    try {
      setStartingSupportFor(target.id);
      await startSupportSession(target.id);
    } catch (err: any) {
      notify(err.message || 'Não foi possível iniciar o acesso de suporte.');
    } finally {
      setStartingSupportFor(null);
    }
  };

  const handleDeleteUser = async (id: string, userName: string) => {
    if (!isDemo && id === user?.id) { notify('Você não pode excluir a própria conta por esta tela.', 'info'); return; }
    if (isDemo) {
      setUsers(current => current.filter(item => item.id !== id));
      setFeedbackMessage({ type: 'success', text: 'Simulação descartada localmente. Nada foi apagado do sistema.' });
      window.setTimeout(() => setFeedbackMessage(null), 4200);
      return;
    }
    if (!await confirmDialog(`Tem certeza que deseja excluir o usuário ${userName}? Esta ação é irreversível.`)) return;
    try {
      await api.deleteUser(id);
      setUsers(prev => prev.filter(u => u.id !== id));
      setFeedbackMessage({ type: 'success', text: `Usuário ${userName} excluído com sucesso.` });
      setTimeout(() => setFeedbackMessage(null), 4000);
    } catch (err: any) {
      notify(err.message || 'Erro ao excluir usuário');
    }
  };

  // Filtered users
  const filteredUsers = users.filter(u => {
    const matchesSearch = 
      u.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
      u.email.toLowerCase().includes(searchTerm.toLowerCase()) ||
      (u.phone && u.phone.includes(searchTerm));

    const matchesRole = roleFilter === 'ALL' || u.role === roleFilter;

    return matchesSearch && matchesRole;
  });

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">
      
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-black tracking-tight text-slate-900 dark:text-white flex items-center gap-2.5">
            <Shield className="w-6 h-6 text-emerald-600" />
            <span>Controle de Acesso & Gestão de Usuários (RBAC)</span>
          </h1>
          <p className="text-xs sm:text-sm text-slate-500 mt-0.5">
            Gerencie e edite os perfis, permissões e dados de acesso de todos os membros da equipe.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {user?.role === 'SUPER_ADMIN' && <label className="flex items-center gap-2 rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-2 dark:border-indigo-900/60 dark:bg-indigo-950/30"><span className="text-[10px] font-black uppercase tracking-wide text-indigo-700 dark:text-indigo-300">Empresa para análise</span><select value={selectedDuplicateTenantId} onChange={event => setSelectedDuplicateTenantId(event.target.value)} className="max-w-[220px] bg-transparent text-xs font-bold text-indigo-900 outline-none dark:text-indigo-100"><option value="">Selecione uma empresa</option>{availableTenants.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
          {canManageUsers && !isDemo && <button type="button" onClick={() => void handleFindDuplicates()} className="px-4 py-2.5 rounded-xl border border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 dark:border-indigo-900/60 dark:bg-indigo-950/30 dark:text-indigo-300 font-bold text-xs sm:text-sm transition-all cursor-pointer flex items-center gap-2"><GitMerge className="w-4 h-4" /> Verificar duplicidades</button>}
        {(isDemo || canManageUsers) && <button
          onClick={() => setIsInviteOpen(true)}
          className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs sm:text-sm shadow-md shadow-emerald-600/20 active:scale-98 transition-all cursor-pointer flex items-center gap-2"
        >
          <Plus className="w-4 h-4" />
          <span>{isDemo ? 'Simular usuário' : '+ Novo Usuário'}</span>
        </button>}
        </div>
      </div>

      {!isDemo && !canManageUsers && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs font-semibold text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
          Consulta em modo somente leitura. Apenas administradores podem criar, editar permissões ou bloquear usuários.
        </div>
      )}

      {/* Global Feedback Banner */}
      {feedbackMessage && (
        <div className={`p-4 rounded-2xl border text-xs font-semibold flex items-center gap-3 animate-in fade-in ${
          feedbackMessage.type === 'success'
            ? 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
            : 'bg-red-50 dark:bg-red-950/50 border-red-200 dark:border-red-800 text-red-800 dark:text-red-200'
        }`}>
          {feedbackMessage.type === 'success' ? (
            <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
          ) : (
            <AlertCircle className="w-5 h-5 text-red-600 shrink-0" />
          )}
          <span>{feedbackMessage.text}</span>
        </div>
      )}

      {isDuplicatesOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs">
          <div className="bg-white dark:bg-slate-900 rounded-3xl max-w-3xl w-full shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden flex flex-col max-h-[90vh]">
            <div className="px-6 py-4 bg-indigo-700 text-white flex items-center justify-between"><div><h2 className="text-base font-black">Possíveis cadastros duplicados</h2><p className="text-xs text-indigo-100">A análise considera nome, telefone, e-mail, endereço, CPF e CNH normalizados.</p></div><button type="button" onClick={() => setIsDuplicatesOpen(false)} className="p-1 text-indigo-100 hover:text-white"><X className="w-5 h-5" /></button></div>
            <div className="p-6 overflow-y-auto space-y-3">
              {!duplicateCandidates.length && <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm font-semibold text-emerald-800">Nenhum candidato forte encontrado nesta empresa.</div>}
              {duplicateCandidates.map(candidate => {
                const first = candidate.first.comparison;
                const second = candidate.second.comparison;
                const selected = selectedDuplicate?.id === candidate.id;
                return <div key={candidate.id} className={`rounded-2xl border p-4 ${selected ? 'border-indigo-400 bg-indigo-50/60 dark:border-indigo-700 dark:bg-indigo-950/30' : 'border-slate-200 dark:border-slate-700'}`}>
                  <div className="flex items-start justify-between gap-3"><div><p className="text-xs font-black uppercase tracking-wider text-indigo-700 dark:text-indigo-300">Campos coincidentes: {candidate.matchedFields.join(', ')}</p><p className="mt-1 text-sm text-slate-600 dark:text-slate-300">A conta escolhida como destino permanece ativa; a origem será bloqueada e preservada no histórico.</p></div><button type="button" onClick={() => { setSelectedDuplicate(candidate); setMergeTargetId(candidate.recommendedTargetId); }} className="shrink-0 rounded-xl bg-indigo-600 px-3 py-2 text-xs font-bold text-white hover:bg-indigo-700">Selecionar</button></div>
                  <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-3"><div className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 p-3 text-xs"><p className="font-black text-slate-900 dark:text-white">{first.name}</p><p>{first.phone || 'Sem telefone'} · {first.email || 'Sem e-mail'}</p><p>{first.city || 'Cidade não informada'}/{first.state || '--'} · {roleLabel(first.role)}</p></div><div className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 p-3 text-xs"><p className="font-black text-slate-900 dark:text-white">{second.name}</p><p>{second.phone || 'Sem telefone'} · {second.email || 'Sem e-mail'}</p><p>{second.city || 'Cidade não informada'}/{second.state || '--'} · {roleLabel(second.role)}</p></div></div>
                  {selected && <div className="mt-3 rounded-xl border border-indigo-200 bg-white p-3 dark:border-indigo-800 dark:bg-slate-900"><label className="block text-xs font-bold text-slate-700 dark:text-slate-200">Manter como cadastro principal<select value={mergeTargetId} onChange={event => setMergeTargetId(event.target.value)} className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-800"><option value={candidate.first.user.id}>{candidate.first.comparison.name}</option><option value={candidate.second.user.id}>{candidate.second.comparison.name}</option></select></label><button type="button" onClick={() => void handleMergeUsers()} disabled={isMerging} className="mt-3 inline-flex items-center gap-2 rounded-xl bg-amber-600 px-4 py-2.5 text-xs font-bold text-white hover:bg-amber-700 disabled:opacity-50">{isMerging ? <div className="h-4 w-4 animate-spin rounded-full border-2 border-white border-t-transparent" /> : <GitMerge className="h-4 w-4" />} Confirmar unificação</button></div>}
                </div>;
              })}
            </div>
          </div>
        </div>
      )}

      {loadError && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-red-200 bg-red-50 p-4 text-sm font-semibold text-red-700 dark:border-red-900/40 dark:bg-red-950/20 dark:text-red-300">
          <span>Não foi possível carregar os usuários. {loadError}</span>
          <button type="button" onClick={() => void loadUsers()} disabled={loading} className="min-h-11 rounded-lg bg-red-600 px-4 py-2 text-xs font-bold text-white hover:bg-red-700 disabled:opacity-50 cursor-pointer">{loading ? 'Carregando...' : 'Tentar de novo'}</button>
        </div>
      )}

      {/* Quick Stats Banner */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="bg-white dark:bg-slate-900 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs">
          <span className="text-[10px] uppercase font-bold text-slate-400 block">Total de Usuários</span>
          <span className="text-xl font-black text-slate-900 dark:text-white mt-1 block">{users.length}</span>
        </div>
        <div className="bg-white dark:bg-slate-900 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs">
          <span className="text-[10px] uppercase font-bold text-slate-400 block">Usuários Ativos</span>
          <span className="text-xl font-black text-emerald-600 dark:text-emerald-400 mt-1 block">
            {users.filter(u => (u.status || 'ATIVO') === 'ATIVO').length}
          </span>
        </div>
        <div className="bg-white dark:bg-slate-900 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs">
          <span className="text-[10px] uppercase font-bold text-slate-400 block">Administradores</span>
          <span className="text-xl font-black text-purple-600 dark:text-purple-400 mt-1 block">
            {users.filter(u => ['ADMIN', 'EMPRESA_SUPER_ADMIN', 'SUPER_ADMIN'].includes(u.role)).length}
          </span>
        </div>
        <div className="bg-white dark:bg-slate-900 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs">
          <span className="text-[10px] uppercase font-bold text-slate-400 block">Operadores / Supervisores</span>
          <span className="text-xl font-black text-blue-600 dark:text-blue-400 mt-1 block">
            {users.filter(u => u.role === 'USUARIO' || u.role === 'SUPERVISOR').length}
          </span>
        </div>
      </div>

      {/* Filter & Search Toolbar */}
      <div className="bg-white dark:bg-slate-900 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
        <div className="relative flex-1">
          <Search className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
          <input
            type="text"
            value={searchTerm}
            onChange={e => setSearchTerm(e.target.value)}
            placeholder="Pesquisar por nome, e-mail ou telefone..."
            aria-label="Pesquisar usuário"
            className="w-full pl-11 pr-4 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-semibold text-slate-900 dark:text-white focus:ring-2 focus:ring-emerald-500 focus:outline-none"
           autoComplete="off" />
        </div>

        <div className="flex items-center gap-2">
          <label className="text-xs font-bold text-slate-500 whitespace-nowrap">Filtrar Permissão:</label>
          <select
            value={roleFilter}
            onChange={e => setRoleFilter(e.target.value)}
            className="px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold text-slate-800 dark:text-slate-200 focus:ring-2 focus:ring-emerald-500 focus:outline-none"
          >
            <option value="ALL">Todas as Permissões</option>
            <option value="EMPRESA_SUPER_ADMIN">Administrador da empresa</option>
            <option value="ADMIN">Administrador</option>
            <option value="SUPERVISOR">Supervisor</option>
            <option value="USUARIO">Operador</option>
            <option value="MOTORISTA">Motorista</option>
            <option value="SUPER_ADMIN">Super Admin</option>
          </select>
        </div>
      </div>

      <p className="text-xs text-slate-500" role="status">Mostrando {filteredUsers.length} de {users.length} usuário{users.length === 1 ? '' : 's'} (os contadores acima são do total, sem filtro).</p>

      {/* Users Table */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs min-w-[700px]">
            <thead className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-500 font-bold uppercase tracking-wider text-[10px]">
              <tr>
                <th className="py-3.5 px-4">Nome & Contato</th>
                <th className="py-3.5 px-4">E-mail Corporativo</th>
                <th className="py-3.5 px-4">Perfil / Permissão</th>
                <th className="py-3.5 px-4">Status</th>
                <th className="py-3.5 px-4">Criado em</th>
                <th className="py-3.5 px-4 text-right">Ações de Gestão</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {loading ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-400">
                    <div className="inline-flex items-center gap-2">
                      <div className="w-4 h-4 border-2 border-emerald-600 border-t-transparent rounded-full animate-spin" />
                      <span>Carregando usuários...</span>
                    </div>
                  </td>
                </tr>
              ) : filteredUsers.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-400">
                    {loadError && users.length === 0 ? 'Os usuários não puderam ser carregados. Use o botão “Tentar de novo” acima.' : 'Nenhum usuário encontrado com os filtros selecionados.'}
                  </td>
                </tr>
              ) : (
                filteredUsers.map(u => (
                  <tr key={u.id} className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition-colors">
                    <td className="py-3.5 px-4 font-bold text-slate-900 dark:text-white flex items-center gap-2.5">
                      <div className="w-8 h-8 rounded-full bg-slate-200 dark:bg-slate-700 flex items-center justify-center font-bold text-slate-700 dark:text-slate-300 shrink-0">
                        {u.name.charAt(0)}
                      </div>
                      <div>
                        <span>{u.name}</span>
                        <span className="block text-[11px] font-normal text-slate-400">{u.phone || 'Sem telefone'}</span>
                      </div>
                    </td>
                    <td className="py-3.5 px-4 text-slate-600 dark:text-slate-300 font-mono">
                      {u.email}
                    </td>
                    <td className="py-3.5 px-4">
                      <RoleBadge role={u.role} />
                    </td>
                    <td className="py-3.5 px-4">
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                        u.status === 'ATIVO' 
                          ? 'bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300'
                          : u.status === 'PENDENTE'
                          ? 'bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300'
                          : 'bg-rose-100 dark:bg-rose-950 text-rose-800 dark:text-rose-300'
                      }`}>
                        {userStatusLabel(u.status || 'ATIVO')}
                      </span>
                    </td>
                    <td className="py-3.5 px-4 text-slate-500">
                      {new Date(u.createdAt).toLocaleDateString()}
                    </td>
                    <td className="py-3.5 px-4 text-right">
                      <div className="flex items-center justify-end gap-1.5">
                        {isDemo ? (
                          <>
                            <span className="mr-1 text-[10px] font-semibold text-indigo-600 dark:text-indigo-300">Simulação</span>
                            <button onClick={() => handleOpenEdit(u)} className="inline-flex items-center gap-1 rounded-lg bg-indigo-50 px-2 py-1.5 text-xs font-bold text-indigo-700 hover:bg-indigo-100 dark:bg-indigo-950/50 dark:text-indigo-300" title="Editar somente na simulação"><Edit2 className="h-3.5 w-3.5" /> Editar</button>
                            <button onClick={() => handleDeleteUser(u.id, u.name)} className="inline-flex items-center gap-1 rounded-lg bg-slate-100 px-2 py-1.5 text-xs font-bold text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300" title="Descartar simulação"><Trash2 className="h-3.5 w-3.5" /> Descartar</button>
                          </>
                        ) : (
                          <>
                            {(canManageUsers || u.id === user?.id) && <button
                              onClick={() => handleOpenEdit(u)}
                              className="px-2.5 py-1.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 dark:bg-emerald-950/50 dark:hover:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300 transition-colors cursor-pointer inline-flex items-center gap-1 font-bold text-xs"
                              title="Editar perfil do usuário"
                            >
                              <Edit2 className="w-3.5 h-3.5" />
                              <span>Editar</span>
                            </button>}
                            {canManageUsers && u.role !== 'SUPER_ADMIN' && (
                              <button
                                onClick={() => handleStartSupport(u)}
                                disabled={startingSupportFor === u.id}
                                className="px-2.5 py-1.5 rounded-lg bg-amber-50 hover:bg-amber-100 dark:bg-amber-950/50 dark:hover:bg-amber-900/60 text-amber-700 dark:text-amber-300 transition-colors cursor-pointer inline-flex items-center gap-1 font-bold text-xs disabled:opacity-50"
                                title="Entrar no painel deste usuário em sessão temporária de suporte"
                              >
                                {startingSupportFor === u.id ? <div className="w-3.5 h-3.5 border-2 border-amber-600 border-t-transparent rounded-full animate-spin" /> : <LifeBuoy className="w-3.5 h-3.5" />}
                                <span className="hidden xl:inline">Suporte</span>
                              </button>
                            )}
                            {canManageUsers && <button
                              onClick={() => handleDeleteUser(u.id, u.name)}
                              disabled={u.id === user?.id}
                              className="p-1.5 rounded-lg bg-red-50 hover:bg-red-100 dark:bg-red-950/40 dark:hover:bg-red-900/60 text-red-600 dark:text-red-400 transition-colors cursor-pointer inline-flex items-center gap-1 font-semibold text-xs disabled:opacity-40 disabled:cursor-not-allowed"
                              title={u.id === user?.id ? 'Você não pode excluir a própria conta' : 'Excluir usuário'}
                              aria-label={u.id === user?.id ? 'Excluir usuário (desabilitado para a própria conta)' : `Excluir usuário ${u.name}`}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              <span className="hidden sm:inline">Excluir</span>
                            </button>}
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Edit User Modal */}
      {isEditOpen && editingUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs animate-in fade-in duration-150">
          <div className="bg-white dark:bg-slate-900 rounded-3xl max-w-lg w-full shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden flex flex-col max-h-[90vh]">
            <div className="px-6 py-4 bg-slate-900 text-white flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-emerald-500 flex items-center justify-center text-white font-black text-lg">
                  {editName.charAt(0) || 'U'}
                </div>
                <div>
                  <h2 className="text-base font-bold text-white">{isDemo ? 'Simular edição de usuário' : 'Editar Perfil do Usuário'}</h2>
                  <p className="text-xs text-slate-400">{isDemo ? 'Alteração temporária: nada será salvo no sistema' : 'Atualize dados cadastrais e permissões'}</p>
                </div>
              </div>
              <button 
                onClick={() => { setIsEditOpen(false); setEditingUser(null); }}
                className="p-1 text-slate-400 hover:text-white cursor-pointer rounded-lg hover:bg-slate-800 transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveUser} className="p-6 overflow-y-auto space-y-4 flex-1">
              <div>
                <label className="text-xs font-bold text-slate-700 dark:text-slate-300 block mb-1">
                  Nome Completo <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  required
                  value={editName}
                  onChange={e => setEditName(e.target.value)}
                  className="w-full px-3 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-semibold text-slate-900 dark:text-white focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-bold text-slate-700 dark:text-slate-300 block mb-1">
                    E-mail Corporativo <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="email"
                    required
                    value={editEmail}
                    onChange={e => setEditEmail(e.target.value)}
                    className="w-full px-3 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-semibold text-slate-900 dark:text-white focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                   autoComplete="email" inputMode="email" />
                </div>

                <div>
                  <label className="text-xs font-bold text-slate-700 dark:text-slate-300 block mb-1">
                    Telefone / WhatsApp <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    required
                    value={editPhone}
                    onChange={e => setEditPhone(e.target.value)}
                    className="w-full px-3 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-semibold text-slate-900 dark:text-white focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                   autoComplete="tel" inputMode="tel" />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-bold text-slate-700 dark:text-slate-300 block mb-1">
                    Nível de Permissão (Role) <span className="text-red-500">*</span>
                  </label>
                  <select
                    value={editRole}
                    onChange={e => setEditRole(e.target.value as UserRole)}
                    className="w-full px-3 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold text-slate-800 dark:text-slate-200 focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                  >
                    {canAssignCompanyAdmin && <option value="EMPRESA_SUPER_ADMIN">Administrador principal da empresa</option>}
                    <option value="ADMIN">Administrador da Transportadora</option>
                    <option value="SUPERVISOR">Supervisor Operacional</option>
                    <option value="USUARIO">Operador / Usuário Padrão</option>
                    <option value="MOTORISTA">Motorista</option>
                    {!isDemo && canAssignSaasAdmin && <option value="SUPER_ADMIN">Super Administrador SaaS</option>}
                  </select>
                </div>

                <div>
                  <label className="text-xs font-bold text-slate-700 dark:text-slate-300 block mb-1">
                    Status da Conta <span className="text-red-500">*</span>
                  </label>
                  <select
                    value={editStatus}
                    onChange={e => setEditStatus(e.target.value as UserStatus)}
                    className="w-full px-3 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold text-slate-800 dark:text-slate-200 focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                  >
                    <option value="ATIVO">Ativo</option>
                    <option value="PENDENTE">Pendente de Aprovação</option>
                    <option value="BLOQUEADO">Bloqueado</option>
                  </select>
                </div>
              </div>

              <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
                <label className="text-xs font-bold text-slate-700 dark:text-slate-300 block mb-1">
                  Redefinir Senha de Acesso (Opcional)
                </label>
                <input
                  type="password"
                  value={editPassword}
                  onChange={e => setEditPassword(e.target.value)}
                  placeholder="Deixe em branco para manter a senha atual"
                  className="w-full px-3 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-semibold text-slate-900 dark:text-white focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                />
              </div>

              <div className="pt-4 border-t border-slate-100 dark:border-slate-800 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => { setIsEditOpen(false); setEditingUser(null); }}
                  className="px-4 py-2.5 rounded-xl text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer transition-colors"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={isSaving}
                  className="px-6 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold shadow-md shadow-emerald-600/20 active:scale-98 cursor-pointer flex items-center gap-2 transition-all disabled:opacity-50"
                >
                  {isSaving ? (
                    <>
                      <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                      <span>Salvando...</span>
                    </>
                  ) : (
                    <>
                      <Save className="w-4 h-4" />
                      <span>{isDemo ? 'Aplicar simulação' : 'Salvar Alterações'}</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Invite Modal */}
      {isInviteOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs animate-in fade-in duration-150">
          <div className="bg-white dark:bg-slate-900 rounded-3xl max-w-md w-full shadow-2xl border border-slate-200 dark:border-slate-800 p-6 space-y-5">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800">
              <h2 className="text-base font-bold text-slate-900 dark:text-white">Convidar Membro da Equipe</h2>
              <button onClick={() => setIsInviteOpen(false)} className="p-1 text-slate-400 hover:text-slate-600 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreateUser} className="space-y-4">
              {fName.enabled && (
                <div>
                  <label className="text-xs font-semibold text-slate-700 dark:text-slate-300 block mb-1">
                    {fName.label} {fName.required && <span className="text-red-500">*</span>}
                  </label>
                  <input
                    type="text"
                    required={fName.required}
                    value={name}
                    onChange={e => setName(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-xs font-medium"
                    placeholder={fName.placeholder}
                  />
                </div>
              )}

              {fEmail.enabled && (
                <div>
                  <label className="text-xs font-semibold text-slate-700 dark:text-slate-300 block mb-1">
                    {fEmail.label} {fEmail.required && <span className="text-red-500">*</span>}
                  </label>
                  <input
                    type="email"
                    required={fEmail.required}
                    value={email}
                    onChange={e => setEmail(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-xs font-medium"
                    placeholder={fEmail.placeholder}
                   autoComplete="email" inputMode="email" />
                </div>
              )}

              {fPhone.enabled && (
                <div>
                  <label className="text-xs font-semibold text-slate-700 dark:text-slate-300 block mb-1">
                    {fPhone.label} {fPhone.required && <span className="text-red-500">*</span>}
                  </label>
                  <input
                    type="text"
                    required={fPhone.required}
                    value={phone}
                    onChange={e => setPhone(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-xs font-medium"
                    placeholder={fPhone.placeholder}
                   autoComplete="tel" inputMode="tel" />
                </div>
              )}

              {fRole.enabled && (
                <div>
                  <label className="text-xs font-semibold text-slate-700 dark:text-slate-300 block mb-1">
                    {fRole.label} {fRole.required && <span className="text-red-500">*</span>}
                  </label>
                  <select
                    value={role}
                    required={fRole.required}
                    onChange={e => setRole(e.target.value as UserRole)}
                    className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-xs font-semibold"
                  >
                    {canAssignCompanyAdmin && <option value="EMPRESA_SUPER_ADMIN">Administrador principal da empresa</option>}
                    <option value="ADMIN">Administrador da Transportadora</option>
                    <option value="SUPERVISOR">Supervisor Operacional</option>
                    <option value="USUARIO">Operador / Usuário Padrão</option>
                    <option value="MOTORISTA">Motorista</option>
                    {!isDemo && canAssignSaasAdmin && <option value="SUPER_ADMIN">Super Administrador SaaS</option>}
                  </select>
                </div>
              )}

              <div className="pt-4 border-t border-slate-100 dark:border-slate-800 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setIsInviteOpen(false)}
                  className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-600 cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={isSaving}
                  className="px-6 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold shadow-md cursor-pointer flex items-center gap-1.5 disabled:opacity-50"
                >
                  {isSaving ? (
                    <>
                      <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                      <span>Cadastrando...</span>
                    </>
                  ) : (
                    <>
                      <Check className="w-4 h-4" />
                      <span>Cadastrar Acesso</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

    </div>
  );
};
