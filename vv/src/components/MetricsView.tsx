import React, { useState, useMemo, useEffect } from 'react';
import { Order, User } from '../types';
import { formatCurrency, formatDateBR } from '../utils/dateUtils';
import { normalizeSearchString } from '../utils/searchHelper';
import {
  BarChart3,
  TrendingUp,
  DollarSign,
  Calendar,
  Users,
  Search,
  CheckCircle2,
  Clock,
  ChevronDown,
  ChevronUp,
  Award,
  Filter,
  PieChart,
  ShieldCheck,
  ArrowUpRight,
  AlertCircle,
  FileText,
} from 'lucide-react';

interface MetricsViewProps {
  orders: Order[];
  currentUser: User;
}

/** Quantos pedidos a linha representa (1, ou N quando é o resumo de pedidos arquivados). */
const q = (o: Order) => o.qtd || 1;

export const MetricsView: React.FC<MetricsViewProps> = ({ orders: ordersVivos, currentUser }) => {
  // Pedidos já arquivados ficam resumidos por mês e marca no servidor; somamos aos que estão no sistema.
  const [arquivados, setArquivados] = useState<Order[]>([]);
  useEffect(() => {
    (async () => {
      try {
        const r = await fetch('/api/metricas/arquivo', { cache: 'no-store' });
        if (r.ok) setArquivados(await r.json());
      } catch { /* sem o resumo, mostra só o que está no sistema */ }
    })();
  }, []);
  const orders = useMemo(() => [...ordersVivos, ...arquivados], [ordersVivos, arquivados]);

  const [subTab, setSubTab] = useState<'mes' | 'cliente'>('mes');
  const [searchClient, setSearchClient] = useState('');
  const [vendedorFilter, setVendedorFilter] = useState('todos');
  const [sortClientBy, setSortClientBy] = useState<'faturamento' | 'pendencia' | 'pedidos' | 'nome'>('faturamento');
  const [expandedMonth, setExpandedMonth] = useState<string | null>(null);
  const [expandedClient, setExpandedClient] = useState<string | null>(null);

  // Lista de vendedores únicos nos pedidos para o filtro
  const uniqueVendedores = useMemo(() => {
    const setV = new Set<string>();
    orders.forEach((o) => {
      if (o.vendedor) setV.add(o.vendedor);
    });
    return Array.from(setV).sort();
  }, [orders]);

  // Pedidos filtrados por Vendedor (caso selecionado)
  const filteredOrders = useMemo(() => {
    if (vendedorFilter === 'todos') return orders;
    return orders.filter((o) => o.vendedor === vendedorFilter);
  }, [orders, vendedorFilter]);

  // Indicadores Globais (KPIs)
  const globalStats = useMemo(() => {
    let totalValor = 0;
    let totalPago = 0;
    let totalPendente = 0;
    let pedidosAbertos = 0;
    let pedidosQuitados = 0;

    filteredOrders.forEach((o) => {
      totalValor += o.valor || 0;
      const pago = o.valorPago || 0;
      totalPago += pago;
      const saldo = Math.max(0, (o.valor || 0) - pago);
      totalPendente += saldo;

      if (o.status === 'baixado' || saldo === 0) {
        pedidosQuitados += q(o);
      } else {
        pedidosAbertos += q(o);
      }
    });

    const totalPedidos = filteredOrders.reduce((a, o) => a + q(o), 0);
    const taxaQuitacao = totalValor > 0 ? (totalPago / totalValor) * 100 : 0;
    const ticketMedio = totalPedidos > 0 ? totalValor / totalPedidos : 0;

    return {
      totalValor,
      totalPago,
      totalPendente,
      totalPedidos,
      pedidosAbertos,
      pedidosQuitados,
      taxaQuitacao,
      ticketMedio,
    };
  }, [filteredOrders]);

  // Agrupamento por Mês (Ano-Mês)
  const monthlyMetrics = useMemo(() => {
    const MONTH_NAMES = [
      'Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
      'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'
    ];

    const monthMap: Record<string, {
      key: string;
      label: string;
      year: number;
      monthIndex: number;
      orders: Order[];
      totalValor: number;
      totalPago: number;
      totalPendente: number;
      pedidosCount: number;
      pedidosAbertosCount: number;
      pedidosQuitadosCount: number;
      vendedoresMap: Record<string, number>;
      clientesMap: Record<string, number>;
    }> = {};

    filteredOrders.forEach((order) => {
      let dateObj: Date;
      if (order.data) {
        const parts = order.data.split('-');
        if (parts.length === 3) {
          dateObj = new Date(parseInt(parts[0]), parseInt(parts[1]) - 1, parseInt(parts[2]));
        } else {
          dateObj = new Date(order.data);
        }
      } else {
        dateObj = new Date(order.createdAt || Date.now());
      }

      if (isNaN(dateObj.getTime())) {
        dateObj = new Date();
      }

      const year = dateObj.getFullYear();
      const monthIndex = dateObj.getMonth();
      const monthKey = `${year}-${String(monthIndex + 1).padStart(2, '0')}`;
      const monthLabel = `${MONTH_NAMES[monthIndex]} / ${year}`;

      if (!monthMap[monthKey]) {
        monthMap[monthKey] = {
          key: monthKey,
          label: monthLabel,
          year,
          monthIndex,
          orders: [],
          totalValor: 0,
          totalPago: 0,
          totalPendente: 0,
          pedidosCount: 0,
          pedidosAbertosCount: 0,
          pedidosQuitadosCount: 0,
          vendedoresMap: {},
          clientesMap: {},
        };
      }

      const pago = order.valorPago || 0;
      const saldo = Math.max(0, (order.valor || 0) - pago);

      monthMap[monthKey].orders.push(order);
      monthMap[monthKey].totalValor += order.valor || 0;
      monthMap[monthKey].totalPago += pago;
      monthMap[monthKey].totalPendente += saldo;
      monthMap[monthKey].pedidosCount += q(order);

      if (order.status === 'baixado' || saldo === 0) {
        monthMap[monthKey].pedidosQuitadosCount += q(order);
      } else {
        monthMap[monthKey].pedidosAbertosCount += q(order);
      }

      const cliente = (order.marca || 'Sem Marca').trim();
      monthMap[monthKey].clientesMap[cliente] = (monthMap[monthKey].clientesMap[cliente] || 0) + (order.valor || 0);

      const vend = order.vendedor || 'Não Atribuído';
      monthMap[monthKey].vendedoresMap[vend] = (monthMap[monthKey].vendedoresMap[vend] || 0) + (order.valor || 0);
    });

    const list = Object.values(monthMap).sort((a, b) => b.key.localeCompare(a.key));

    return list.map((item) => {
      // Top cliente do mês
      let topCliente = '-';
      let maxClientVal = 0;
      Object.entries(item.clientesMap).forEach(([cli, val]) => {
        if (val > maxClientVal) {
          maxClientVal = val;
          topCliente = cli;
        }
      });

      // Top vendedor do mês
      let topVendedor = '-';
      let maxVendVal = 0;
      Object.entries(item.vendedoresMap).forEach(([v, val]) => {
        if (val > maxVendVal) {
          maxVendVal = val;
          topVendedor = v;
        }
      });

      const taxa = item.totalValor > 0 ? (item.totalPago / item.totalValor) * 100 : 0;

      return {
        ...item,
        topCliente,
        topVendedor,
        taxa,
      };
    });
  }, [filteredOrders]);

  // Agrupamento por Cliente / Marca
  const customerMetrics = useMemo(() => {
    const clientMap: Record<string, {
      cliente: string;
      orders: Order[];
      totalValor: number;
      totalPago: number;
      totalPendente: number;
      pedidosCount: number;
      pedidosAbertosCount: number;
      pedidosQuitadosCount: number;
      vendedores: Set<string>;
      lastOrderDate: string;
    }> = {};

    filteredOrders.forEach((order) => {
      const cliente = (order.marca || 'Sem Marca').trim();
      if (!clientMap[cliente]) {
        clientMap[cliente] = {
          cliente,
          orders: [],
          totalValor: 0,
          totalPago: 0,
          totalPendente: 0,
          pedidosCount: 0,
          pedidosAbertosCount: 0,
          pedidosQuitadosCount: 0,
          vendedores: new Set<string>(),
          lastOrderDate: order.data || '',
        };
      }

      const item = clientMap[cliente];
      const pago = order.valorPago || 0;
      const saldo = Math.max(0, (order.valor || 0) - pago);

      item.orders.push(order);
      item.totalValor += order.valor || 0;
      item.totalPago += pago;
      item.totalPendente += saldo;
      item.pedidosCount += q(order);

      if (order.status === 'baixado' || saldo === 0) {
        item.pedidosQuitadosCount += q(order);
      } else {
        item.pedidosAbertosCount += q(order);
      }

      if (order.vendedor) item.vendedores.add(order.vendedor);

      if (!item.lastOrderDate || order.data > item.lastOrderDate) {
        item.lastOrderDate = order.data;
      }
    });

    let list = Object.values(clientMap).map((item) => ({
      ...item,
      taxa: item.totalValor > 0 ? (item.totalPago / item.totalValor) * 100 : 0,
      vendedoresList: Array.from(item.vendedores).join(', ') || 'Nenhum',
    }));

    // Filtro por termo de busca com normalização
    if (searchClient.trim()) {
      const q = normalizeSearchString(searchClient);
      const tokens = q.split(' ').filter(Boolean);
      list = list.filter((item) => {
        const combined = `${normalizeSearchString(item.cliente)} ${normalizeSearchString(item.vendedoresList)}`;
        return tokens.every((t) => combined.includes(t));
      });
    }

    // Ordenação
    list.sort((a, b) => {
      if (sortClientBy === 'faturamento') return b.totalValor - a.totalValor;
      if (sortClientBy === 'pendencia') return b.totalPendente - a.totalPendente;
      if (sortClientBy === 'pedidos') return b.pedidosCount - a.pedidosCount;
      if (sortClientBy === 'nome') return a.cliente.localeCompare(b.cliente);
      return 0;
    });

    return list;
  }, [filteredOrders, searchClient, sortClientBy]);

  return (
    <div className="space-y-6 pb-12 animate-in fade-in duration-200">
      {/* Top Banner Exclusivo */}
      <div className="bg-gradient-to-r from-slate-900 via-indigo-950 to-slate-900 text-white rounded-3xl p-6 shadow-xl border border-indigo-900/40 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <div className="w-12 h-12 rounded-2xl bg-indigo-600/30 border border-indigo-400/30 text-indigo-300 flex items-center justify-center shrink-0">
            <BarChart3 className="w-6 h-6" />
          </div>
          <div>
            <div className="flex items-center gap-2 mb-1">
              <h2 className="text-xl font-black text-white tracking-tight">
                Métricas & Painel de Desempenho
              </h2>
              <span className="bg-indigo-500/20 text-indigo-300 border border-indigo-400/30 text-[10px] font-extrabold px-2.5 py-0.5 rounded-full flex items-center gap-1">
                <ShieldCheck className="w-3 h-3 text-indigo-400" />
                Acesso Restrito: {currentUser.name}
              </span>
            </div>
            <p className="text-xs text-slate-300 font-medium">
              Análise completa e consolidada por mês e por cliente (sem alterações nos pedidos lançados).
            </p>
          </div>
        </div>

        {/* Filtro por Vendedor no Topo */}
        <div className="flex items-center gap-2 bg-slate-800/80 p-2 rounded-2xl border border-slate-700/80">
          <Filter className="w-4 h-4 text-indigo-400 ml-1 shrink-0" />
          <span className="text-xs font-bold text-slate-300">Vendedor:</span>
          <select
            value={vendedorFilter}
            onChange={(e) => setVendedorFilter(e.target.value)}
            className="bg-slate-900 border border-slate-700 text-white text-xs font-bold rounded-xl px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-indigo-500"
          >
            <option value="todos">Todos os Vendedores</option>
            {uniqueVendedores.map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* KPI Cards Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* KPI 1: Faturamento Total */}
        <div className="bg-white rounded-2xl p-5 border border-slate-200/80 shadow-xs hover:shadow-md transition-all">
          <div className="flex items-center justify-between mb-3">
            <span className="text-xs font-extrabold text-slate-500 uppercase tracking-wider">
              Faturamento Total
            </span>
            <div className="w-9 h-9 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center font-bold">
              <DollarSign className="w-5 h-5" />
            </div>
          </div>
          <div className="text-2xl font-black text-slate-900">
            {formatCurrency(globalStats.totalValor)}
          </div>
          <div className="mt-2 text-xs text-slate-500 font-medium flex items-center gap-1">
            <FileText className="w-3.5 h-3.5 text-blue-500" />
            <span><strong>{globalStats.totalPedidos}</strong> pedidos no total</span>
          </div>
        </div>

        {/* KPI 2: Total Recebido / Quitado */}
        <div className="bg-white rounded-2xl p-5 border border-slate-200/80 shadow-xs hover:shadow-md transition-all">
          <div className="flex items-center justify-between mb-3">
            <span className="text-xs font-extrabold text-slate-500 uppercase tracking-wider">
              Total Recebido
            </span>
            <div className="w-9 h-9 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center font-bold">
              <CheckCircle2 className="w-5 h-5" />
            </div>
          </div>
          <div className="text-2xl font-black text-emerald-700">
            {formatCurrency(globalStats.totalPago)}
          </div>
          <div className="mt-2 text-xs text-slate-500 font-medium flex items-center gap-1">
            <TrendingUp className="w-3.5 h-3.5 text-emerald-600" />
            <span><strong>{globalStats.taxaQuitacao.toFixed(1)}%</strong> quitado ({globalStats.pedidosQuitados} pedidos)</span>
          </div>
        </div>

        {/* KPI 3: Saldo Pendente */}
        <div className="bg-white rounded-2xl p-5 border border-slate-200/80 shadow-xs hover:shadow-md transition-all">
          <div className="flex items-center justify-between mb-3">
            <span className="text-xs font-extrabold text-slate-500 uppercase tracking-wider">
              Saldo Pendente
            </span>
            <div className="w-9 h-9 rounded-xl bg-amber-50 text-amber-600 flex items-center justify-center font-bold">
              <Clock className="w-5 h-5" />
            </div>
          </div>
          <div className="text-2xl font-black text-amber-700">
            {formatCurrency(globalStats.totalPendente)}
          </div>
          <div className="mt-2 text-xs text-slate-500 font-medium flex items-center gap-1">
            <AlertCircle className="w-3.5 h-3.5 text-amber-600" />
            <span><strong>{globalStats.pedidosAbertos}</strong> pedidos em aberto</span>
          </div>
        </div>

        {/* KPI 4: Ticket Médio */}
        <div className="bg-white rounded-2xl p-5 border border-slate-200/80 shadow-xs hover:shadow-md transition-all">
          <div className="flex items-center justify-between mb-3">
            <span className="text-xs font-extrabold text-slate-500 uppercase tracking-wider">
              Ticket Médio
            </span>
            <div className="w-9 h-9 rounded-xl bg-purple-50 text-purple-600 flex items-center justify-center font-bold">
              <Award className="w-5 h-5" />
            </div>
          </div>
          <div className="text-2xl font-black text-purple-900">
            {formatCurrency(globalStats.ticketMedio)}
          </div>
          <div className="mt-2 text-xs text-slate-500 font-medium flex items-center gap-1">
            <PieChart className="w-3.5 h-3.5 text-purple-600" />
            <span>Média por pedido lançado</span>
          </div>
        </div>
      </div>

      {/* Selector de Sub-Visão: Por Mês x Por Cliente */}
      <div className="bg-white p-2 rounded-2xl border border-slate-200 shadow-xs flex items-center gap-2">
        <button
          onClick={() => setSubTab('mes')}
          className={`flex-1 py-3 px-4 rounded-xl text-xs font-extrabold transition-all flex items-center justify-center gap-2 ${
            subTab === 'mes'
              ? 'bg-indigo-600 text-white shadow-md shadow-indigo-600/20'
              : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          <Calendar className="w-4 h-4" />
          <span>Métricas por Mês ({monthlyMetrics.length})</span>
        </button>

        <button
          onClick={() => setSubTab('cliente')}
          className={`flex-1 py-3 px-4 rounded-xl text-xs font-extrabold transition-all flex items-center justify-center gap-2 ${
            subTab === 'cliente'
              ? 'bg-indigo-600 text-white shadow-md shadow-indigo-600/20'
              : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          <Users className="w-4 h-4" />
          <span>Métricas por Cliente ({customerMetrics.length})</span>
        </button>
      </div>

      {/* CONTEÚDO 1: MÉRTRICAS POR MÊS */}
      {subTab === 'mes' && (
        <div className="space-y-4">
          <div className="bg-white rounded-3xl border border-slate-200 shadow-sm overflow-hidden">
            <div className="p-5 border-b border-slate-100 bg-slate-50/50 flex items-center justify-between">
              <div>
                <h3 className="font-extrabold text-slate-900 text-base flex items-center gap-2">
                  <Calendar className="w-5 h-5 text-indigo-600" />
                  Evolução e Consolidado Mensal
                </h3>
                <p className="text-xs text-slate-500 font-medium">
                  Resumo de faturamento, recebimentos e pendências agrupado por mês de lançamento
                </p>
              </div>
            </div>

            {monthlyMetrics.length === 0 ? (
              <div className="p-12 text-center text-slate-500 text-xs font-medium">
                Nenhum pedido encontrado para gerar métricas mensais.
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {monthlyMetrics.map((item) => {
                  const isExpanded = expandedMonth === item.key;
                  return (
                    <div key={item.key} className="transition-colors hover:bg-slate-50/60">
                      <div
                        onClick={() => setExpandedMonth(isExpanded ? null : item.key)}
                        className="p-5 cursor-pointer flex flex-wrap items-center justify-between gap-4"
                      >
                        {/* Month Info */}
                        <div className="flex items-center gap-3 min-w-[200px]">
                          <div className="w-10 h-10 rounded-2xl bg-indigo-50 border border-indigo-100 text-indigo-700 font-black text-sm flex items-center justify-center shrink-0">
                            {item.key.split('-')[1]}
                          </div>
                          <div>
                            <h4 className="font-extrabold text-slate-900 text-base">
                              {item.label}
                            </h4>
                            <span className="text-xs text-slate-500 font-bold">
                              {item.pedidosCount} {item.pedidosCount === 1 ? 'pedido' : 'pedidos'} • {item.pedidosQuitadosCount} quitado(s)
                            </span>
                          </div>
                        </div>

                        {/* Values Grid */}
                        <div className="flex flex-wrap items-center gap-6 text-xs">
                          <div>
                            <span className="text-[10px] text-slate-400 font-bold uppercase block">
                              Total Lançado
                            </span>
                            <span className="font-black text-slate-900 text-sm">
                              {formatCurrency(item.totalValor)}
                            </span>
                          </div>

                          <div>
                            <span className="text-[10px] text-slate-400 font-bold uppercase block">
                              Recebido
                            </span>
                            <span className="font-black text-emerald-600 text-sm">
                              {formatCurrency(item.totalPago)}
                            </span>
                          </div>

                          <div>
                            <span className="text-[10px] text-slate-400 font-bold uppercase block">
                              Pendente
                            </span>
                            <span className="font-black text-amber-600 text-sm">
                              {formatCurrency(item.totalPendente)}
                            </span>
                          </div>

                          {/* Progress bar % */}
                          <div className="min-w-[120px]">
                            <div className="flex justify-between items-center text-[10px] font-bold text-slate-600 mb-1">
                              <span>Quitação</span>
                              <span>{item.taxa.toFixed(0)}%</span>
                            </div>
                            <div className="w-full bg-slate-100 h-2 rounded-full overflow-hidden">
                              <div
                                className={`h-full rounded-full ${
                                  item.taxa >= 80
                                    ? 'bg-emerald-500'
                                    : item.taxa >= 50
                                    ? 'bg-amber-500'
                                    : 'bg-rose-500'
                                }`}
                                style={{ width: `${Math.min(100, item.taxa)}%` }}
                              />
                            </div>
                          </div>

                          <button className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg bg-slate-100">
                            {isExpanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                          </button>
                        </div>
                      </div>

                      {/* Expansão com detalhes do Mês */}
                      {isExpanded && (
                        <div className="p-5 bg-slate-50 border-t border-slate-100 space-y-4 animate-in fade-in duration-150">
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            <div className="bg-white p-3.5 rounded-2xl border border-slate-200 text-xs">
                              <span className="text-slate-400 font-bold uppercase block text-[10px] mb-1">
                                Maior Cliente do Mês
                              </span>
                              <span className="font-extrabold text-slate-800 text-sm block">
                                {item.topCliente}
                              </span>
                            </div>

                            <div className="bg-white p-3.5 rounded-2xl border border-slate-200 text-xs">
                              <span className="text-slate-400 font-bold uppercase block text-[10px] mb-1">
                                Principal Vendedor no Mês
                              </span>
                              <span className="font-extrabold text-slate-800 text-sm block">
                                {item.topVendedor}
                              </span>
                            </div>
                          </div>

                          {/* Lista de pedidos do mês */}
                          <div>
                            <span className="text-xs font-bold text-slate-700 block mb-2">
                              Pedidos do Mês de {item.label}:
                            </span>
                            <div className="bg-white rounded-2xl border border-slate-200 divide-y divide-slate-100 overflow-hidden">
                              {item.orders.map((ord) => {
                                const currentPaid = ord.valorPago || 0;
                                const saldo = Math.max(0, ord.valor - currentPaid);
                                return (
                                  <div key={ord.id} className="p-3 flex items-center justify-between text-xs hover:bg-slate-50">
                                    <div className="flex items-center gap-2">
                                      <span className="font-mono font-bold text-slate-600 bg-slate-100 px-2 py-0.5 rounded">
                                        {ord.arquivado ? `Arquivado (${q(ord)} ${q(ord) === 1 ? 'pedido' : 'pedidos'})` : ord.id}
                                      </span>
                                      <span className="font-bold text-slate-800">{ord.marca}</span>
                                      <span className="text-slate-400 hidden sm:inline">• Vendedor: {ord.vendedor}</span>
                                    </div>
                                    <div className="flex items-center gap-3">
                                      <span className="font-extrabold text-slate-900">
                                        {formatCurrency(ord.valor)}
                                      </span>
                                      {saldo > 0 ? (
                                        <span className="text-[10px] font-extrabold bg-amber-100 text-amber-800 px-2 py-0.5 rounded-full">
                                          Pendente: {formatCurrency(saldo)}
                                        </span>
                                      ) : (
                                        <span className="text-[10px] font-extrabold bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-full">
                                          Quitado
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* CONTEÚDO 2: MÉTRICAS POR CLIENTE */}
      {subTab === 'cliente' && (
        <div className="space-y-4">
          <div className="bg-white rounded-3xl border border-slate-200 shadow-sm p-5 space-y-4">
            {/* Header & Controls */}
            <div className="flex flex-wrap items-center justify-between gap-4 pb-3 border-b border-slate-100">
              <div>
                <h3 className="font-extrabold text-slate-900 text-base flex items-center gap-2">
                  <Users className="w-5 h-5 text-indigo-600" />
                  Métricas por Cliente / Marca
                </h3>
                <p className="text-xs text-slate-500 font-medium">
                  Análise individual de volume de vendas, adimplência e saldo por cliente
                </p>
              </div>

              {/* Controles de Busca e Ordenação */}
              <div className="flex flex-wrap items-center gap-3 w-full sm:w-auto">
                <div className="relative flex-1 sm:w-64">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-3" />
                  <input
                    type="text"
                    placeholder="Buscar cliente..."
                    value={searchClient}
                    onChange={(e) => setSearchClient(e.target.value)}
                    className="w-full pl-9 pr-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-medium text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:bg-white"
                  />
                </div>

                <div className="flex items-center gap-1.5 bg-slate-50 border border-slate-200 px-3 py-1.5 rounded-xl text-xs font-bold text-slate-600">
                  <span className="text-[10px] text-slate-400 uppercase">Ordenar:</span>
                  <select
                    value={sortClientBy}
                    onChange={(e: any) => setSortClientBy(e.target.value)}
                    className="bg-transparent font-bold text-slate-800 focus:outline-none cursor-pointer text-xs"
                  >
                    <option value="faturamento">Maior Faturamento</option>
                    <option value="pendencia">Maior Pendência</option>
                    <option value="pedidos">Mais Pedidos</option>
                    <option value="nome">Nome (A - Z)</option>
                  </select>
                </div>
              </div>
            </div>

            {/* Tabela / Lista de Clientes */}
            {customerMetrics.length === 0 ? (
              <div className="p-12 text-center text-slate-500 text-xs font-medium">
                Nenhum cliente encontrado com os critérios de busca.
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {customerMetrics.map((item) => {
                  const isExpanded = expandedClient === item.cliente;
                  return (
                    <div key={item.cliente} className="transition-colors hover:bg-slate-50/60">
                      <div
                        onClick={() => setExpandedClient(isExpanded ? null : item.cliente)}
                        className="p-4 cursor-pointer flex flex-wrap items-center justify-between gap-4"
                      >
                        {/* Client Info */}
                        <div className="flex items-center gap-3 min-w-[220px]">
                          <div className="w-10 h-10 rounded-2xl bg-indigo-50 border border-indigo-100 text-indigo-700 font-black text-sm flex items-center justify-center shrink-0 uppercase">
                            {item.cliente.substring(0, 2)}
                          </div>
                          <div>
                            <h4 className="font-extrabold text-slate-900 text-base">
                              {item.cliente}
                            </h4>
                            <span className="text-xs text-slate-500 font-bold">
                              {item.pedidosCount} {item.pedidosCount === 1 ? 'pedido' : 'pedidos'} • Vendedor: {item.vendedoresList}
                            </span>
                          </div>
                        </div>

                        {/* Values Grid */}
                        <div className="flex flex-wrap items-center gap-6 text-xs">
                          <div>
                            <span className="text-[10px] text-slate-400 font-bold uppercase block">
                              Total Pedidos
                            </span>
                            <span className="font-black text-slate-900 text-sm">
                              {formatCurrency(item.totalValor)}
                            </span>
                          </div>

                          <div>
                            <span className="text-[10px] text-slate-400 font-bold uppercase block">
                              Total Pago
                            </span>
                            <span className="font-black text-emerald-600 text-sm">
                              {formatCurrency(item.totalPago)}
                            </span>
                          </div>

                          <div>
                            <span className="text-[10px] text-slate-400 font-bold uppercase block">
                              Saldo Pendente
                            </span>
                            <span
                              className={`font-black text-sm ${
                                item.totalPendente > 0 ? 'text-amber-600' : 'text-slate-400'
                              }`}
                            >
                              {formatCurrency(item.totalPendente)}
                            </span>
                          </div>

                          {/* Progress Bar */}
                          <div className="min-w-[120px]">
                            <div className="flex justify-between items-center text-[10px] font-bold text-slate-600 mb-1">
                              <span>Adimplência</span>
                              <span>{item.taxa.toFixed(0)}%</span>
                            </div>
                            <div className="w-full bg-slate-100 h-2 rounded-full overflow-hidden">
                              <div
                                className={`h-full rounded-full ${
                                  item.taxa >= 80
                                    ? 'bg-emerald-500'
                                    : item.taxa >= 50
                                    ? 'bg-amber-500'
                                    : 'bg-rose-500'
                                }`}
                                style={{ width: `${Math.min(100, item.taxa)}%` }}
                              />
                            </div>
                          </div>

                          <button className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg bg-slate-100">
                            {isExpanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                          </button>
                        </div>
                      </div>

                      {/* Client Orders Detail Expand */}
                      {isExpanded && (
                        <div className="p-5 bg-slate-50 border-t border-slate-100 space-y-3 animate-in fade-in duration-150">
                          <div className="flex items-center justify-between">
                            <span className="text-xs font-bold text-slate-700">
                              Histórico de Pedidos de {item.cliente}:
                            </span>
                            <span className="text-xs font-semibold text-slate-500">
                              Último pedido em: {item.lastOrderDate ? formatDateBR(item.lastOrderDate) : '-'}
                            </span>
                          </div>

                          <div className="bg-white rounded-2xl border border-slate-200 divide-y divide-slate-100 overflow-hidden">
                            {item.orders.map((ord) => {
                              const currentPaid = ord.valorPago || 0;
                              const saldo = Math.max(0, ord.valor - currentPaid);
                              return (
                                <div key={ord.id} className="p-3 flex items-center justify-between text-xs hover:bg-slate-50">
                                  <div className="flex items-center gap-2">
                                    <span className="font-mono font-bold text-slate-600 bg-slate-100 px-2 py-0.5 rounded">
                                      {ord.arquivado ? `Arquivado (${q(ord)} ${q(ord) === 1 ? 'pedido' : 'pedidos'})` : ord.id}
                                    </span>
                                    <span className="text-slate-500 font-medium">
                                      Data: {formatDateBR(ord.data)}
                                    </span>
                                    <span className="text-slate-400 hidden sm:inline">• Vendedor: {ord.vendedor}</span>
                                  </div>
                                  <div className="flex items-center gap-3">
                                    <span className="font-extrabold text-slate-900">
                                      {formatCurrency(ord.valor)}
                                    </span>
                                    {saldo > 0 ? (
                                      <span className="text-[10px] font-extrabold bg-amber-100 text-amber-800 px-2 py-0.5 rounded-full">
                                        Pendente: {formatCurrency(saldo)}
                                      </span>
                                    ) : (
                                      <span className="text-[10px] font-extrabold bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-full">
                                        Quitado
                                      </span>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
