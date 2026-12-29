import zlib from 'node:zlib';
import express, { Request, Response, NextFunction, RequestHandler } from 'express';
import path from 'node:path';
import fs from 'node:fs';
import type { Order, OverdueBoleto, AppNotification } from '../src/types';
import { dentroDaJanela, mergePrefetchConfig } from './state';
import { Store, StoreQuotaError, WriteOp } from './store';
import { State, UserDoc } from './state';
import { makeGeminiExtractor, makeGeminiItemsExtractor, ExtractError, Extractor, ItemsExtractor, UsoIA, OrigemIA } from './extract';
import {
  DEFAULT_PINS, hashPin, verifyPin, signSession, readSession, parseCookies, setSessionCookie,
  clearSessionCookie, COOKIE_NAME, requireGestao, LoginLimiter,
} from './auth';
import {
  VALID_SELLERS, isGestao, normalizeBrandName, resolveSellerForBrand, computeDiasAtraso, cleanUndefined, uid,
} from './helpers';

const MAX_IMAGE_CHARS = 420_000; // ~300 KB de imagem em base64
const MAX_PDF_CHARS = 4_000_000; // ~3 MB por PDF
const PDF_CHUNK = 700_000;
const ARCHIVE_DAYS = 90;

export interface AppOptions {
  sessionSecret: string;
  secureCookies?: boolean;
  staticDir?: string;
  extractor?: Extractor | null; // IA opcional (padrão: Gemini se GEMINI_API_KEY existir)
  prefetchGapMs?: number; // pausa entre leituras da pré-leitura (testes usam 0)
  lerAoCriar?: boolean; // lê as mercadorias da foto logo que o pedido é lançado (em segundo plano)
  itemsExtractor?: ItemsExtractor | null; // leitura dos itens (mercadorias) para o extrato
}

const wrap = (fn: (req: Request, res: Response) => Promise<any> | any): RequestHandler => (req, res, next) => {
  Promise.resolve(fn(req, res)).catch(next);
};

const isDataImage = (s: any) => typeof s === 'string' && /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(s);
const isDataPdf = (s: any) => typeof s === 'string' && /^data:application\/pdf;base64,/i.test(s);

export function createApp(store: Store, opts: AppOptions) {
  const state = new State(store);
  const app = express();
  const limiter = new LoginLimiter();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
  });
  app.use(express.json({ limit: '50mb' }));

  /* ---------------------- util ---------------------- */
  const orderView = (o: Order): Order => {
    const out: any = { ...o };
    if (o.imageUrl) out.imageUrl = `/api/orders/${o.id}/image?v=${encodeURIComponent((o as any).imageUpdatedAt || '')}`;
    else out.imageUrl = '';
    return out;
  };
  const boletoView = (b: OverdueBoleto): OverdueBoleto => ({
    ...b,
    diasEmAtraso: computeDiasAtraso(b.data, b.situacao, b.dataBaixa),
  });
  const canSeeOrder = (user: string, o: Order) => isGestao(user) || o.vendedor === user;
  const canSeeBoleto = (user: string, b: OverdueBoleto) => isGestao(user) || b.vendedor === user;
  const sellerOk = (v: any) => VALID_SELLERS.find((s) => s.toLowerCase() === String(v || '').toLowerCase());

  const newOrderId = () => {
    for (let i = 0; i < 50; i++) {
      const id = `PED-${Math.floor(1000 + Math.random() * 9000)}`;
      if (!state.orders.has(id)) return id;
    }
    return `PED-${Date.now()}`;
  };

  /** Identificador do cliente (navegador) para o mesmo lançamento nunca ser gravado duas vezes. */
  const cleanClientId = (v: any): string | null => {
    const t = String(v ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60);
    return t.length >= 6 ? t : null;
  };
  /** Pedidos iguais em andamento esperam o primeiro terminar (evita gravar em dobro por cliques/reenvios simultâneos). */
  const inflight = new Map<string, Promise<any>>();
  const once = async <T,>(key: string, fn: () => Promise<T>): Promise<T> => {
    const running = inflight.get(key);
    if (running) return running as Promise<T>;
    const p = fn().finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  };

  /** Grava primeiro na nuvem; só depois atualiza a cópia em memória. */
  async function commit(ops: WriteOp[]) {
    await store.batch(ops);
    for (const op of ops) {
      if (op.col === 'orders') op.type === 'set' ? state.orders.set(op.id, op.data) : state.orders.delete(op.id);
      else if (op.col === 'boletos') op.type === 'set' ? state.boletos.set(op.id, op.data) : state.boletos.delete(op.id);
      else if (op.col === 'ledger' && op.type === 'set') state.ledger.set(op.id, op.data);
      else if (op.col === 'notifications') op.type === 'set' ? state.notifications.set(op.id, op.data) : state.notifications.delete(op.id);
      else if (op.col === 'lixeira') op.type === 'set' ? state.trash.set(op.id, op.data) : state.trash.delete(op.id);
      else if (op.col === 'metricas') op.type === 'set' ? state.metricas.set(op.id, op.data) : state.metricas.delete(op.id);
    }
    state.touch();
  }
  async function saveBrandMap() {
    await store.set('settings', 'brandSellers', { map: state.brandMap, updatedAt: new Date().toISOString() });
  }

  /** Fotos */
  const imgOp = (id: string, dataUrl: string, ts: string): WriteOp => ({
    type: 'set', col: 'orderImages', id, data: { orderId: id, data: dataUrl, updatedAt: ts },
  });
  const imgDelOp = (id: string): WriteOp => ({ type: 'delete', col: 'orderImages', id });

  /** PDFs de boletos em pedaços */
  const pdfKey = (id: string, kind: 'nf' | 'boleto') => `${id}__${kind}`;
  function pdfOps(id: string, kind: 'nf' | 'boleto', dataUrl: string): WriteOp[] {
    const n = Math.ceil(dataUrl.length / PDF_CHUNK);
    const ops: WriteOp[] = [];
    for (let i = 0; i < n; i++) {
      ops.push({
        type: 'set', col: 'boletoPdfs', id: `${pdfKey(id, kind)}__${i}`,
        data: { key: pdfKey(id, kind), boletoId: id, kind, i, n, chunk: dataUrl.slice(i * PDF_CHUNK, (i + 1) * PDF_CHUNK) },
      });
    }
    return ops;
  }
  async function pdfDeleteOps(id: string, kind?: 'nf' | 'boleto'): Promise<WriteOp[]> {
    const kinds = kind ? [kind] : (['nf', 'boleto'] as const);
    const ops: WriteOp[] = [];
    for (const k of kinds) {
      const docs = await store.queryWhere('boletoPdfs', 'key', pdfKey(id, k));
      for (const d of docs) ops.push({ type: 'delete', col: 'boletoPdfs', id: `${pdfKey(id, k)}__${d.i}` });
    }
    return ops;
  }

  /* ---------------------- lixeira e arquivos guardados após a baixa ---------------------- */
  const TRASH_DAYS = 30; // pedido/boleto excluído fica 30 dias para ser restaurado
  const HOLD_DAYS = 15;  // foto/PDFs de quem foi baixado ficam 15 dias, para o "Desfazer baixa" devolvê-los
  const inDays = (n: number) => new Date(Date.now() + n * 86400000).toISOString();
  const brl = (v: any) => `R$ ${(Number(v) || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const trashFileId = (t: string, kind: string, i?: number) => (kind === 'foto' ? `${t}__foto` : `${t}__${kind}__${i}`);
  const metaOp = (m: any): WriteOp => ({ type: 'set', col: 'lixeira', id: m.id, data: cleanUndefined({ ...m }) });
  const metaDelOp = (id: string): WriteOp => ({ type: 'delete', col: 'lixeira', id });
  const trashFileDeleteOps = async (t: string): Promise<WriteOp[]> =>
    (await store.queryWhere('trashFiles', 'trashId', t)).map((d: any) => ({ type: 'delete', col: 'trashFiles', id: trashFileId(t, d.kind, d.i) }) as WriteOp);
  const photoCopyOps = async (orderId: string, t: string): Promise<WriteOp[]> => {
    const doc = await store.get('orderImages', orderId);
    return doc?.data ? [{ type: 'set', col: 'trashFiles', id: trashFileId(t, 'foto'), data: { trashId: t, kind: 'foto', data: doc.data, updatedAt: doc.updatedAt || '' } }] : [];
  };
  const pdfCopyOps = async (boletoId: string, t: string) => {
    const ops: WriteOp[] = [];
    const kinds: string[] = [];
    for (const k of ['nf', 'boleto'] as const) {
      const docs = await store.queryWhere('boletoPdfs', 'key', pdfKey(boletoId, k));
      if (!docs.length) continue;
      kinds.push(k);
      for (const d of docs) ops.push({ type: 'set', col: 'trashFiles', id: trashFileId(t, k, d.i), data: { trashId: t, kind: k, i: d.i, n: d.n, chunk: d.chunk } });
    }
    return { ops, kinds };
  };
  /** Pedido excluído: guarda o cadastro e a foto na lixeira (as operações já incluem a cópia; quem chama apaga o original). */
  async function trashOrderOps(cur: any, by: string): Promise<WriteOp[]> {
    const t = `del-ped-${cur.id}-${Date.now()}`;
    const foto = await photoCopyOps(cur.id, t);
    return [metaOp({ id: t, tipo: 'pedido', refId: cur.id, titulo: `${cur.marca} · ${brl(cur.valor)}`, marca: cur.marca, valor: cur.valor, deletedAt: new Date().toISOString(), deletedBy: by, expiraEm: inDays(TRASH_DAYS), dados: cur, foto: foto.length > 0 }), ...foto];
  }
  async function trashBoletoOps(cur: any, by: string): Promise<WriteOp[]> {
    const t = `del-bol-${cur.id}-${Date.now()}`;
    const { ops, kinds } = await pdfCopyOps(cur.id, t);
    return [metaOp({ id: t, tipo: 'boleto', refId: cur.id, titulo: `${cur.marca} · boleto ${cur.indexNum ? '#' + cur.indexNum + ' · ' : ''}${brl(cur.valor)}`, marca: cur.marca, valor: cur.valor, deletedAt: new Date().toISOString(), deletedBy: by, expiraEm: inDays(TRASH_DAYS), dados: cur, pdfs: kinds }), ...ops];
  }
  /** Baixa total: guarda a foto por 15 dias (o "Desfazer baixa" devolve). */
  async function holdPhotoOps(orderId: string, by: string): Promise<WriteOp[]> {
    const t = `bx-${orderId}`;
    const foto = await photoCopyOps(orderId, t);
    if (!foto.length) return [];
    return [metaOp({ id: t, tipo: 'foto_baixa', refId: orderId, deletedAt: new Date().toISOString(), deletedBy: by, expiraEm: inDays(HOLD_DAYS), foto: true }), ...foto];
  }
  async function restoreHeldPhoto(orderId: string): Promise<{ ops: WriteOp[]; imageUrl?: string; at?: string }> {
    const t = `bx-${orderId}`;
    if (!state.trash.has(t)) return { ops: [] };
    const f = await store.get('trashFiles', trashFileId(t, 'foto'));
    const limpar = [metaDelOp(t), { type: 'delete', col: 'trashFiles', id: trashFileId(t, 'foto') } as WriteOp];
    if (!f?.data) return { ops: limpar };
    const at = new Date().toISOString();
    return { ops: [imgOp(orderId, f.data, at), ...limpar], imageUrl: `/api/orders/${orderId}/image`, at };
  }
  async function holdPdfOps(b: any, by: string): Promise<WriteOp[]> {
    const t = `bxb-${b.id}`;
    const { ops, kinds } = await pdfCopyOps(b.id, t);
    if (!kinds.length) return [];
    return [metaOp({ id: t, tipo: 'pdf_baixa', refId: b.id, deletedAt: new Date().toISOString(), deletedBy: by, expiraEm: inDays(HOLD_DAYS), pdfs: kinds, nomes: { nf: b.pdfNFName, boleto: b.pdfBoletoName } }), ...ops];
  }
  /** Recria as partes do PDF em 'boletoPdfs' a partir dos arquivos guardados em 'trashFiles'. */
  async function restorePdfOps(boletoId: string, t: string): Promise<WriteOp[]> {
    const docs = (await store.queryWhere('trashFiles', 'trashId', t)).filter((d: any) => d.kind === 'nf' || d.kind === 'boleto');
    return docs.map((d: any) => ({ type: 'set', col: 'boletoPdfs', id: `${pdfKey(boletoId, d.kind)}__${d.i}`, data: { key: pdfKey(boletoId, d.kind), boletoId, kind: d.kind, i: d.i, n: d.n, chunk: d.chunk } }) as WriteOp);
  }
  let lastPurge = 0;
  let purging: Promise<void> | null = null;
  /** Esvazia o que venceu na lixeira e apaga notificações com mais de 45 dias (no máximo 1 vez por hora). */
  async function purgeLixeira(force = false) {
    if (purging) return purging;
    if (!force && Date.now() - lastPurge < 3600_000) return;
    lastPurge = Date.now();
    purging = (async () => {
      const agora = Date.now();
      for (const m of [...state.trash.values()].filter((x) => new Date(x.expiraEm).getTime() < agora)) {
        try { await commit([...(await trashFileDeleteOps(m.id)), metaDelOp(m.id)]); } catch { /* tenta na próxima */ }
      }
      const velhas = [...state.notifications.values()].filter((n) => agora - (new Date(n.createdAt).getTime() || agora) > 45 * 86400000).slice(0, 400);
      if (velhas.length) { try { await commit(velhas.map((n) => ({ type: 'delete', col: 'notifications', id: n.id }) as WriteOp)); } catch { /* idem */ } }
    })().finally(() => { purging = null; });
    return purging;
  }

  const notify = (n: Partial<AppNotification> & { senderName: string; targetUser: any; cliente: string }): AppNotification => {
    const full: AppNotification = {
      id: uid('notif'), message: '', createdAt: new Date().toISOString(), read: false, type: 'alert', ...n,
    } as AppNotification;
    return full;
  };

  /* ---------------------- sessão ---------------------- */
  app.use((req, _res, next) => {
    const tok = parseCookies(req.headers.cookie)[COOKIE_NAME];
    const s = readSession(opts.sessionSecret, tok);
    if (s) {
      const u = state.users.get(s.n);
      if (u && u.pinVersion === s.v) req.user = s.n;
    }
    next();
  });

  app.get('/api/status', (_req, res) => {
    res.json({ ok: true, ready: state.ready, store: store.status() });
  });

  app.use('/api', (req, res, next) => {
    if (req.path === '/status') return next();
    if (!state.ready) return res.status(503).json({ error: 'Servidor iniciando, tente novamente em instantes.' });
    next();
  });

  /* ---------------------- autenticação ---------------------- */
  app.get('/api/auth/users', (_req, res) => {
    res.json(VALID_SELLERS.map((name) => ({ name, role: state.users.get(name)?.role || 'vendedor' })));
  });
  app.get('/api/auth/me', (req, res) => {
    if (!req.user) return res.status(401).json({ error: 'Não autenticado.' });
    res.json({ name: req.user, role: state.users.get(req.user)?.role, gestao: isGestao(req.user) });
  });
  app.post('/api/auth/login', wrap(async (req, res) => {
    const name = sellerOk(req.body?.name);
    const password = String(req.body?.password ?? '');
    const key = `${req.ip}|${name}`;
    if (limiter.blocked(key)) return res.status(429).json({ error: 'Muitas tentativas. Aguarde alguns minutos.' });
    const u = name ? state.users.get(name) : undefined;
    if (!u || !verifyPin(password, u.salt, u.hash)) {
      limiter.fail(key);
      return res.status(401).json({ error: 'Senha incorreta.' });
    }
    limiter.ok(key);
    setSessionCookie(res, signSession(opts.sessionSecret, u.name, u.pinVersion), !!opts.secureCookies);
    res.json({ name: u.name, role: u.role, gestao: isGestao(u.name) });
  }));
  app.post('/api/auth/logout', (_req, res) => { clearSessionCookie(res); res.json({ success: true }); });

  const needAuth: RequestHandler = (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Faça login para continuar.' });
    next();
  };
  app.use('/api', (req, res, next) => (req.path.startsWith('/auth/') || req.path === '/status' ? next() : needAuth(req, res, next)));

  app.post('/api/auth/change-password', wrap(async (req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    const u = state.users.get(req.user!)!;
    if (!verifyPin(String(currentPassword ?? ''), u.salt, u.hash)) return res.status(400).json({ error: 'Senha atual incorreta.' });
    const np = String(newPassword ?? '');
    if (np.length < 4 || np.length > 32) return res.status(400).json({ error: 'A nova senha deve ter de 4 a 32 caracteres.' });
    const { salt, hash } = hashPin(np);
    const updated: UserDoc = { ...u, salt, hash, pinVersion: u.pinVersion + 1, updatedAt: new Date().toISOString() };
    await store.set('users', u.name, updated);
    state.users.set(u.name, updated);
    setSessionCookie(res, signSession(opts.sessionSecret, u.name, updated.pinVersion), !!opts.secureCookies);
    res.json({ success: true });
  }));
  app.post('/api/auth/reset-password', wrap(async (req, res) => {
    if (req.user !== 'Pedro') return res.status(403).json({ error: 'Somente Pedro pode restaurar senhas.' });
    const name = sellerOk(req.body?.name);
    const u = name ? state.users.get(name) : undefined;
    if (!u) return res.status(404).json({ error: 'Usuário não encontrado.' });
    const { salt, hash } = hashPin(DEFAULT_PINS[u.name]);
    const updated: UserDoc = { ...u, salt, hash, pinVersion: u.pinVersion + 1, updatedAt: new Date().toISOString() };
    await store.set('users', u.name, updated);
    state.users.set(u.name, updated);
    if (u.name === req.user) setSessionCookie(res, signSession(opts.sessionSecret, u.name, updated.pinVersion), !!opts.secureCookies);
    res.json({ success: true, message: `Senha de ${u.name} restaurada para a padrão.` });
  }));

  /* ---------------------- pedidos ---------------------- */
  app.get('/api/orders', (req, res) => {
    res.setHeader('X-Dataset-Timestamp', state.version);
    res.setHeader('X-Store-Status', store.status().quotaExhausted ? 'quota' : 'ok');
    res.setHeader('Cache-Control', 'private, no-cache');
    if (isGestao(req.user!)) void ensureDailyBackup(); // 1º acesso da gestão no dia dispara o backup (o site pode estar dormindo)
    res.json(state.ordersList().filter((o) => canSeeOrder(req.user!, o)).map(orderView));
  });
  app.get('/api/dataset/info', (req, res) => {
    res.json({
      datasetTimestamp: state.version,
      ordersCount: state.ordersList().filter((o) => canSeeOrder(req.user!, o)).length,
      boletosCount: state.boletosList().filter((b) => canSeeBoleto(req.user!, b)).length,
      brandSellerMapCount: Object.keys(state.brandMap).length,
      store: store.status(),
    });
  });

  /* ---------- medidor de uso da IA (só para o gráfico do Pedro; nunca atrapalha a leitura) ---------- */
  const diaSP = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  let salvarUsoTimer: NodeJS.Timeout | null = null;
  const registrarUso = (u: UsoIA) => {
    const dia = diaSP();
    const d = (state.aiUso[dia] ||= {});
    const o = (d[u.origem] ||= { chamadas: 0, ok: 0, f429: 0, f503: 0, fOutros: 0, tokensIn: 0, tokensOut: 0 });
    o.chamadas++;
    if (u.status === 200) { o.ok++; o.tokensIn += u.tokensIn; o.tokensOut += u.tokensOut; }
    else if (u.status === 429) o.f429++;
    else if (u.status === 503) o.f503++;
    else o.fOutros++;
    if (salvarUsoTimer) return;
    salvarUsoTimer = setTimeout(async () => {
      salvarUsoTimer = null;
      try {
        const dias = Object.keys(state.aiUso).sort().slice(-60); // guarda só os últimos 60 dias
        const mant: any = {}; dias.forEach((k) => { mant[k] = state.aiUso[k]; });
        state.aiUso = mant;
        await store.set('settings', 'aiUsage', { dias: mant, updatedAt: new Date().toISOString() });
      } catch { /* o gráfico é só informativo */ }
    }, 3000);
    salvarUsoTimer.unref?.();
  };
  const extractor = opts.extractor !== undefined ? opts.extractor : makeGeminiExtractor(process.env, fetch, registrarUso);
  app.get('/api/extract-order/status', requireGestao, (_req, res) => res.json({ enabled: !!extractor }));
  const itemsExtractor = opts.itemsExtractor !== undefined ? opts.itemsExtractor : makeGeminiItemsExtractor(process.env, fetch, registrarUso);
  app.get('/api/extract-items/status', (_req, res) => res.json({ enabled: !!itemsExtractor }));
  // Lê as mercadorias da foto de UM pedido em aberto e guarda no pedido (só quando o extrato precisa; não muda mais nada).
  app.post('/api/orders/:id/itens', wrap(async (req, res) => {
    const cur: any = state.orders.get(req.params.id);
    if (!cur || !canSeeOrder(req.user!, cur)) return res.status(404).json({ error: 'Pedido não encontrado.' });
    if (Array.isArray(cur.itens) && cur.itens.length && !req.body?.force) return res.json({ itens: cur.itens, bilhete: cur.bilhete, vencimento: cur.vencimento, cached: true });
    if (cur.status === 'baixado') return res.status(409).json({ error: 'Pedido já baixado.' });
    if (!itemsExtractor) return res.status(503).json({ error: 'Leitura por IA não está ativada (falta GEMINI_API_KEY).' });
    try {
      const out = await lerItens(cur);
      if (!out) return res.status(422).json({ error: 'Pedido sem foto.' });
      res.json({ itens: out.itens, bilhete: out.bilhete, vencimento: out.vencimento });
    } catch (e: any) {
      if (e instanceof ExtractError) return res.status(e.status).json({ error: e.message });
      throw e;
    }
  }));

  /** Lê a foto de um pedido e guarda os itens nele (usado pelo botão do extrato e pela pré-leitura). null = sem foto. */
  async function lerItens(cur: any, origem: OrigemIA = 'relatorio') {
    const doc = await store.get('orderImages', cur.id);
    if (!doc?.data || !isDataImage(doc.data)) return null;
    const out = await once(`itens-${cur.id}`, () => itemsExtractor!(doc.data, origem));
    const fresh: any = state.orders.get(cur.id) || cur;
    const now = new Date().toISOString();
    const upd = cleanUndefined({ ...fresh, itens: out.itens, bilhete: out.bilhete, vencimento: out.vencimento, itensLidosEm: now, updatedAt: now });
    await commit([{ type: 'set', col: 'orders', id: cur.id, data: upd }]);
    return out;
  }

  /* ---------- pré-leitura: deixa os itens prontos antes de você pedir o relatório ---------- */
  const PREFETCH_PER_RUN = Number(process.env.PREFETCH_PER_RUN || 25);
  const PREFETCH_GAP_MS = opts.prefetchGapMs ?? 4000; // pausa entre leituras: respeita o limite por minuto do Gemini
  const prefetchFail = new Map<string, number>();    // pedido -> quando falhou (não insiste por 6h)
  const prefetchInfo: any = { rodando: false, ultimaExecucao: null as string | null, lidosNaUltima: 0, motivo: '', fila: 0, feitos: 0 };
  const prefetchAlvo = () => {
    const abertos = state.ordersList().filter((o: any) => o.status === 'em_aberto' && !(o.valorPago && o.valorPago >= o.valor));
    const porMarca = new Map<string, number>();
    abertos.forEach((o: any) => { const k = normalizeBrandName(o.marca || '').toUpperCase(); porMarca.set(k, (porMarca.get(k) || 0) + 1); });
    const lista = new Set((state.reportBrands?.brands || []).map((b: string) => normalizeBrandName(b).toUpperCase()));
    return abertos.filter((o: any) => {
      const k = normalizeBrandName(o.marca || '').toUpperCase();
      return lista.has(k) || (porMarca.get(k) || 0) >= 3;
    });
  };
  const jaLido = (o: any) => Array.isArray(o.itens) && o.itens.length > 0;
  const prefetchPendentes = () => prefetchAlvo().filter((o: any) => !jaLido(o));
  const hojeSP = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  const usoHoje = () => {
    if (state.prefetchUso.dia !== hojeSP()) state.prefetchUso = { dia: hojeSP(), usados: 0, esgotado: false };
    return state.prefetchUso;
  };
  const salvarUso = async () => { try { await store.set('settings', 'prefetchUso', { ...state.prefetchUso }); } catch { /* o contador em memória continua valendo */ } };
  // Lê a foto logo depois do lançamento (fila de uma por vez, em segundo plano), para o pedido já estar lido na hora de enviar.
  // Respeita o teto do dia e para quando o Gemini avisa que o limite acabou; qualquer falha é ignorada (o relatório lê na hora, como antes).
  let filaLeitura: Promise<void> = Promise.resolve();
  const lerAposLancar = (id: string) => {
    if (!opts.lerAoCriar || !itemsExtractor) return;
    filaLeitura = filaLeitura.then(async () => {
      const uso = usoHoje();
      if (uso.esgotado || uso.usados >= state.prefetchConfig.limiteDia) return;
      const o: any = state.orders.get(id);
      if (!o || o.status !== 'em_aberto' || jaLido(o) || !o.imageUrl) return;
      try {
        const r = await lerItens(o, 'ao_lancar');
        if (r) { uso.usados++; await salvarUso(); }
      } catch (e: any) {
        uso.usados++;
        if (e instanceof ExtractError && e.status === 429) uso.esgotado = true;
        await salvarUso();
      }
    }).catch(() => { /* nunca derruba o servidor */ });
  };
  async function runPrefetch(): Promise<typeof prefetchInfo> {
    if (!itemsExtractor || !state.ready || prefetchInfo.rodando) return prefetchInfo;
    const uso = usoHoje();
    const teto = state.prefetchConfig.limiteDia;
    prefetchInfo.rodando = true; prefetchInfo.lidosNaUltima = 0; prefetchInfo.motivo = ''; prefetchInfo.fila = 0; prefetchInfo.feitos = 0;
    try {
      if (uso.esgotado) { prefetchInfo.motivo = 'O Gemini avisou que o limite do dia acabou. A pré-leitura volta amanhã.'; return prefetchInfo; }
      if (uso.usados >= teto) { prefetchInfo.motivo = `Teto de ${teto} leituras do dia atingido. O resto do limite fica para o lançamento por IA.`; return prefetchInfo; }
      const agora = Date.now();
      const fila = prefetchPendentes().filter((o: any) => agora - (prefetchFail.get(o.id) || 0) > 6 * 3600 * 1000).slice(0, Math.min(PREFETCH_PER_RUN, teto - uso.usados));
      prefetchInfo.fila = fila.length;
      for (const o of fila) {
        try {
          const r = await lerItens(o, 'preleitura');
          if (r) { prefetchInfo.lidosNaUltima++; uso.usados++; } else prefetchFail.set(o.id, Date.now()); // sem foto: não gasta chamada
        } catch (e: any) {
          prefetchFail.set(o.id, Date.now()); uso.usados++;
          if (e instanceof ExtractError && e.status === 429) { uso.esgotado = true; prefetchInfo.motivo = e.message; break; } // limite acabou: para até amanhã
          if (e instanceof ExtractError && (e.status === 403 || e.status === 400)) { prefetchInfo.motivo = e.message; break; } // chave com problema
        }
        prefetchInfo.feitos++;
        if (uso.usados >= teto) break;
        if (PREFETCH_GAP_MS) await new Promise((r) => setTimeout(r, PREFETCH_GAP_MS));
      }
      await salvarUso();
    } finally { prefetchInfo.rodando = false; prefetchInfo.ultimaExecucao = new Date().toISOString(); }
    return prefetchInfo;
  }
  app.get('/api/prefetch/status', requireGestao, (_req, res) => {
    const alvo = itemsExtractor ? prefetchAlvo() : [];
    const pendentes = alvo.filter((o: any) => !jaLido(o)).length;
    res.json({
      ativo: !!itemsExtractor, total: alvo.length, lidos: alvo.length - pendentes, pendentes, ...prefetchInfo,
      chaveSeparada: !!process.env.GEMINI_ITEMS_API_KEY, usoHoje: usoHoje().usados, limiteDia: state.prefetchConfig.limiteDia, esgotado: usoHoje().esgotado,
      naJanela: dentroDaJanela(state.prefetchConfig), config: state.prefetchConfig, agora: new Date().toISOString(),
    });
  });
  // Gráfico de uso da IA: só o Pedro.
  app.get('/api/ai-usage', requireGestao, (req, res) => {
    if (String(req.user) !== 'Pedro') return res.status(403).json({ error: 'Só o Pedro vê o uso da IA.' });
    const dias: any[] = [];
    for (let i = 29; i >= 0; i--) {
      const k = new Date(Date.now() - i * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
      dias.push({ dia: k, origens: state.aiUso[k] || {} });
    }
    const uso = usoHoje();
    res.json({ dias, hoje: diaSP(), limiteDia: state.prefetchConfig.limiteDia, contadorHoje: uso.usados, esgotado: uso.esgotado, chaveSeparada: !!process.env.GEMINI_ITEMS_API_KEY });
  });

  app.put('/api/prefetch/config', requireGestao, wrap(async (req, res) => {
    const cfg = mergePrefetchConfig(req.body);
    await store.set('settings', 'prefetchConfig', { ...cfg, updatedAt: new Date().toISOString(), updatedBy: String(req.user) });
    state.prefetchConfig = cfg;
    res.json(cfg);
  }));
  app.post('/api/prefetch/run', requireGestao, wrap(async (_req, res) => {
    if (!itemsExtractor) return res.status(503).json({ error: 'Leitura por IA não está ativada (falta GEMINI_API_KEY).' });
    void runPrefetch(); // roda em segundo plano
    res.json({ iniciado: true, pendentes: prefetchPendentes().length });
  }));
  /** Conferência: a gestão corrige os itens lidos pela IA e o sistema guarda a versão conferida. */
  app.put('/api/orders/:id/itens', requireGestao, wrap(async (req, res) => {
    const cur: any = state.orders.get(req.params.id);
    if (!cur) return res.status(404).json({ error: 'Pedido não encontrado.' });
    if (cur.status === 'baixado') return res.status(409).json({ error: 'Pedido já baixado.' });
    const raw = req.body?.itens;
    if (!Array.isArray(raw) || raw.length > 200) return res.status(400).json({ error: 'Lista de itens inválida.' });
    const num = (v: any) => { const n = Number(v); return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : NaN; };
    const itens: any[] = [];
    for (const r of raw) {
      const mercadoria = String(r?.mercadoria ?? '').trim().slice(0, 120);
      if (!mercadoria) continue;
      const quantidade = num(r?.quantidade), preco = num(r?.preco);
      let total = num(r?.total);
      if (Number.isNaN(quantidade) || Number.isNaN(preco) || quantidade < 0 || preco < 0) return res.status(400).json({ error: `Quantidade ou preço inválido em "${mercadoria}".` });
      if (Number.isNaN(total)) total = Math.round(quantidade * preco * 100) / 100;
      itens.push(cleanUndefined({ codigo: r?.codigo ? String(r.codigo).slice(0, 30) : undefined, mercadoria, un: r?.un ? String(r.un).slice(0, 8) : undefined, quantidade, preco, total }));
    }
    const now = new Date().toISOString();
    const upd = cleanUndefined({
      ...cur, itens, bilhete: req.body?.bilhete ? String(req.body.bilhete).slice(0, 30) : cur.bilhete,
      itensLidosEm: cur.itensLidosEm || now, itensConferidosEm: now, itensConferidosPor: String(req.user), updatedAt: now,
    });
    await commit([{ type: 'set', col: 'orders', id: cur.id, data: upd }]);
    res.json({ itens, bilhete: upd.bilhete, conferido: true });
  }));
  app.post('/api/extract-order', requireGestao, wrap(async (req, res) => {
    if (!extractor) return res.status(503).json({ error: 'Leitura por IA não está ativada (falta GEMINI_API_KEY). Preencha manualmente.' });
    const { imageBase64 } = req.body || {};
    if (!isDataImage(imageBase64) || imageBase64.length > MAX_IMAGE_CHARS * 4) return res.status(400).json({ error: 'Imagem inválida ou muito grande.' });
    try {
      const out = await extractor(imageBase64, Object.keys(state.brandMap));
      res.json(out);
    } catch (e: any) {
      if (e instanceof ExtractError) return res.status(e.status).json({ error: e.message });
      throw e;
    }
  }));

  app.post('/api/orders', requireGestao, wrap(async (req, res) => {
    const { marca, data, valor, vendedor, imageUrl } = req.body || {};
    if (!marca || !data || valor === undefined || valor === null || isNaN(Number(valor))) {
      return res.status(400).json({ error: 'Dados do pedido incompletos.' });
    }
    if (imageUrl && !isDataImage(imageUrl)) return res.status(400).json({ error: 'Foto inválida (envie JPEG ou PNG).' });
    if (imageUrl && imageUrl.length > MAX_IMAGE_CHARS) return res.status(413).json({ error: 'Foto muito grande. Reduza a imagem e tente de novo.' });
    const cid = cleanClientId(req.body?.clientId);
    const fixedId = cid ? `PED-${cid}` : null;
    const result = await once(fixedId || `rnd-${Math.random()}`, async () => {
      if (fixedId && state.orders.has(fixedId)) return { order: state.orders.get(fixedId) as any, created: false };
      const cleanMarca = normalizeBrandName(marca);
      const seller = sellerOk(vendedor) || resolveSellerForBrand(cleanMarca, state.brandMap, state.ordersList(), 'Ricardo').seller;
      const now = new Date().toISOString();
      const id = fixedId || newOrderId();
      const order: any = {
        id, marca: cleanMarca, data, valor: Number(valor), vendedor: seller, imageUrl: imageUrl ? `/api/orders/${id}/image` : '',
        status: 'em_aberto', createdAt: now, updatedAt: now,
      };
      if (imageUrl) order.imageUpdatedAt = now;
      const ops: WriteOp[] = [{ type: 'set', col: 'orders', id, data: order }];
      if (imageUrl) ops.push(imgOp(id, imageUrl, now));
      await commit(ops);
      if (cleanMarca && state.brandMap[cleanMarca] !== seller) {
        state.brandMap[cleanMarca] = seller;
        await saveBrandMap();
      }
      return { order, created: true };
    });
    res.status(result.created ? 201 : 200).json(orderView(result.order));
    if (result.created) lerAposLancar(result.order.id);
  }));

  const settleOne = (cur: any, opts2: { amount?: number; tipo?: string; por: string; obs?: string; lote?: boolean }) => {
    const paid = Number(cur.valorPago) || 0;
    const saldo = Math.max(0, cur.valor - paid);
    const now = new Date().toISOString();
    let amount = saldo;
    const parcial = !opts2.lote && (opts2.tipo === 'parcial' || (opts2.amount !== undefined && Number(opts2.amount) < saldo));
    if (parcial && opts2.amount !== undefined && Number(opts2.amount) > 0) amount = Math.min(Number(opts2.amount), saldo);
    const newPaid = Math.min(cur.valor, paid + amount);
    const total = newPaid >= cur.valor;
    const item = {
      id: uid('bx'), data: now, dataHora: now, valor: amount, baixadoPor: opts2.por,
      observacao: opts2.obs || (opts2.lote ? 'Baixa em lote realizada.' : parcial ? 'Baixa parcial' : 'Baixa total'),
      tipo: (total ? 'total' : 'parcial') as 'total' | 'parcial',
    };
    const updated: any = {
      ...cur, valorPago: newPaid, historicoBaixas: [...(cur.historicoBaixas || []), item],
      status: total ? 'baixado' : 'em_aberto',
      dataBaixa: total ? now : cur.dataBaixa, baixadoPor: total ? opts2.por : cur.baixadoPor,
      observacaoBaixa: opts2.obs || cur.observacaoBaixa || (parcial ? 'Baixa parcial realizada.' : 'Baixa realizada.'),
      updatedAt: now,
    };
    if (total) { updated.imageUrl = ''; delete updated.imageUpdatedAt; }
    cleanUndefined(updated);
    const ledger = {
      id: uid(opts2.lote ? 'bx-lote' : 'bx-rec'), orderId: cur.id, tipo: opts2.lote ? 'lote' : total ? 'total' : 'parcial',
      marca: cur.marca, vendedor: cur.vendedor, valorOriginal: cur.valor, valorBaixa: amount,
      valorRestante: Math.max(0, cur.valor - newPaid), dataHora: now, baixadoPor: opts2.por,
      observacao: item.observacao,
    };
    return { updated, ledger, total };
  };

  app.post('/api/orders/baixa-lote', requireGestao, wrap(async (req, res) => {
    const { orderIds, observacaoBaixa } = req.body || {};
    if (!Array.isArray(orderIds) || !orderIds.length) return res.status(400).json({ error: 'Nenhum pedido selecionado para baixa.' });
    const ops: WriteOp[] = [];
    const updatedOrders: Order[] = [];
    for (const id of orderIds) {
      const cur = state.orders.get(id);
      if (!cur || cur.status === 'baixado') continue;
      const r = settleOne(cur, { por: req.user!, obs: observacaoBaixa, lote: true });
      ops.push({ type: 'set', col: 'orders', id, data: r.updated }, { type: 'set', col: 'ledger', id: r.ledger.id, data: r.ledger }, ...(await holdPhotoOps(id, req.user!)), imgDelOp(id));
      updatedOrders.push(r.updated);
    }
    await commit(ops);
    res.json({
      message: `${updatedOrders.length} pedido(s) baixado(s) com sucesso.`,
      updatedOrders: updatedOrders.map(orderView),
      allOrders: state.ordersList().map(orderView),
    });
  }));

  app.post('/api/orders/archive', requireGestao, wrap(async (req, res) => {
    const { ids, confirm } = req.body || {};
    if (confirm !== true) return res.status(400).json({ error: 'Confirmação explícita necessária.' });
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'Nenhum pedido informado.' });
    const limit = Date.now() - ARCHIVE_DAYS * 86400000;
    const ops: WriteOp[] = [];
    // antes de apagar, soma cada pedido no resumo do mês dele (a aba Métricas continua completa para sempre)
    const resumo = new Map<string, any>();
    const r2 = (n: number) => Math.round(n * 100) / 100;
    for (const id of ids) {
      const o: any = state.orders.get(id);
      if (!o || o.status !== 'baixado' || !o.dataBaixa || new Date(o.dataBaixa).getTime() > limit) continue;
      const mes = /^\d{4}-\d{2}/.test(String(o.data || '')) ? String(o.data).slice(0, 7) : String(o.createdAt || new Date().toISOString()).slice(0, 7);
      const doc = resumo.get(mes) || JSON.parse(JSON.stringify(state.metricas.get(mes) || { mes, marcas: [] }));
      const nome = String(o.marca || 'SEM MARCA');
      let linha = doc.marcas.find((m: any) => m.marca === nome);
      if (!linha) { linha = { marca: nome, vendedor: o.vendedor || '', pedidos: 0, valor: 0, pago: 0 }; doc.marcas.push(linha); }
      linha.pedidos++; linha.valor = r2(linha.valor + (Number(o.valor) || 0)); linha.pago = r2(linha.pago + (Number(o.valorPago) || 0));
      if (!linha.vendedor && o.vendedor) linha.vendedor = o.vendedor;
      resumo.set(mes, doc);
      ops.push({ type: 'delete', col: 'orders', id }, imgDelOp(id));
    }
    const archived = ops.filter((o) => o.col === 'orders').length;
    if (archived) await commit([...[...resumo.values()].map((d) => ({ type: 'set', col: 'metricas', id: d.mes, data: d }) as WriteOp), ...ops]);
    res.json({ success: true, archived, ignored: ids.length - archived });
  }));

  app.post('/api/orders/:id/baixa', requireGestao, wrap(async (req, res) => {
    const cur = state.orders.get(req.params.id);
    if (!cur) return res.status(404).json({ error: 'Pedido não encontrado.' });
    if (cur.status === 'baixado') return res.status(409).json({ error: 'Pedido já está baixado.' });
    const { observacaoBaixa, valorBaixa, tipo } = req.body || {};
    const r = settleOne(cur, { amount: valorBaixa, tipo, por: req.user!, obs: observacaoBaixa });
    const ops: WriteOp[] = [{ type: 'set', col: 'orders', id: cur.id, data: r.updated }, { type: 'set', col: 'ledger', id: r.ledger.id, data: r.ledger }];
    if (r.total) ops.push(...(await holdPhotoOps(cur.id, req.user!)), imgDelOp(cur.id));
    await commit(ops);
    res.json(orderView(r.updated));
  }));

  app.post('/api/orders/:id/estorno', requireGestao, wrap(async (req, res) => {
    const cur: any = state.orders.get(req.params.id);
    if (!cur) return res.status(404).json({ error: 'Pedido não encontrado.' });
    const { motivo } = req.body || {};
    const now = new Date().toISOString();
    const valorEst = cur.valorPago || cur.valor;
    const log = {
      id: uid('est'), data: now, dataHora: now, valor: -valorEst, baixadoPor: req.user,
      observacao: `[ESTORNO] ${motivo || 'Baixa desfeita/reaberta'}`, tipo: 'parcial' as const,
    };
    const updated: any = {
      ...cur, status: 'em_aberto', valorPago: 0, historicoBaixas: [...(cur.historicoBaixas || []), log],
      observacaoBaixa: `Estornado por ${req.user} em ${new Date().toLocaleDateString('pt-BR')}: ${motivo || 'Reaberto'}`,
      updatedAt: now,
    };
    delete updated.dataBaixa; delete updated.baixadoPor;
    const ledger = {
      id: uid('est-rec'), orderId: cur.id, tipo: 'estorno', marca: cur.marca, vendedor: cur.vendedor, valorOriginal: cur.valor,
      valorBaixa: -valorEst, valorRestante: cur.valor, dataHora: now, baixadoPor: req.user, observacao: motivo || 'Estorno de baixa realizado',
    };
    const held = await restoreHeldPhoto(cur.id); // devolve a foto, se a baixa foi há menos de 15 dias
    if (held.imageUrl) { updated.imageUrl = held.imageUrl; updated.imageUpdatedAt = held.at; }
    await commit([{ type: 'set', col: 'orders', id: cur.id, data: updated }, { type: 'set', col: 'ledger', id: ledger.id, data: ledger }, ...held.ops]);
    res.json({ success: true, fotoRecuperada: !!held.imageUrl, message: `Pedido #${cur.id} reaberto e estornado com sucesso.`, updatedOrder: orderView(updated) });
  }));

  app.get('/api/baixas/ledger', requireGestao, (_req, res) => {
    const ledger = [...state.ledger.values()].sort((a, b) => String(b.dataHora).localeCompare(String(a.dataHora)));
    res.json({ success: true, count: ledger.length, ledger });
  });

  app.put('/api/orders/:id/vendedor', requireGestao, wrap(async (req, res) => {
    const cur = state.orders.get(req.params.id);
    const v = sellerOk(req.body?.vendedor);
    if (!cur) return res.status(404).json({ error: 'Pedido não encontrado.' });
    if (!v) return res.status(400).json({ error: 'Vendedor inválido.' });
    const updated = { ...cur, vendedor: v as any, updatedAt: new Date().toISOString() };
    await commit([{ type: 'set', col: 'orders', id: cur.id, data: updated }]);
    const cm = normalizeBrandName(cur.marca);
    if (cm) { state.brandMap[cm] = v; await saveBrandMap(); }
    res.json(orderView(updated));
  }));

  app.get('/api/orders/:id/image', wrap(async (req, res) => {
    const o = state.orders.get(req.params.id);
    if (!o || !canSeeOrder(req.user!, o)) return res.status(404).send('Imagem não encontrada');
    const doc = await store.get('orderImages', o.id);
    const m = doc?.data && /^data:(image\/[a-z+]+);base64,(.*)$/is.exec(doc.data);
    if (!m) return res.status(404).send('Imagem não encontrada');
    res.setHeader('Content-Type', m[1]);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(Buffer.from(m[2], 'base64'));
  }));

  app.put('/api/orders/:id/image', requireGestao, wrap(async (req, res) => {
    const cur: any = state.orders.get(req.params.id);
    const { imageUrl } = req.body || {};
    if (!cur) return res.status(404).json({ error: 'Pedido não encontrado.' });
    if (cur.status === 'baixado') return res.status(409).json({ error: 'Pedido baixado não pode receber foto.' });
    if (!isDataImage(imageUrl)) return res.status(400).json({ error: 'Nova imagem inválida (JPEG ou PNG).' });
    if (imageUrl.length > MAX_IMAGE_CHARS) return res.status(413).json({ error: 'Foto muito grande. Reduza a imagem e tente de novo.' });
    const now = new Date().toISOString();
    const updated = { ...cur, imageUrl: `/api/orders/${cur.id}/image`, imageUpdatedAt: now, updatedAt: now };
    await commit([imgOp(cur.id, imageUrl, now), { type: 'set', col: 'orders', id: cur.id, data: updated }]);
    res.json(orderView(updated));
  }));

  app.put('/api/orders/:id', requireGestao, wrap(async (req, res) => {
    const cur: any = state.orders.get(req.params.id);
    if (!cur) return res.status(404).json({ error: 'Pedido não encontrado.' });
    const { marca, data, valor, vendedor, status, observacaoBaixa } = req.body || {};
    const now = new Date().toISOString();
    const cleanMarca = marca ? normalizeBrandName(marca) : cur.marca;
    const updated: any = {
      ...cur, marca: cleanMarca, data: data || cur.data,
      valor: valor !== undefined && valor !== null && valor !== '' ? Number(valor) : cur.valor,
      vendedor: sellerOk(vendedor) || cur.vendedor, status: status || cur.status, updatedAt: now,
    };
    const ops: WriteOp[] = [];
    if (status === 'baixado' && cur.status !== 'baixado') {
      updated.dataBaixa = now; updated.baixadoPor = req.user; updated.observacaoBaixa = observacaoBaixa || 'Baixado via edição';
      updated.valorPago = updated.valor; updated.imageUrl = ''; delete updated.imageUpdatedAt;
      ops.push(...(await holdPhotoOps(cur.id, req.user!)), imgDelOp(cur.id));
    } else if (status === 'em_aberto' && cur.status === 'baixado') {
      delete updated.dataBaixa; delete updated.baixadoPor; delete updated.observacaoBaixa; updated.valorPago = 0;
      const held = await restoreHeldPhoto(cur.id);
      if (held.imageUrl) { updated.imageUrl = held.imageUrl; updated.imageUpdatedAt = held.at; }
      ops.push(...held.ops);
    } else if (observacaoBaixa !== undefined) updated.observacaoBaixa = observacaoBaixa;
    cleanUndefined(updated);
    ops.unshift({ type: 'set', col: 'orders', id: cur.id, data: updated });
    await commit(ops);
    if (cleanMarca && sellerOk(vendedor)) { state.brandMap[cleanMarca] = sellerOk(vendedor)!; await saveBrandMap(); }
    res.json(orderView(updated));
  }));

  app.delete('/api/orders/:id', requireGestao, wrap(async (req, res) => {
    const cur = state.orders.get(req.params.id);
    if (!cur) return res.status(404).json({ error: 'Pedido não encontrado.' });
    await commit([...(await trashOrderOps(cur, req.user!)), { type: 'delete', col: 'orders', id: cur.id }, imgDelOp(cur.id)]);
    res.json({ success: true, removedOrder: orderView(cur) });
  }));

  /* ---------------------- marcas × vendedores ---------------------- */
  // Lista de marcas do relatório do envio diário: todos leem; só a gestão altera.
  app.get('/api/report-brands', (_req, res) => res.json(state.reportBrands));
  app.put('/api/report-brands', requireGestao, wrap(async (req, res) => {
    const raw = req.body?.brands;
    if (!Array.isArray(raw)) return res.status(400).json({ error: 'Envie a lista de marcas.' });
    const seen = new Set<string>();
    const brands: string[] = [];
    for (const b of raw) {
      const t = String(b ?? '').trim().slice(0, 80);
      if (!t || seen.has(t.toUpperCase())) continue;
      seen.add(t.toUpperCase());
      brands.push(t);
      if (brands.length >= 500) break;
    }
    const doc = { brands, updatedAt: new Date().toISOString(), updatedBy: String(req.user) };
    await store.set('settings', 'reportBrands', doc);
    state.reportBrands = doc;
    res.json(doc);
  }));
  app.get('/api/brand-sellers', (_req, res) => res.json(state.brandMap));
  app.post('/api/brand-sellers', requireGestao, wrap(async (req, res) => {
    const { marca } = req.body || {};
    const v = sellerOk(req.body?.vendedor);
    if (!marca || !v) return res.status(400).json({ error: 'Marca e Vendedor são obrigatórios.' });
    const cm = normalizeBrandName(marca);
    const now = new Date().toISOString();
    const ops: WriteOp[] = [];
    for (const o of state.ordersList()) {
      if (normalizeBrandName(o.marca) === cm && o.status === 'em_aberto') ops.push({ type: 'set', col: 'orders', id: o.id, data: { ...o, vendedor: v as any, updatedAt: now } });
    }
    for (const b of state.boletosList()) {
      if (normalizeBrandName(b.marca) === cm && b.situacao === 'EM ABERTO') ops.push({ type: 'set', col: 'boletos', id: b.id, data: { ...b, vendedor: v as any, updatedAt: now } });
    }
    if (ops.length) await commit(ops);
    state.brandMap[cm] = v;
    await saveBrandMap();
    res.json({ success: true, cleanMarca: cm, vendedor: v, brandSellerMap: state.brandMap });
  }));
  app.delete('/api/brand-sellers/:marca', requireGestao, wrap(async (req, res) => {
    const cm = normalizeBrandName(req.params.marca);
    if (state.brandMap[cm]) { delete state.brandMap[cm]; await saveBrandMap(); }
    res.json({ success: true, cleanMarca: cm, brandSellerMap: state.brandMap });
  }));

  /* ---------------------- notificações ---------------------- */
  const myNotifs = (user: string) =>
    [...state.notifications.values()]
      .filter((n) => n.targetUser === user || n.targetUser === 'Todos')
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, 200);
  app.get('/api/notifications', (req, res) => res.json(myNotifs(req.user!)));
  app.post('/api/notifications', wrap(async (req, res) => {
    const { senderName, targetUser, cliente, valorPendente, message, type, errorDetails, actionType, referenceId } = req.body || {};
    if (!targetUser || !cliente) return res.status(400).json({ error: 'Campos obrigatórios ausentes (targetUser, cliente).' });
    if (type !== 'sync_error' && !isGestao(req.user)) return res.status(403).json({ error: 'Sem permissão para enviar alertas.' });
    const n = notify({
      senderName: req.user!, targetUser, cliente, valorPendente: valorPendente || 0,
      message: message || `Atenção: Cobrança do cliente ${cliente}. Por favor, verificar o pagamento pendente.`,
      type: type || 'alert', errorDetails, actionType, referenceId,
    });
    void senderName;
    await commit([{ type: 'set', col: 'notifications', id: n.id, data: cleanUndefined({ ...n }) }]);
    res.status(201).json(n);
  }));
  app.post('/api/sync/report-error', wrap(async (req, res) => {
    const { record, message } = req.body || {};
    if (record || message) {
      const n = notify({
        senderName: 'Sistema', targetUser: 'Pedro', cliente: record?.cliente || 'Sistema', valorPendente: record?.valor || 0,
        message: message || `Alerta: ${record?.errorMessage || 'Falha na operação'}`, type: 'sync_error',
        actionType: record?.actionType || 'sync', referenceId: record?.referenceId, errorDetails: record?.errorMessage,
      });
      await commit([{ type: 'set', col: 'notifications', id: n.id, data: cleanUndefined({ ...n }) }]);
    }
    res.json({ success: true });
  }));
  app.put('/api/notifications/:id/read', wrap(async (req, res) => {
    const n = state.notifications.get(req.params.id);
    if (n && (n.targetUser === req.user || n.targetUser === 'Todos')) {
      const upd = { ...n, read: true };
      await commit([{ type: 'set', col: 'notifications', id: n.id, data: upd }]);
      return res.json({ success: true, notif: upd });
    }
    res.json({ success: true });
  }));
  app.post('/api/notifications/read-all', wrap(async (req, res) => {
    const ops: WriteOp[] = [];
    for (const n of myNotifs(req.user!)) if (!n.read) ops.push({ type: 'set', col: 'notifications', id: n.id, data: { ...n, read: true } });
    if (ops.length) await commit(ops);
    res.json({ success: true, notifications: myNotifs(req.user!) });
  }));

  /* ---------------------- boletos ---------------------- */
  app.get('/api/boletos', (req, res) => {
    res.setHeader('Cache-Control', 'private, no-cache');
    res.json(state.boletosList().filter((b) => canSeeBoleto(req.user!, b)).map(boletoView));
  });

  async function buildBoleto(item: any, id: string, indexNum: number, por: string) {
    const cm = normalizeBrandName(item.marca);
    const vend = sellerOk(item.vendedor) || sellerOk(state.brandMap[cm]) || 'Ricardo';
    const now = new Date().toISOString();
    const ops: WriteOp[] = [];
    const b: any = {
      id, indexNum, marca: cm, valor: Number(item.valor) || 0, data: String(item.data).trim(),
      situacao: 'EM ABERTO', vendedor: vend,
      numeroNF: item.numeroNF?.trim() || undefined, numeroBoleto: item.numeroBoleto?.trim() || undefined,
      observacao: item.observacao?.trim() || undefined, createdAt: now, updatedAt: now, cadastradoPor: por,
    };
    for (const [kind, urlField, nameField, def] of [
      ['nf', 'pdfNFUrl', 'pdfNFName', 'Nota_Fiscal.pdf'], ['boleto', 'pdfBoletoUrl', 'pdfBoletoName', 'Boleto.pdf'],
    ] as const) {
      const url = item[urlField];
      if (!url) continue;
      if (!isDataPdf(url)) throw Object.assign(new Error('Arquivo PDF inválido.'), { status: 400 });
      if (url.length > MAX_PDF_CHARS) throw Object.assign(new Error('PDF muito grande (máx. 3 MB).'), { status: 413 });
      ops.push(...pdfOps(id, kind, url));
      b[urlField] = `/api/boletos/${id}/pdf/${kind}`;
      b[nameField] = item[nameField] || def;
    }
    cleanUndefined(b);
    ops.push({ type: 'set', col: 'boletos', id, data: b });
    return { b, ops, cm, vend };
  }
  const nextBoletoIndex = () => state.boletosList().reduce((m, b) => Math.max(m, b.indexNum || 0), 0) + 1;

  app.post('/api/boletos/batch', requireGestao, wrap(async (req, res) => {
    const { boletos } = req.body || {};
    if (!Array.isArray(boletos) || !boletos.length) return res.status(400).json({ error: 'Nenhum boleto fornecido.' });
    const created: OverdueBoleto[] = [];
    const ops: WriteOp[] = [];
    let idx = nextBoletoIndex();
    for (const item of boletos) {
      if (!item.marca || item.valor === undefined || item.valor === null || !item.data) continue;
      const cid = cleanClientId(item.clientId ?? item.id);
      const id = cid ? `bol-c-${cid}` : `bol-${Date.now()}-${Math.floor(Math.random() * 1e6)}-${created.length}`;
      if (state.boletos.has(id)) { created.push(state.boletos.get(id) as any); continue; } // já gravado antes: não duplica
      const r = await buildBoleto(item, id, idx++, req.user!);
      ops.push(...r.ops); created.push(r.b); state.brandMap[r.cm] = r.vend;
    }
    if (!created.length) return res.status(400).json({ error: 'Nenhum boleto válido (marca, valor e data são obrigatórios).' });
    if (ops.length) await commit(ops);
    await saveBrandMap();
    res.status(201).json({ message: `${created.length} boleto(s) cadastrado(s) com sucesso.`, boletos: created.map(boletoView) });
  }));

  app.post('/api/boletos', requireGestao, wrap(async (req, res) => {
    const item = req.body || {};
    if (!item.marca || item.valor === undefined || item.valor === null || !item.data) {
      return res.status(400).json({ error: 'Marca, Valor e Data são obrigatórios.' });
    }
    const cid = cleanClientId(item.clientId);
    const id = cid ? `bol-c-${cid}` : `bol-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const out = await once(id, async () => {
      if (cid && state.boletos.has(id)) return { b: state.boletos.get(id) as any, created: false };
      const r = await buildBoleto(item, id, nextBoletoIndex(), req.user!);
      await commit(r.ops);
      state.brandMap[r.cm] = r.vend;
      await saveBrandMap();
      return { b: r.b, created: true };
    });
    res.status(out.created ? 201 : 200).json(boletoView(out.b));
  }));

  app.put('/api/boletos/:id', requireGestao, wrap(async (req, res) => {
    const cur: any = state.boletos.get(req.params.id);
    if (!cur) return res.status(404).json({ error: 'Boleto não encontrado.' });
    const b = req.body || {};
    const id = cur.id;
    const ops: WriteOp[] = [];
    const upd: any = { ...cur };
    for (const [kind, urlField, nameField, def] of [
      ['nf', 'pdfNFUrl', 'pdfNFName', 'Nota_Fiscal.pdf'], ['boleto', 'pdfBoletoUrl', 'pdfBoletoName', 'Boleto.pdf'],
    ] as const) {
      const url = b[urlField];
      if (url === undefined) continue;
      if (url === null || url === '') {
        ops.push(...(await pdfDeleteOps(id, kind)));
        delete upd[urlField]; delete upd[nameField];
      } else if (isDataPdf(url)) {
        if (url.length > MAX_PDF_CHARS) return res.status(413).json({ error: 'PDF muito grande (máx. 3 MB).' });
        ops.push(...(await pdfDeleteOps(id, kind)), ...pdfOps(id, kind, url));
        upd[urlField] = `/api/boletos/${id}/pdf/${kind}`;
        upd[nameField] = b[nameField] || cur[nameField] || def;
      } else if (b[nameField] !== undefined) upd[nameField] = b[nameField];
    }
    if (b.marca) upd.marca = normalizeBrandName(b.marca);
    if (b.valor !== undefined && b.valor !== null) upd.valor = Number(b.valor);
    if (b.data) upd.data = b.data;
    if (sellerOk(b.vendedor)) upd.vendedor = sellerOk(b.vendedor);
    if (b.situacao) upd.situacao = b.situacao;
    for (const f of ['numeroNF', 'numeroBoleto', 'observacao']) if (b[f] !== undefined) upd[f] = b[f];
    upd.updatedAt = new Date().toISOString();
    cleanUndefined(upd);
    ops.push({ type: 'set', col: 'boletos', id, data: upd });
    await commit(ops);
    if (b.vendedor && sellerOk(b.vendedor)) { state.brandMap[normalizeBrandName(upd.marca)] = sellerOk(b.vendedor)!; await saveBrandMap(); }
    res.json(boletoView(upd));
  }));

  app.put('/api/boletos/:id/baixa', requireGestao, wrap(async (req, res) => {
    const cur: any = state.boletos.get(req.params.id);
    if (!cur) return res.status(404).json({ error: 'Boleto não encontrado.' });
    const now = new Date().toISOString();
    const upd: any = {
      ...cur, situacao: 'PAGO', dataBaixa: now, baixadoPor: req.user, observacaoBaixa: req.body?.observacaoBaixa || 'Baixa realizada', updatedAt: now,
    };
    delete upd.pdfNFUrl; delete upd.pdfNFName; delete upd.pdfBoletoUrl; delete upd.pdfBoletoName;
    const ops = [...(await holdPdfOps(cur, req.user!)), ...(await pdfDeleteOps(cur.id)), { type: 'set', col: 'boletos', id: cur.id, data: upd } as WriteOp];
    await commit(ops);
    res.json(boletoView(upd));
  }));

  /** Boletos repetidos (mesma marca, valor, data, NF, nº do boleto, vendedor e situação). Fica o mais antigo. */
  const dupKey = (b: any) => [normalizeBrandName(b.marca || '').toUpperCase(), (Number(b.valor) || 0).toFixed(2), b.data, b.numeroNF || '', b.numeroBoleto || '', b.vendedor, b.situacao].join('|');
  const dupGroups = () => {
    const g = new Map<string, any[]>();
    for (const b of state.boletosList()) g.set(dupKey(b), [...(g.get(dupKey(b)) || []), b]);
    return [...g.values()].filter((l) => l.length > 1).map((l) => {
      const list = [...l].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || (a.indexNum || 0) - (b.indexNum || 0));
      const first = new Date(list[0].createdAt).getTime() || 0;
      const temNumero = !!(list[0].numeroNF || list[0].numeroBoleto);
      return {
        marca: list[0].marca, valor: list[0].valor, data: list[0].data, situacao: list[0].situacao, vendedor: list[0].vendedor,
        numeroNF: list[0].numeroNF || '', numeroBoleto: list[0].numeroBoleto || '',
        // cópias lançadas em sequência (ou com o mesmo nº de NF/boleto) quase certamente são repetidas por erro
        confianca: temNumero || list.slice(1).every((x) => (new Date(x.createdAt).getTime() || 0) - first < 6 * 3600 * 1000) ? 'alta' : 'baixa',
        manter: list[0].id,
        copias: list.map((x, i) => ({ id: x.id, indexNum: x.indexNum, createdAt: x.createdAt, cadastradoPor: x.cadastradoPor || '', manter: i === 0 })),
      };
    }).sort((a, b) => String(a.marca).localeCompare(String(b.marca), 'pt-BR'));
  };
  app.get('/api/boletos/duplicados', requireGestao, (_req, res) => res.json({ grupos: dupGroups() }));
  app.post('/api/boletos/duplicados/remover', requireGestao, wrap(async (req, res) => {
    const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    if (!ids.length) return res.status(400).json({ error: 'Nenhum boleto escolhido.' });
    const valid = new Set<string>();
    for (const g of dupGroups()) g.copias.forEach((c) => { if (!c.manter) valid.add(c.id); });
    const alvo = [...new Set(ids)].filter((id) => valid.has(id)); // nunca apaga a cópia que fica, nem boleto sem repetição
    const ops: WriteOp[] = [];
    for (const id of alvo) { ops.push(...(await trashBoletoOps(state.boletos.get(id) as any, req.user!)), ...(await pdfDeleteOps(id)), { type: 'delete', col: 'boletos', id }); }
    if (ops.length) await commit(ops);
    res.json({ removidos: alvo.length, ignorados: ids.length - alvo.length });
  }));
  app.delete('/api/boletos/:id', requireGestao, wrap(async (req, res) => {
    const cur = state.boletos.get(req.params.id);
    if (!cur) return res.status(404).json({ error: 'Boleto não encontrado.' });
    await commit([...(await trashBoletoOps(cur, req.user!)), ...(await pdfDeleteOps(cur.id)), { type: 'delete', col: 'boletos', id: cur.id }]);
    res.json({ success: true, message: 'Boleto removido com sucesso. Ele ficou 30 dias na Lixeira, caso precise voltar.' });
  }));

  /** Desfaz a baixa de um boleto: volta para "em aberto" e devolve os PDFs, se a baixa foi há menos de 15 dias. */
  app.post('/api/boletos/:id/reabrir', requireGestao, wrap(async (req, res) => {
    const cur: any = state.boletos.get(req.params.id);
    if (!cur) return res.status(404).json({ error: 'Boleto não encontrado.' });
    if (cur.situacao !== 'PAGO') return res.status(409).json({ error: 'Este boleto já está em aberto.' });
    const now = new Date().toISOString();
    const upd: any = { ...cur, situacao: 'EM ABERTO', updatedAt: now, reabertoPor: req.user, reabertoEm: now };
    delete upd.dataBaixa; delete upd.baixadoPor; delete upd.observacaoBaixa;
    const ops: WriteOp[] = [];
    const t = `bxb-${cur.id}`;
    const meta = state.trash.get(t);
    let pdfsRecuperados = false;
    if (meta?.pdfs?.length) {
      const back = await restorePdfOps(cur.id, t);
      if (back.length) {
        ops.push(...back);
        for (const k of meta.pdfs as string[]) {
          upd[k === 'nf' ? 'pdfNFUrl' : 'pdfBoletoUrl'] = `/api/boletos/${cur.id}/pdf/${k}`;
          upd[k === 'nf' ? 'pdfNFName' : 'pdfBoletoName'] = meta.nomes?.[k] || (k === 'nf' ? 'Nota_Fiscal.pdf' : 'Boleto.pdf');
        }
        pdfsRecuperados = true;
      }
      ops.push(...(await trashFileDeleteOps(t)), metaDelOp(t));
    }
    cleanUndefined(upd);
    await commit([{ type: 'set', col: 'boletos', id: cur.id, data: upd }, ...ops]);
    res.json({ success: true, pdfsRecuperados, boleto: boletoView(upd) });
  }));

  /* ---------------------- lixeira (tela da gestão) ---------------------- */
  const trashView = (m: any) => ({
    id: m.id, tipo: m.tipo, refId: m.refId, titulo: m.titulo, marca: m.marca, valor: m.valor,
    deletedAt: m.deletedAt, deletedBy: m.deletedBy, expiraEm: m.expiraEm,
    diasRestantes: Math.max(0, Math.ceil((new Date(m.expiraEm).getTime() - Date.now()) / 86400000)),
    temFoto: !!m.foto, temPdf: !!m.pdfs?.length,
  });
  const lixeiraItens = () => [...state.trash.values()].filter((m) => m.tipo === 'pedido' || m.tipo === 'boleto');
  app.get('/api/lixeira', requireGestao, (_req, res) => {
    void purgeLixeira();
    res.json(lixeiraItens().sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt))).map(trashView));
  });
  app.post('/api/lixeira/:id/restaurar', requireGestao, wrap(async (req, res) => {
    const m = state.trash.get(req.params.id);
    if (!m || (m.tipo !== 'pedido' && m.tipo !== 'boleto')) return res.status(404).json({ error: 'Item não encontrado na lixeira.' });
    const now = new Date().toISOString();
    const limpar = async () => [...(await trashFileDeleteOps(m.id)), metaDelOp(m.id)];
    if (m.tipo === 'pedido') {
      if (state.orders.has(m.refId)) return res.status(409).json({ error: 'Já existe um pedido com esse número no sistema.' });
      const ped: any = { ...m.dados, updatedAt: now };
      const ops: WriteOp[] = [];
      const f = m.foto ? await store.get('trashFiles', trashFileId(m.id, 'foto')) : null;
      if (f?.data && ped.status !== 'baixado') { ped.imageUrl = `/api/orders/${ped.id}/image`; ped.imageUpdatedAt = now; ops.push(imgOp(ped.id, f.data, now)); }
      else { ped.imageUrl = ''; delete ped.imageUpdatedAt; }
      cleanUndefined(ped);
      await commit([{ type: 'set', col: 'orders', id: ped.id, data: ped }, ...ops, ...(await limpar())]);
      return res.json({ success: true, tipo: 'pedido', message: `Pedido de ${ped.marca} restaurado.` });
    }
    if (state.boletos.has(m.refId)) return res.status(409).json({ error: 'Já existe um boleto com esse número no sistema.' });
    const bol: any = { ...m.dados, updatedAt: now };
    const back = m.pdfs?.length ? await restorePdfOps(m.refId, m.id) : [];
    await commit([{ type: 'set', col: 'boletos', id: bol.id, data: cleanUndefined(bol) }, ...back, ...(await limpar())]);
    res.json({ success: true, tipo: 'boleto', message: `Boleto de ${bol.marca} restaurado.` });
  }));
  app.delete('/api/lixeira/:id', requireGestao, wrap(async (req, res) => {
    const m = state.trash.get(req.params.id);
    if (!m || (m.tipo !== 'pedido' && m.tipo !== 'boleto')) return res.status(404).json({ error: 'Item não encontrado na lixeira.' });
    await commit([...(await trashFileDeleteOps(m.id)), metaDelOp(m.id)]);
    res.json({ success: true });
  }));

  /* ---------------------- espaço do banco (só o Pedro) ---------------------- */
  const GIB = 1024 ** 3;
  const bytesDe = (v: any) => Buffer.byteLength(JSON.stringify(v)) + 40;
  const soPedro = (req: Request, res: Response) => { if (String(req.user) !== 'Pedro') { res.status(403).json({ error: 'Só o Pedro vê o espaço do banco.' }); return false; } return true; };
  const armazenamentoView = () => {
    const ords = state.ordersList(), bols = state.boletosList();
    const abertos = ords.filter((o) => o.status === 'em_aberto').length;
    const soma = (v: any[]) => ({ docs: v.length, bytes: v.reduce((a, x) => a + bytesDe(x), 0) });
    const backups = [...state.backups.values()];
    const med = state.medicao;
    const grupos = [
      { id: 'pedidos', nome: `Pedidos (${abertos} em aberto, ${ords.length - abertos} baixados)`, medido: true, ...soma(ords) },
      { id: 'boletos', nome: 'Boletos (só o texto)', medido: true, ...soma(bols) },
      { id: 'baixas', nome: 'Registro de baixas', medido: true, ...soma([...state.ledger.values()]) },
      { id: 'notificacoes', nome: 'Notificações', medido: true, ...soma([...state.notifications.values()]) },
      { id: 'backups', nome: `Backups automáticos (${backups.length})`, medido: true, docs: backups.reduce((a, m) => a + (Number(m.chunks) || 0), 0), bytes: backups.reduce((a, m) => a + (Number(m.bytes) || 0), 0) },
      { id: 'lixeira', nome: 'Lixeira (cadastros)', medido: true, ...soma([...state.trash.values()]) },
      { id: 'fotos', nome: 'Fotos dos pedidos em aberto', medido: !!med, docs: med?.fotos.docs ?? 0, bytes: med?.fotos.bytes ?? 0 },
      { id: 'pdfs', nome: 'PDFs dos boletos em aberto', medido: !!med, docs: med?.pdfs.docs ?? 0, bytes: med?.pdfs.bytes ?? 0 },
      { id: 'lixeiraArquivos', nome: 'Fotos e PDFs guardados (lixeira e desfazer baixa)', medido: !!med, docs: med?.lixeiraArquivos.docs ?? 0, bytes: med?.lixeiraArquivos.bytes ?? 0 },
    ];
    const totalBytes = grupos.reduce((a, g) => a + g.bytes, 0);
    const limite = Date.now() - ARCHIVE_DAYS * 86400000;
    const arq = ords.filter((o: any) => o.status === 'baixado' && o.dataBaixa && new Date(o.dataBaixa).getTime() < limite);
    const docsLidosAoLigar = ords.length + bols.length + state.notifications.size + state.users.size + state.ledger.size + state.backups.size + state.trash.size + state.metricas.size + 12;
    return {
      medidoEm: med?.medidoEm || null, grupos, totalBytes, limiteBytes: GIB, percentual: (totalBytes / GIB) * 100,
      leiturasAoLigar: docsLidosAoLigar, limiteLeiturasDia: 50000,
      arquivaveis: { pedidos: arq.length, bytes: arq.reduce((a, o) => a + bytesDe(o), 0), dias: ARCHIVE_DAYS },
    };
  };
  /** Pedidos já arquivados, resumidos por mês e marca, no formato que a aba Métricas entende (só o Pedro). */
  app.get('/api/metricas/arquivo', requireGestao, (req, res) => {
    if (String(req.user) !== 'Pedro') return res.status(403).json({ error: 'Só o Pedro vê as métricas.' });
    const out: any[] = [];
    for (const d of state.metricas.values()) for (const m of d.marcas || []) {
      out.push({ id: `ARQUIVADO-${d.mes}-${m.marca}`, marca: m.marca, vendedor: m.vendedor, data: `${d.mes}-01`, valor: m.valor, valorPago: m.pago, status: 'baixado', qtd: m.pedidos, arquivado: true, createdAt: `${d.mes}-01T12:00:00.000Z` });
    }
    res.json(out);
  });
  app.get('/api/armazenamento', requireGestao, (req, res) => { if (soPedro(req, res)) res.json(armazenamentoView()); });
  app.post('/api/armazenamento/medir', requireGestao, wrap(async (req, res) => {
    if (!soPedro(req, res)) return;
    await once('medir-espaco', async () => {
      const [fotos, pdfs, lixeiraArquivos] = await Promise.all([store.measure('orderImages'), store.measure('boletoPdfs'), store.measure('trashFiles')]);
      const medicao = { medidoEm: new Date().toISOString(), fotos, pdfs, lixeiraArquivos };
      await store.set('settings', 'armazenamento', { medicao });
      state.medicao = medicao;
    });
    res.json(armazenamentoView());
  }));

  app.get('/api/boletos/:id/pdf/:kind', wrap(async (req, res) => {
    const kind = req.params.kind === 'nf' ? 'nf' : req.params.kind === 'boleto' ? 'boleto' : null;
    const b = state.boletos.get(req.params.id);
    if (!kind || !b || !canSeeBoleto(req.user!, b)) return res.status(404).send('PDF não encontrado');
    const parts = (await store.queryWhere('boletoPdfs', 'key', pdfKey(b.id, kind))).sort((x, y) => x.i - y.i);
    if (!parts.length) return res.status(404).send('PDF não encontrado');
    const full = parts.map((p) => p.chunk).join('');
    const m = /^data:application\/pdf;base64,(.*)$/is.exec(full);
    if (!m) return res.status(404).send('PDF não encontrado');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Cache-Control', 'private, max-age=600');
    res.send(Buffer.from(m[1], 'base64'));
  }));

  /* ---------------------- backup ---------------------- */
  const stripOrder = (o: any) => {
    const c = { ...o };
    delete c.imageUrl; delete c.imageUpdatedAt;
    return c;
  };
  const stripBoleto = (b: any) => {
    const c = { ...b };
    delete c.pdfNFUrl; delete c.pdfBoletoUrl; delete c.pdfNFName; delete c.pdfBoletoName; delete c.diasEmAtraso;
    return c;
  };
  const buildBackupPayload = (tipo: 'abertos' | 'completo', by: string) => {
    const allO = state.ordersList(), allB = state.boletosList();
    const orders = (tipo === 'abertos' ? allO.filter((o) => o.status === 'em_aberto') : allO).map(stripOrder);
    const boletos = (tipo === 'abertos' ? allB.filter((b) => b.situacao === 'EM ABERTO') : allB).map(stripBoleto);
    return {
      app: 'Gestao VV', version: '2.0', tipo, exportedAt: new Date().toISOString(), exportedBy: by,
      totalOrders: allO.length, openOrders: allO.filter((o) => o.status === 'em_aberto').length,
      settledOrders: allO.filter((o) => o.status === 'baixado').length,
      totalBoletos: allB.length, openBoletos: allB.filter((b) => b.situacao === 'EM ABERTO').length,
      orders, boletos, brandSellerMap: state.brandMap,
    };
  };
  app.get('/api/backup/export', requireGestao, (req, res) => {
    const tipo = req.query.tipo === 'abertos' ? 'abertos' : 'completo';
    const today = new Date().toISOString().split('T')[0];
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename=Backup_${tipo === 'abertos' ? 'Em_Aberto' : 'Completo'}_VV_${today}.json`);
    res.json(buildBackupPayload(tipo, req.user!));
  });

  /* ---------- backup automático (1 por dia, guardado no próprio Firestore) ---------- */
  const BACKUP_KEEP = 20;
  const BACKUP_CHUNK = 700_000; // caracteres base64 por documento (limite do Firestore: 1 MB)
  const spNow = () => {
    const d = new Date();
    const dia = d.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
    const hora = d.toLocaleTimeString('sv-SE', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' }).replace(':', 'h');
    return { dia, hora };
  };
  let backupRunning: Promise<any> | null = null;
  async function runBackup(by: string, auto: boolean) {
    if (backupRunning) return backupRunning;
    backupRunning = (async () => {
      const payload = buildBackupPayload('completo', by);
      const gz = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8')).toString('base64');
      const { dia, hora } = spNow();
      let id = `${dia}_${hora}`;
      for (let n = 2; state.backups.has(id); n++) id = `${dia}_${hora}-${n}`;
      const chunks: string[] = [];
      for (let i = 0; i < gz.length; i += BACKUP_CHUNK) chunks.push(gz.slice(i, i + BACKUP_CHUNK));
      if (!chunks.length) chunks.push('');
      const meta = { id, dia, auto, createdAt: new Date().toISOString(), createdBy: by, orders: payload.totalOrders, boletos: payload.totalBoletos, bytes: gz.length, chunks: chunks.length };
      const ops: WriteOp[] = chunks.map((data, i) => ({ type: 'set', col: 'backupChunks', id: `${id}__${i}`, data: { backupId: id, i, data } }));
      await store.batch(ops);
      await store.set('backups', id, meta);
      state.backups.set(id, meta);
      // guarda só os mais recentes
      const old = [...state.backups.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(BACKUP_KEEP);
      for (const m of old) {
        try { await store.deleteWhere('backupChunks', 'backupId', m.id); await store.delete('backups', m.id); state.backups.delete(m.id); } catch { /* tenta na próxima */ }
      }
      return meta;
    })().finally(() => { backupRunning = null; });
    return backupRunning;
  }
  /** Faz o backup do dia se ainda não existir um automático de hoje. */
  async function ensureDailyBackup() {
    if (!state.ready) return null;
    void purgeLixeira().catch(() => {});
    const { dia } = spNow();
    if ([...state.backups.values()].some((m) => m.auto && m.dia === dia)) return null;
    try { return await runBackup('Automático', true); }
    catch (e: any) { console.error('[BACKUP] Falha no backup diário:', e?.message || e); return null; }
  }
  app.get('/api/backups', requireGestao, (_req, res) => {
    void ensureDailyBackup();
    res.json([...state.backups.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))));
  });
  app.post('/api/backups', requireGestao, wrap(async (req, res) => {
    const meta = await runBackup(String(req.user), false);
    res.json(meta);
  }));
  app.get('/api/backups/:id/download', requireGestao, wrap(async (req, res) => {
    const meta = state.backups.get(req.params.id);
    if (!meta) return res.status(404).json({ error: 'Backup não encontrado.' });
    const parts = (await store.queryWhere('backupChunks', 'backupId', meta.id)).sort((a: any, b: any) => a.i - b.i);
    if (parts.length !== meta.chunks) return res.status(500).json({ error: 'Backup incompleto no banco de dados.' });
    const json = zlib.gunzipSync(Buffer.from(parts.map((p: any) => p.data).join(''), 'base64'));
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename=Backup_Automatico_VV_${meta.id}.json`);
    res.send(json);
  }));

  const ts = (o: any) => new Date(o?.updatedAt || o?.createdAt || 0).getTime() || 0;
  function mergeOrder(ex: any | undefined, inc: any) {
    if (!ex) {
      const n = { ...inc };
      if (n.status === 'baixado' && !n.dataBaixa) n.dataBaixa = n.updatedAt || new Date().toISOString();
      return { merged: n, kind: 'novo' as const };
    }
    const newer = ts(inc) > ts(ex) ? inc : ex;
    const older = newer === inc ? ex : inc;
    const merged: any = { ...older, ...newer };
    if (ex.valorPago !== undefined || inc.valorPago !== undefined) merged.valorPago = Math.max(Number(ex.valorPago) || 0, Number(inc.valorPago) || 0);
    const hist = new Map<string, any>();
    for (const h of [...(ex.historicoBaixas || []), ...(inc.historicoBaixas || [])]) if (h?.id) hist.set(h.id, h);
    if (hist.size) merged.historicoBaixas = [...hist.values()].sort((a, b) => String(a.data).localeCompare(String(b.data)));
    if (ex.status === 'baixado' || inc.status === 'baixado') {
      merged.status = 'baixado';
      const src = ex.status === 'baixado' ? ex : inc;
      merged.dataBaixa = src.dataBaixa || inc.dataBaixa || ex.dataBaixa || new Date().toISOString();
      merged.baixadoPor = src.baixadoPor || merged.baixadoPor;
      merged.valorPago = Math.max(merged.valorPago, Number(merged.valor) || 0);
    }
    const same = JSON.stringify(stripOrder(ex)) === JSON.stringify(stripOrder(merged));
    return { merged, kind: same ? ('igual' as const) : ('atualizado' as const) };
  }

  app.post('/api/backup/import', requireGestao, wrap(async (req, res) => {
    const body = req.body;
    const incomingOrders: any[] = Array.isArray(body) ? body : Array.isArray(body?.orders) ? body.orders : null as any;
    if (!incomingOrders) return res.status(400).json({ error: 'Arquivo inválido: não há lista "orders".' });
    const incomingBoletos: any[] = Array.isArray(body?.boletos) ? body.boletos : [];
    const dryRun = body?.dryRun === true;
    const sum = {
      pedidosNovos: 0, pedidosAtualizados: 0, pedidosIguais: 0, pedidosBaixadosPreservados: 0,
      boletosNovos: 0, boletosAtualizados: 0, boletosIguais: 0, fotosImportadas: 0, fotosIgnoradas: 0, erros: [] as string[],
    };
    const ops: WriteOp[] = [];
    const tmpOrders = new Map<string, any>();
    for (const raw of incomingOrders) {
      if (!raw || typeof raw.id !== 'string' || !raw.id || typeof raw.marca !== 'string' || !raw.marca || isNaN(Number(raw.valor)) || !raw.data) {
        if (sum.erros.length < 20) sum.erros.push(`Pedido inválido: ${JSON.stringify(raw)?.slice(0, 80)}`);
        continue;
      }
      const inc = { ...raw, valor: Number(raw.valor), marca: normalizeBrandName(raw.marca) };
      if (!sellerOk(inc.vendedor)) inc.vendedor = resolveSellerForBrand(inc.marca, state.brandMap, state.ordersList(), 'Ricardo').seller;
      else inc.vendedor = sellerOk(inc.vendedor);
      const photo = inc.imageUrl;
      delete inc.imageUrl;
      if (!inc.status) inc.status = 'em_aberto';
      const ex: any = state.orders.get(inc.id);
      const { merged, kind } = mergeOrder(ex, inc);
      if (kind === 'novo') sum.pedidosNovos++; else if (kind === 'atualizado') sum.pedidosAtualizados++; else sum.pedidosIguais++;
      if (ex?.status === 'baixado' && inc.status !== 'baixado') sum.pedidosBaixadosPreservados++;
      const hadImage = !!ex?.imageUrl;
      merged.imageUrl = hadImage && merged.status !== 'baixado' ? ex.imageUrl : '';
      if (hadImage && merged.status !== 'baixado' && ex.imageUpdatedAt) merged.imageUpdatedAt = ex.imageUpdatedAt;
      if (merged.status === 'baixado') { delete merged.imageUpdatedAt; if (hadImage) ops.push(imgDelOp(merged.id)); }
      if (isDataImage(photo)) {
        if (merged.status === 'baixado' || hadImage) sum.fotosIgnoradas++;
        else if (photo.length > MAX_IMAGE_CHARS) sum.fotosIgnoradas++;
        else {
          const now = new Date().toISOString();
          merged.imageUrl = `/api/orders/${merged.id}/image`; merged.imageUpdatedAt = now;
          sum.fotosImportadas++;
          if (!dryRun) ops.push(imgOp(merged.id, photo, now));
        }
      }
      cleanUndefined(merged);
      if (kind !== 'igual' || merged.imageUrl !== (ex?.imageUrl || '')) ops.push({ type: 'set', col: 'orders', id: merged.id, data: merged });
      tmpOrders.set(merged.id, merged);
    }
    for (const raw of incomingBoletos) {
      if (!raw || typeof raw.id !== 'string' || !raw.marca || isNaN(Number(raw.valor)) || !raw.data) {
        if (sum.erros.length < 20) sum.erros.push(`Boleto inválido: ${JSON.stringify(raw)?.slice(0, 80)}`);
        continue;
      }
      const inc: any = stripBoleto({ ...raw, valor: Number(raw.valor), marca: normalizeBrandName(raw.marca) });
      if (!sellerOk(inc.vendedor)) inc.vendedor = resolveSellerForBrand(inc.marca, state.brandMap, state.ordersList(), 'Ricardo').seller;
      const ex: any = state.boletos.get(inc.id);
      if (!ex) { sum.boletosNovos++; ops.push({ type: 'set', col: 'boletos', id: inc.id, data: cleanUndefined(inc) }); continue; }
      const newer = ts(inc) > ts(ex) ? inc : ex;
      const merged: any = { ...(newer === inc ? ex : inc), ...newer };
      for (const k of ['pdfNFUrl', 'pdfNFName', 'pdfBoletoUrl', 'pdfBoletoName']) if (ex[k]) merged[k] = ex[k]; else delete merged[k];
      if (ex.situacao === 'PAGO' || inc.situacao === 'PAGO') {
        merged.situacao = 'PAGO';
        merged.dataBaixa = ex.dataBaixa || inc.dataBaixa || new Date().toISOString();
        if (ex.situacao !== 'PAGO') {
          delete merged.pdfNFUrl; delete merged.pdfNFName; delete merged.pdfBoletoUrl; delete merged.pdfBoletoName;
          if (!dryRun) ops.push(...(await pdfDeleteOps(ex.id)));
        }
      }
      cleanUndefined(merged);
      if (JSON.stringify(merged) === JSON.stringify(ex)) { sum.boletosIguais++; continue; }
      sum.boletosAtualizados++;
      ops.push({ type: 'set', col: 'boletos', id: merged.id, data: merged });
    }
    if (dryRun) return res.json({ success: true, dryRun: true, resumo: sum });
    if (ops.length) await commit(ops);
    if (body?.brandSellerMap && typeof body.brandSellerMap === 'object') {
      for (const [k, v] of Object.entries(body.brandSellerMap)) {
        const ck = normalizeBrandName(k);
        if (ck && sellerOk(v) && !state.brandMap[ck]) state.brandMap[ck] = sellerOk(v)!;
      }
    }
    for (const o of tmpOrders.values()) {
      const ck = normalizeBrandName(o.marca);
      if (ck && !state.brandMap[ck] && sellerOk(o.vendedor)) state.brandMap[ck] = o.vendedor;
    }
    await saveBrandMap();
    res.json({ success: true, resumo: sum });
  }));

  /* ---------------------- estáticos e erros ---------------------- */
  app.use('/api', (_req, res) => res.status(404).json({ error: 'Rota não encontrada.' }));

  const dist = opts.staticDir;
  if (dist && fs.existsSync(dist)) {
    app.use(express.static(dist, { maxAge: '1h', index: false }));
    app.get('*', (_req, res) => res.sendFile(path.join(dist, 'index.html')));
  }

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof StoreQuotaError || err?.name === 'StoreQuotaError') {
      return res.status(503).json({ error: 'Nuvem temporariamente indisponível (limite de uso do Firestore). Aguarde e tente de novo.', quota: true });
    }
    if (err?.status && err.status < 500) return res.status(err.status).json({ error: err.message });
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Arquivo grande demais.' });
    console.error('[ERRO]', err?.message || err);
    res.status(503).json({ error: 'Falha ao falar com o banco de dados. Tente novamente.' });
  });

  /** Chamada a cada poucos minutos: só lê dentro do horário configurado (pedidos novos entram nas próximas rodadas). */
  const runScheduledPrefetch = async () => { if (dentroDaJanela(state.prefetchConfig)) await runPrefetch(); };
  return { app, state, aguardarLeituras: () => filaLeitura, purgeLixeira, ensureDailyBackup, runPrefetch, runScheduledPrefetch };
}
