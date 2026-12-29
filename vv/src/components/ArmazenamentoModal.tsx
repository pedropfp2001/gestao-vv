import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, Loader2, RefreshCw } from 'lucide-react';

interface Grupo { id: string; nome: string; docs: number; bytes: number; medido: boolean }
interface Dados {
  medidoEm: string | null; grupos: Grupo[]; totalBytes: number; limiteBytes: number; percentual: number;
  leiturasAoLigar: number; limiteLeiturasDia: number; arquivaveis: { pedidos: number; bytes: number; dias: number };
}

const fmtBytes = (n: number) => {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1).replace('.', ',')} MB`;
  return `${(n / 1024 ** 3).toFixed(2).replace('.', ',')} GB`;
};
const fmt = (n: number) => n.toLocaleString('pt-BR');
const quando = (iso: string | null) => {
  if (!iso) return '';
  const d = new Date(iso);
  return `${d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })} ${d.toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' })}`;
};

export const ArmazenamentoModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const [d, setD] = useState<Dados | null>(null);
  const [erro, setErro] = useState('');
  const [medindo, setMedindo] = useState(false);

  const chamar = useCallback(async (medir: boolean) => {
    try {
      if (medir) setMedindo(true);
      const r = await fetch(medir ? '/api/armazenamento/medir' : '/api/armazenamento', { method: medir ? 'POST' : 'GET', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: medir ? '{}' : undefined });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j?.error || 'Não foi possível carregar.');
      setD(j); setErro('');
    } catch (e: any) { setErro(e?.message || 'Não foi possível carregar.'); }
    finally { setMedindo(false); }
  }, []);
  useEffect(() => { void chamar(false); }, [chamar]);

  const pct = d ? d.percentual : 0;
  const cor = pct >= 80 ? 'bg-red-500' : pct >= 50 ? 'bg-amber-500' : 'bg-emerald-500';
  const reinicios = d && d.leiturasAoLigar > 0 ? Math.floor(d.limiteLeiturasDia / d.leiturasAoLigar) : 0;
  const leiturasAlto = d ? d.leiturasAoLigar > d.limiteLeiturasDia * 0.4 : false;
  const frase = !d ? '' : pct >= 80 ? 'Atenção: o espaço está acabando. Vale arquivar pedidos antigos e me avisar.'
    : pct >= 50 ? 'Já passou da metade do espaço grátis. Dá para continuar, mas fique de olho.'
    : `Tudo tranquilo: usa só ${pct < 1 ? 'menos de 1%' : pct.toFixed(1).replace('.', ',') + '%'} do espaço grátis.`;

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm" onClick={onClose}>
      <div className="bg-white w-full max-w-2xl max-h-[92vh] rounded-3xl shadow-2xl flex flex-col overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between p-5 border-b border-slate-100">
          <div>
            <h3 className="text-base font-black text-slate-900">Espaço do banco de dados</h3>
            <p className="text-xs text-slate-500 mt-0.5">Quanto do plano grátis do Firebase (1 GB) o sistema está usando. É uma estimativa: o Google conta um pouco mais por causa dos índices.</p>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 cursor-pointer" aria-label="Fechar"><X className="w-5 h-5 text-slate-500" /></button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {!d && !erro && <p className="text-sm text-slate-500 flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" /> Carregando…</p>}
          {erro && <p className="text-sm font-bold text-red-700">{erro}</p>}
          {d && (
            <>
              <div>
                <div className="flex items-baseline justify-between mb-1.5">
                  <span className="text-sm font-black text-slate-900">{d.medidoEm ? '' : 'Pelo menos '}{fmtBytes(d.totalBytes)} <span className="font-bold text-slate-500">de 1 GB</span></span>
                  <span className="text-xs font-bold text-slate-600">{pct < 0.1 ? '< 0,1' : pct.toFixed(1).replace('.', ',')}%</span>
                </div>
                <div className="h-3 rounded-full bg-slate-200 overflow-hidden"><div className={`h-full ${cor} transition-all`} style={{ width: `${Math.max(1, Math.min(100, pct))}%` }} /></div>
                <p className={`text-sm font-bold rounded-xl px-4 py-3 mt-3 ${pct >= 80 ? 'bg-red-50 text-red-800' : pct >= 50 ? 'bg-amber-50 text-amber-900' : 'bg-emerald-50 text-emerald-900'}`}>{frase}</p>
                {!d.medidoEm && <p className="text-xs text-amber-800 font-bold mt-2">As fotos e os PDFs ainda não foram medidos. Toque em "Medir agora" para incluir.</p>}
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead><tr className="text-left text-slate-500 border-b border-slate-200"><th className="py-1.5 pr-2 font-bold">O que ocupa espaço</th><th className="py-1.5 px-2 font-bold text-right">Documentos</th><th className="py-1.5 pl-2 font-bold text-right">Tamanho</th></tr></thead>
                  <tbody className="tabular-nums">
                    {[...d.grupos].sort((a, b) => b.bytes - a.bytes).map((g) => (
                      <tr key={g.id} className="border-b border-slate-100">
                        <td className="py-1.5 pr-2 font-bold text-slate-800">{g.nome}</td>
                        <td className="py-1.5 px-2 text-right">{g.medido ? fmt(g.docs) : '—'}</td>
                        <td className="py-1.5 pl-2 text-right">{g.medido ? fmtBytes(g.bytes) : 'não medido'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className={`rounded-xl border p-3 text-xs space-y-1 ${leiturasAlto ? 'border-amber-300 bg-amber-50 text-amber-900' : 'border-slate-200 text-slate-700'}`}>
                <p className="font-black text-slate-900">Leituras do banco ao ligar o servidor</p>
                <p>Cada vez que o servidor liga (atualização do sistema, ou depois de dormir), ele lê <b>{fmt(d.leiturasAoLigar)}</b> documentos. O plano grátis permite <b>{fmt(d.limiteLeiturasDia)}</b> leituras por dia, ou seja, uns <b>{fmt(reinicios)}</b> {reinicios === 1 ? 'reinício' : 'reinícios'} por dia, fora o uso normal.</p>
                {leiturasAlto && <p className="font-bold">Esse número está ficando alto. Arquivar pedidos baixados antigos (abaixo) reduz.</p>}
              </div>

              <div className="rounded-xl border border-slate-200 p-3 text-xs text-slate-700 space-y-1">
                <p className="font-black text-slate-900">Como liberar espaço</p>
                {d.arquivaveis.pedidos > 0
                  ? <p><b>{fmt(d.arquivaveis.pedidos)}</b> pedidos baixados há mais de {d.arquivaveis.dias} dias (cerca de {fmtBytes(d.arquivaveis.bytes)}) podem ser arquivados: menu <b>Backup → 3. Arquivar baixados antigos</b>. O arquivo é baixado antes.</p>
                  : <p>Nenhum pedido baixado há mais de {d.arquivaveis.dias} dias para arquivar agora.</p>}
                <p>As fotos e os PDFs saem do banco na baixa (uma cópia fica 15 dias só para o "Desfazer baixa"). Itens apagados somem da Lixeira em 30 dias, e notificações com mais de 45 dias são apagadas sozinhas.</p>
              </div>
            </>
          )}
        </div>

        <div className="flex items-center justify-between gap-3 p-4 border-t border-slate-100">
          <span className="text-[11px] text-slate-500">{d?.medidoEm ? `Fotos e PDFs medidos em ${quando(d.medidoEm)}` : ''}</span>
          <button disabled={medindo} onClick={() => chamar(true)} className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-xs font-bold flex items-center gap-2 cursor-pointer">
            {medindo ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />} {medindo ? 'Medindo…' : 'Medir agora'}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};
