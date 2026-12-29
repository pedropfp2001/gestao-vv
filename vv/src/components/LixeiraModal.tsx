import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { X, Loader2, Trash2, RotateCcw, Image as ImageIcon, FileText, Search } from 'lucide-react';

interface Item {
  id: string; tipo: 'pedido' | 'boleto'; refId: string; titulo: string; marca?: string; valor?: number;
  deletedAt: string; deletedBy: string; expiraEm: string; diasRestantes: number; temFoto: boolean; temPdf: boolean;
}

const quando = (iso: string) => {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return `${d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })} ${d.toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' })}`;
};

export const LixeiraModal: React.FC<{ onClose: () => void; onChanged: () => void }> = ({ onClose, onChanged }) => {
  const [itens, setItens] = useState<Item[] | null>(null);
  const [erro, setErro] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; texto: string } | null>(null);
  const [busca, setBusca] = useState('');
  const [filtro, setFiltro] = useState<'todos' | 'boleto' | 'pedido'>('todos');
  const [ocupado, setOcupado] = useState<string | null>(null);

  const carregar = useCallback(async () => {
    try {
      const r = await fetch('/api/lixeira', { cache: 'no-store' });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j?.error || 'Não foi possível carregar a lixeira.');
      setItens(j);
      setErro('');
    } catch (e: any) { setErro(e?.message || 'Não foi possível carregar a lixeira.'); }
  }, []);
  useEffect(() => { void carregar(); }, [carregar]);

  const restaurar = async (it: Item) => {
    setOcupado(it.id); setMsg(null);
    try {
      const r = await fetch(`/api/lixeira/${encodeURIComponent(it.id)}/restaurar`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j?.error || 'Não foi possível restaurar.');
      setMsg({ ok: true, texto: j.message || 'Restaurado.' });
      onChanged();
      await carregar();
    } catch (e: any) { setMsg({ ok: false, texto: e?.message || 'Não foi possível restaurar.' }); }
    finally { setOcupado(null); }
  };

  const apagar = async (it: Item) => {
    if (!window.confirm(`Apagar de vez "${it.titulo}"?\n\nDepois disso não dá mais para restaurar.`)) return;
    setOcupado(it.id); setMsg(null);
    try {
      const r = await fetch(`/api/lixeira/${encodeURIComponent(it.id)}`, { method: 'DELETE' });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j?.error || 'Não foi possível apagar.');
      setMsg({ ok: true, texto: 'Apagado de vez.' });
      await carregar();
    } catch (e: any) { setMsg({ ok: false, texto: e?.message || 'Não foi possível apagar.' }); }
    finally { setOcupado(null); }
  };

  const lista = useMemo(() => {
    const q = busca.trim().toLowerCase();
    return (itens || []).filter((i) => (filtro === 'todos' || i.tipo === filtro) && (!q || `${i.titulo} ${i.deletedBy}`.toLowerCase().includes(q)));
  }, [itens, busca, filtro]);

  const chip = (id: typeof filtro, nome: string) => (
    <button key={id} onClick={() => setFiltro(id)} className={`px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer ${filtro === id ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}`}>{nome}</button>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm" onClick={onClose}>
      <div className="bg-white w-full max-w-2xl max-h-[90vh] rounded-3xl shadow-2xl flex flex-col overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between p-5 border-b border-slate-100">
          <div>
            <h3 className="text-base font-black text-slate-900 flex items-center gap-2"><Trash2 className="w-4 h-4 text-slate-500" /> Lixeira</h3>
            <p className="text-xs text-slate-500 mt-0.5">Boletos e pedidos excluídos ficam aqui por 30 dias. Restaurar traz tudo de volta, com fotos e PDFs.</p>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 cursor-pointer" aria-label="Fechar"><X className="w-5 h-5 text-slate-500" /></button>
        </div>

        <div className="px-5 pt-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            {chip('todos', 'Todos')}{chip('boleto', 'Boletos')}{chip('pedido', 'Pedidos')}
            <div className="relative ml-auto w-full sm:w-56">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input value={busca} onChange={(e) => setBusca(e.target.value)} placeholder="Buscar marca ou quem apagou" className="w-full pl-8 pr-2 py-1.5 rounded-lg border border-slate-200 text-xs font-semibold bg-white" />
            </div>
          </div>
          {msg && <p className={`text-xs font-bold rounded-lg px-3 py-2 ${msg.ok ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-800'}`}>{msg.texto}</p>}
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-2">
          {!itens && !erro && <p className="text-sm text-slate-500 flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" /> Carregando…</p>}
          {erro && <p className="text-sm font-bold text-red-700">{erro}</p>}
          {itens && lista.length === 0 && <p className="text-sm text-slate-500 text-center py-8">{itens.length === 0 ? 'A lixeira está vazia.' : 'Nada encontrado com esse filtro.'}</p>}
          {lista.map((it) => (
            <div key={it.id} className="rounded-xl border border-slate-200 p-3 flex flex-wrap items-center gap-x-3 gap-y-2">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className={`px-1.5 py-0.5 rounded text-[10px] font-black uppercase ${it.tipo === 'boleto' ? 'bg-violet-100 text-violet-800' : 'bg-blue-100 text-blue-800'}`}>{it.tipo === 'boleto' ? 'Boleto' : 'Pedido'}</span>
                  <span className="text-sm font-black text-slate-900 truncate">{it.titulo}</span>
                  {it.temFoto && <span className="text-[10px] font-bold text-slate-500 flex items-center gap-0.5"><ImageIcon className="w-3 h-3" /> foto</span>}
                  {it.temPdf && <span className="text-[10px] font-bold text-slate-500 flex items-center gap-0.5"><FileText className="w-3 h-3" /> PDFs</span>}
                </div>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Apagado por <b className="text-slate-700">{it.deletedBy}</b> em {quando(it.deletedAt)} ·{' '}
                  <span className={it.diasRestantes <= 3 ? 'font-bold text-red-700' : ''}>some em {it.diasRestantes} {it.diasRestantes === 1 ? 'dia' : 'dias'}</span>
                </p>
              </div>
              <div className="flex gap-2">
                <button disabled={!!ocupado} onClick={() => restaurar(it)} className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer">
                  {ocupado === it.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RotateCcw className="w-3.5 h-3.5" />} Restaurar
                </button>
                <button disabled={!!ocupado} onClick={() => apagar(it)} className="px-3 py-1.5 rounded-lg bg-white border border-red-200 hover:bg-red-50 disabled:opacity-50 text-red-700 text-xs font-bold cursor-pointer">Apagar de vez</button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
