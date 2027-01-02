import { useMemo } from 'react';
import PageHeader from './PageHeader';
import { usePool } from '../lib/PoolContext';
import { useData } from '../lib/DataContext';
import { isMemberActiveInMonth } from '../lib/formatters';
import { getPoolQuotas, isConfirmedPaidPayment, paymentBelongsToMember } from '../lib/participantUtils';

export default function VisualChartsDashboard() {
  const { activePool, selectedModality } = usePool();
  const { games: allGames, members: allMembers, payments } = useData();

  const activeLotteryType: 'lotofacil' | 'megasena' =
    activePool?.lotteryType || (selectedModality === 'megasena' ? 'megasena' : 'lotofacil');
  const activePoolId =
    activePool?.id || (activeLotteryType === 'megasena' ? 'default_megasena_pool' : 'default_lotofacil_pool');
  const isPrincipalLotofacilPool =
    activeLotteryType === 'lotofacil' &&
    (activePoolId === 'default_lotofacil_pool' || Boolean(activePool?.name?.toLowerCase().includes('principal')));

  const now = new Date();
  const currentMonthKey = `${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;

  const games = useMemo(() => {
    return allGames.filter((g: any) => {
      if (activePool?.id) return g.poolId === activePool.id;
      return activeLotteryType === 'megasena' ? g.lotteryType === 'megasena' : g.lotteryType !== 'megasena';
    });
  }, [allGames, activePool?.id, activeLotteryType]);

  const members = useMemo(() => {
    return allMembers.filter(
      m =>
        m.approved !== false &&
        m.rejected !== true &&
        m.status !== 'recusado' &&
        isMemberActiveInMonth(m, currentMonthKey) &&
        (isPrincipalLotofacilPool || getPoolQuotas(m, activePoolId, isPrincipalLotofacilPool) > 0)
    );
  }, [allMembers, currentMonthKey, activePoolId, isPrincipalLotofacilPool]);

  const poolPayments = useMemo(() => {
    return payments.filter(p => {
      if (!isConfirmedPaidPayment(p)) return false;
      if (p.poolId) return p.poolId === activePoolId;
      return isPrincipalLotofacilPool && (!p.lotteryType || p.lotteryType === 'lotofacil');
    });
  }, [payments, activePoolId, isPrincipalLotofacilPool]);

  const isMemberPaidCurrentMonth = (member: any) => {
    return poolPayments.some(p => p.month === currentMonthKey && paymentBelongsToMember(p, member));
  };

  const totalPaid = members.filter(isMemberPaidCurrentMonth).length;
  const totalPending = members.length - totalPaid;
  const totalQuotas = members.reduce((sum, m) => sum + getPoolQuotas(m, activePoolId, isPrincipalLotofacilPool), 0);
  const loading = false;

  return (
    <div className="max-w-4xl mx-auto space-y-5">
      <PageHeader
        title="Painel Visual & Indicadores do Bolão"
        subtitle="Gráficos de evolução financeira, cotas e status de pagamentos"
        icon="📊"
      />
      {/* Gráfico Visual de Barras: Status de Pagamentos */}
      <div className="bg-white rounded-2xl shadow-sm border border-gray-200 p-5 space-y-4">
        <h3 className="text-sm font-bold text-gray-800">💳 Status de Pagamento dos Participantes</h3>
        
        <div className="space-y-3">
          <div>
            <div className="flex justify-between text-xs font-semibold mb-1">
              <span className="text-emerald-800">Participantes Em Dia (Pagos): {totalPaid}</span>
              <span className="text-emerald-800">{members.length > 0 ? Math.round((totalPaid / members.length) * 100) : 0}%</span>
            </div>
            <div className="w-full bg-gray-100 rounded-full h-3 overflow-hidden">
              <div
                className="bg-emerald-600 h-3 rounded-full transition-all duration-500"
                style={{ width: `${members.length > 0 ? (totalPaid / members.length) * 100 : 0}%` }}
              ></div>
            </div>
          </div>

          <div>
            <div className="flex justify-between text-xs font-semibold mb-1">
              <span className="text-amber-800">Pendentes / Aguardando: {totalPending}</span>
              <span className="text-amber-800">{members.length > 0 ? Math.round((totalPending / members.length) * 100) : 0}%</span>
            </div>
            <div className="w-full bg-gray-100 rounded-full h-3 overflow-hidden">
              <div
                className="bg-amber-500 h-3 rounded-full transition-all duration-500"
                style={{ width: `${members.length > 0 ? (totalPending / members.length) * 100 : 0}%` }}
              ></div>
            </div>
          </div>
        </div>
      </div>

    </div>
  );
}
