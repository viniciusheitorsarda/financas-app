# Finanças do Casal

App web de controle financeiro para usar no celular, inspirado no Mobills, com tema escuro.
**100% grátis e 100% GitHub:** o app fica no GitHub Pages e os dados ficam **criptografados**
em um repositório **privado** do seu GitHub. Sem servidor, sem banco de dados, sem outros serviços.

## Funcionalidades

- **Cada pessoa tem o seu app:** você e sua esposa têm perfis separados; um **não vê** os lançamentos do outro
- Lançamento de **receitas** e **despesas** (despesa vem com a data de **ontem** por padrão)
- **Transferências** entre contas
- Criar, editar e excluir **contas** (tipo **corrente** ou **poupança**, com saldo inicial), escolhendo
  se cada uma entra no **Saldo em contas**
- **Tela inicial** enxuta: saldo em contas (toque nele para ver as contas), balanço do mês atual e resumo do orçamento
- **Rendimentos** são lançados como receita (categoria *Rendimentos*), mas **não contam como receita** nos
  totais e no balanço do mês: entram só no saldo da conta e na seção Investimentos
- Criar, editar e excluir **categorias**
- **Orçamento mensal** por categoria (em Início → Orçamento ou Mais → Orçamento)
- **Investimentos** (a única seção compartilhada): meta mensal de cada um, total investido,
  executado × planejado mês a mês e projeção do fim do ano, no mesmo formato da planilha

## Seção Investimentos

O app calcula tudo sozinho a partir das contas **poupança** de cada um:

| Na planilha | No app |
|---|---|
| Aporte | Transferência de conta corrente → poupança (ou receita lançada na poupança) |
| Retirada | Transferência poupança → corrente (ou despesa paga pela poupança) |
| Juros | Receita na poupança com a categoria **Rendimentos**. Juros (%) = rendimento ÷ valor inicial do mês |
| Valor final | inicial + aporte − retirada + rendimento (= valor inicial do mês seguinte) |
| Projeção (em azul no app; vermelho na planilha) | inicial × (1 + juros médio) + guardado médio, com as médias dos meses já fechados **do ano corrente** (em janeiro, últimos 12 meses) |
| Planejado | por pessoa: planejado anterior × (1 + meta de juros dela no mês) + meta de aporte dela no mês; o total soma os dois |

- Os dois veem **exatamente a mesma tela** e podem editar tudo: a meta mensal de cada pessoa (toque no card)
  e o histórico de qualquer um dos dois.
- **Metas mês a mês:** toque no card de cada pessoa: para cada mês do ano há um campo de quanto guardar
  (R$, à esquerda) e um da meta de juros (%, à direita; padrão 0,65% a.m.) — 24 campos, com "Aplicar R$" e
  "Aplicar %" para repetir um valor. Um mês sem meta própria usa a do último mês definido.
- Na engrenagem ⚙ ficam só o mês de início e o valor inicial do plano.
- **Histórico da planilha:** use **+ Histórico** para digitar os meses anteriores ao app
  (valor inicial, aporte, retirada e rendimento em R$). Quanto mais histórico, melhor a média da projeção.
- Ao criar a conta poupança no app, use como saldo inicial o saldo do **dia 1º** do mês.
- O outro vê **apenas os totais mensais** da sua poupança, nunca os seus lançamentos.

## Como funciona a separação

| Arquivo no repositório privado | Protegido por | Quem consegue ler |
|---|---|---|
| `dados-vinicius.json` (exemplo) | **sua senha pessoal** | só você |
| `dados-<ela>.json` | **senha pessoal dela** | só ela |
| `casal.json` (só totais de investimento) | **senha do casal** | vocês dois |

Tudo é criptografado com AES-256 **no celular** antes de ir para o GitHub. Nem o GitHub consegue ler.

## Configuração (uma vez só)

### 1. Publicar o app
1. Crie um repositório **público** (ex.: `financas-app`) e envie estes arquivos.
2. Em **Settings → Pages → Build and deployment**, escolha **Deploy from a branch**, branch `main`, pasta `/ (root)`.
3. Em ~1 minuto o app estará em `https://SEU-USUARIO.github.io/financas-app/`.

### 2. Criar o repositório de dados
Crie um **novo repositório PRIVADO** (ex.: `financas-dados`). Não precisa colocar nada nele.

### 3. Criar um token para cada celular
Em <https://github.com/settings/personal-access-tokens/new> (token **fine-grained**):
- **Token name:** ex.: `Finanças - celular Vinicius`
- **Expiration:** escolha a validade (ex.: 1 ano) e anote a data para renovar
- **Repository access:** *Only select repositories* → `financas-dados`
- **Permissions → Repository permissions → Contents:** **Read and write**
- Clique em **Generate token** e copie (começa com `github_pat_`)

Gere **outro token para o celular da sua esposa** (ela não precisa ter conta no GitHub).

### 4. Primeiro acesso
1. **No seu celular:** informe `seu-usuario/financas-dados` e o seu token. Digite seu nome, crie sua
   **senha pessoal** e a **senha do casal** (as duas com no mínimo 10 caracteres e diferentes entre si).
2. **No celular dela:** mesmo repositório e o token dela → **senha do casal** → **Sou uma pessoa nova**
   → nome e **senha pessoal dela**.
3. **Anotem as senhas em lugar seguro:** se forem esquecidas, os dados não podem ser recuperados.
4. Para instalar: **Compartilhar → Adicionar à Tela de Início** (iPhone) ou **⋮ → Instalar app** (Android).

## Segurança

- **Nada de segredo no código público.** O app não tem chaves embutidas.
- **Os dados ficam em repositório privado.** O app se recusa a usar repositório público.
- **Criptografia no aparelho** (AES-256-GCM, chave derivada da senha com PBKDF2-SHA256, 600.000
  iterações). As senhas nunca são enviadas nem salvas.
- **Os lançamentos ficam separados por criptografia:** os dois tokens acessam o mesmo repositório, mas
  o arquivo de cada um só abre com a senha pessoal do dono. O app exige que a senha pessoal seja
  diferente da senha do casal.
- **Um token por celular, com permissão mínima.** Perdeu o celular? Revogue o token dele em
  <https://github.com/settings/personal-access-tokens>.
- **No aparelho,** o token fica guardado criptografado com a sua senha. "Lembrar neste aparelho" guarda a
  chave como objeto não-exportável do navegador. Use **Mais → Bloquear agora** para exigir a senha.
- **A página só executa o próprio código e só se conecta a `api.github.com`**
  (Content-Security-Policy), e todo texto digitado é escapado antes de ir para a tela (proteção contra XSS).
- **As mensagens de commit são genéricas** ("Atualização pelo app") e não revelam nenhum valor.
- **Recomendado:** ative a verificação em duas etapas (2FA) na sua conta do GitHub.

## Testar no computador (sem GitHub e sem publicar)

1. Dê dois cliques em **`abrir-local.bat`** (precisa do Python). O app abre em `http://localhost:8080`.
2. Clique em **Testar sem GitHub**. Os dados ficam só no navegador do computador.
3. Em **Investimentos**, use **Adicionar pessoa de exemplo** para ver como fica com duas pessoas.
4. Para ver como no celular: **F12** → **Ctrl+Shift+M** e escolha um modelo de celular.
5. Para sair e apagar os dados de teste: **Mais → Sair do modo de teste**.

O modo de teste só aparece quando o app é aberto pelo `localhost`; no site publicado ele não existe.
Abrir o `index.html` com duplo clique **não funciona** (o navegador bloqueia os módulos em `file://`).

## Estrutura

```
index.html        página única (SPA) com Content-Security-Policy
css/styles.css    visual mobile-first, tema escuro
js/app.js         telas e navegação
js/db.js          cofres criptografados, validação e sincronização
js/invest.js      cálculos da seção Investimentos
js/github.js      API do GitHub (ler/gravar os arquivos)
js/crypto.js      criptografia AES-256-GCM + PBKDF2
js/store.js       armazenamento local do aparelho (IndexedDB)
js/ui.js          bottom sheets, toasts, confirmações
js/utils.js       moeda, datas, porcentagem, escape de HTML
js/icons.js       ícones SVG
js/boot-guard.js  mostra o motivo se o app não terminar de carregar
abrir-local.bat   abre o app no computador para testes (Windows)
servidor-local.py servidor local sem cache, usado pelo abrir-local.bat
```
