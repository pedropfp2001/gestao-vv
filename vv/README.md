# Gestão VV — Pedidos e Boletos (sem IA, pronto para hospedar grátis)

Sistema de controle de pedidos em aberto, baixas, boletos e relatórios PDF.
Lançamento de pedidos: várias fotos de uma vez; a **IA (Gemini) é opcional** e preenche marca, data e valor para você conferir; sem a chave, o lançamento é manual.
Os dados ficam no **Firestore** (Google); o servidor Node só guarda sessões assinadas — nada em disco.

## Usuários e senhas iniciais
Pedro, Daniel, Igor = `3220` · Ricardo, Wanderley = `1234`.
**Troque as senhas no primeiro acesso** (link "Alterar minha senha"). Só o Pedro pode restaurar a senha padrão de alguém.
Pedro, Daniel e Igor têm Gestão Total. Ricardo e Wanderley só veem os próprios pedidos/boletos e geram relatórios.

## Passo a passo

### 1. Criar o projeto Firebase (grátis)
1. https://console.firebase.google.com → **Adicionar projeto** (pode desligar o Analytics).
2. **Build → Firestore Database → Criar banco de dados** (modo produção, região `southamerica-east1`).
3. **Configurações do projeto → Contas de serviço → Gerar nova chave privada** → baixa um `.json`.
4. Converta o JSON em base64 (será a variável `FIREBASE_SERVICE_ACCOUNT_B64`):
   - Linux/Mac: `base64 -w0 chave.json`
   - Windows (PowerShell): `[Convert]::ToBase64String([IO.File]::ReadAllBytes("chave.json"))`
5. Em **Firestore → Regras**, cole o conteúdo de `firestore.rules` (bloqueia tudo; só o servidor acessa) e publique.

### 2. Publicar no Render (plano grátis)
1. Envie esta pasta para um repositório no GitHub (o `.env` e `node_modules` já estão no `.gitignore`).
2. https://render.com → **New → Blueprint** (ele lê o `render.yaml`) ou **New → Web Service** com:
   - Build: `npm ci --include=dev && npm run build`
   - Start: `npm start`
3. Em **Environment** defina `FIREBASE_SERVICE_ACCOUNT_B64` (passo 4 acima) e `SESSION_SECRET` (texto longo e aleatório; o blueprint gera sozinho).
4. Abra a URL do Render e entre. O plano grátis "dorme" após ~15 min sem uso e leva ~30 s para acordar; os dados não se perdem.

Alternativa: o `Dockerfile` funciona em Fly.io, Railway, Google Cloud Run etc. (mesmas variáveis).

### 2b. Ativar a leitura por IA (opcional)
1. Gere uma chave grátis em https://aistudio.google.com/apikey.
2. No Render → **Environment**, crie `GEMINI_API_KEY` com a chave e salve (o site reinicia).
3. Em **Lançar Pedidos** aparece "Ler com IA ao adicionar" e um botão **IA** em cada foto. A IA só preenche os campos; você confere e clica em **Lançar**.
A chave fica só no servidor. O plano grátis tem limite por minuto/dia: as fotos são lidas uma por vez, e se o limite estourar aparece um aviso e você preenche à mão.

### 3. Testar a conexão (opcional, no seu computador)
```
cp .env.example .env   # preencha FIREBASE_SERVICE_ACCOUNT_B64
npm install
npm run firestore:check
```

### 4. Trazer seus dados
Entre como Pedro → **Backup → Importar** → escolha o backup (completo ou "só em aberto"). Há uma prévia antes de gravar.
Fotos: os backups não levam fotos; use **Editar pedido → Inserir foto** ou **Adicionar foto** no cartão do pedido.

## Desenvolvimento local
```
npm install
npm run dev     # servidor em memória (nada é salvo) + site em http://localhost:5173
npm test        # testes da API
```

## Observações
- Fotos ficam no Firestore (≤300 KB cada) e são apagadas quando o pedido é baixado.
- Boletos: PDFs são enviados manualmente e apagados na baixa.
- Se a cota gratuita do Firestore acabar, aparece um aviso vermelho e nenhuma gravação é perdida em silêncio.

## Pré-leitura das mercadorias (economiza tempo e limite da IA)

Com a IA ligada (`GEMINI_API_KEY`), o servidor lê sozinho, em segundo plano, as fotos dos pedidos em aberto das **marcas da lista salva** e das marcas com **3 ou mais pedidos**, 25 por vez, com pausa entre as leituras. Cada pedido é lido uma única vez (o resultado fica no pedido), então ao gerar o relatório "Relatórios…" os itens já estão prontos. Se a IA atingir o limite, a pré-leitura para e tenta de novo depois. Para desligar: variável `PREFETCH_ITEMS=off`. Ajuste o lote com `PREFETCH_PER_RUN` (padrão 25).

### Horário da pré-leitura

A pré-leitura roda sozinha a cada 10 minutos **só dentro do horário configurado** (padrão: seg–sex 8h–17h, sábado 8h–13h, domingo desligado, fuso de São Paulo). O horário é editado pelo ícone de engrenagem no painel "Pré-leitura" (visível só para os usuários de teste definidos em `isBeta` no `src/App.tsx`; a pré-visualização dos PDFs vale para todos). No plano gratuito do Render o site "dorme" sem acessos: para ele estar acordado às 8h, use um monitor gratuito (UptimeRobot ou cron-job.org) chamando `https://SEU-SITE.onrender.com/api/status` a cada 10 minutos.

### Chave separada para os relatórios (opcional)

Para a pré-leitura/relatórios nunca consumirem o limite do lançamento por IA, crie uma segunda chave **em outro projeto do Google** (no AI Studio: *Get API key → Create API key → Create API key in new project*) e coloque-a no Render em `GEMINI_ITEMS_API_KEY`. O limite do Gemini é por **projeto**, não por chave: duas chaves do mesmo projeto dividem o mesmo limite. Sem `GEMINI_ITEMS_API_KEY`, tudo usa a `GEMINI_API_KEY`.


### Leitura logo após lançar o pedido
Quando um pedido é lançado, o servidor já começa a ler as mercadorias da foto em segundo plano (uma de cada vez, sem atrasar o lançamento). Assim o pedido costuma estar lido quando você abre o relatório. Conta no teto de leituras do dia e para se o Gemini avisar que o limite acabou. Para desligar: variável `READ_ON_CREATE=off` no Render.


### Uso da IA (gráfico, só para o Pedro)
No painel da Pré-leitura há o botão "Ver uso da IA": mostra, por dia e por origem (lançamento por IA, leitura ao lançar, pré-leitura, relatórios), quantas chamadas e quantos tokens foram usados, e quantas falhas por limite (429) ou sobrecarga do Google (503). O sistema guarda os últimos 60 dias. Só conta o que este sistema usou, a partir da atualização.


### Lixeira e "Desfazer baixa"
- **Lixeira** (botão no topo, só Gestão): boletos excluídos, duplicados removidos e pedidos apagados ficam 30 dias, com foto e PDFs. "Restaurar" traz de volta; "Apagar de vez" remove na hora. Itens vencidos somem sozinhos.
- **Desfazer baixa de pedido** (Estornar) agora devolve a foto, se a baixa foi há menos de 15 dias. A cópia da foto fica na coleção `trashFiles`.
- **Reabrir boleto** (Histórico de Baixas): volta para "em aberto" e devolve os PDFs (também por 15 dias).
- Notificações com mais de 45 dias são apagadas sozinhas (a limpeza roda no máximo 1 vez por hora).

### Espaço do banco (só o Pedro)
No painel da Pré-leitura, "Ver espaço do banco": mostra quanto do 1 GB grátis do Firestore está em uso (por tipo de dado), quantos documentos o servidor lê ao ligar (limite grátis: 50.000 leituras por dia) e quantos pedidos antigos podem ser arquivados (Backup → 3). Fotos e PDFs só são medidos quando você toca em "Medir agora".


### Métricas (só o Pedro)
Aba "Métricas": faturamento, recebido, pendente e ticket médio, por mês e por cliente. Soma os pedidos que estão no sistema com o **resumo dos pedidos arquivados**: ao arquivar (Backup → 3), cada pedido é somado no resumo do seu mês e marca (coleção `metricas`, um documento por mês) antes de sair do banco. Assim as métricas ficam completas desde o início, mesmo arquivando.
