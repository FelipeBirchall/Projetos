# 🛷 Trenó Secreto

Amigo oculto de Natal em que **ninguém consegue ver quem tirou quem pelo site**: nem os participantes, nem o organizador.

## Como rodar

Requer Node.js 20 ou superior.

```powershell
npm install
npm run dev
```

Abra http://localhost:3000.

Em produção:

```powershell
npm run build
npm start
```

## Onde os dados ficam

O site escolhe o armazenamento automaticamente:

| Ambiente | Armazenamento |
| --- | --- |
| Seu PC / testes | Um arquivo JSON por grupo em `data/grupos/` (pasta ignorada pelo git; mude com `DATA_DIR`). |
| Vercel | Upstash Redis: o mesmo JSON de cada grupo, guardado como um registro. Ele é apagado sozinho 90 dias depois da data da troca. |

Nos dois casos, as gravações usam controle de versão: se duas pessoas alteram o mesmo grupo ao mesmo tempo (mesmo em servidores diferentes), uma delas relê e tenta de novo, sem perder nada.

## Publicar na Vercel

1. Em [vercel.com](https://vercel.com), crie um projeto importando este repositório do GitHub.
2. Em **Root Directory**, escolha `treno-secreto`. O framework (Next.js) é detectado sozinho.
3. Na aba **Storage** do projeto, crie um banco **Upstash Redis** (o plano gratuito basta) e conecte ao projeto. Isso cria as variáveis `KV_REST_API_URL` e `KV_REST_API_TOKEN` (ou `UPSTASH_REDIS_REST_URL` e `UPSTASH_REDIS_REST_TOKEN`).
4. Faça um novo deploy (**Deployments → Redeploy**) para o site enxergar as variáveis.
5. *(Opcional)* Crie a variável `SESSION_SECRET` com um texto aleatório longo. Sem ela, o segredo da sessão é derivado do token do Upstash.

Sem o Upstash conectado, o site avisa "Armazenamento não configurado" em vez de gravar em disco temporário e perder dados.

> Trocar o `SESSION_SECRET` ou o token do Upstash só desconecta quem estiver logado. Os grupos e os sorteios continuam intactos.

## Testes

```powershell
npm test
```

São 123 testes automatizados (Vitest), divididos em sete arquivos dentro de `testes/`:

- `sorteio.test.ts`: ninguém tira a si mesmo, o sorteio forma um ciclo único, casais nunca se tiram, sorteios impossíveis são detectados e não há viés estatístico.
- `cripto.test.ts`: só a senha certa abre o resultado, um participante não abre o de outro e nada fica em texto puro.
- `regras.test.ts`: todas as regras de negócio (RN01–RN21), incluindo prazo, bloqueio por tentativas, fluxo de senha esquecida, cadastros simultâneos e a verificação de que o JSON não revela os pares.
- `api.test.ts`: as rotas HTTP com cookies reais, cobrindo cookie adulterado, expirado ou de outro grupo, token de organizador errado, logout e respostas sem vazamentos.
- `senha.test.ts`: "esqueci minha senha" com aprovação do organizador: mesmo amigo antes e depois da troca, recusa, token falso, pedidos repetidos, senha nova nunca guardada em texto, sessões antigas encerradas e contas criadas antes do recurso.
- `valores.test.ts`: faixa de valor do presente (mínimo e máximo em centavos), validação, texto exibido e compatibilidade com grupos antigos que usavam "valor sugerido".
- `armazenamento.test.ts`: o modo Redis da Vercel usando o cliente Upstash real contra um servidor simulado (`upstash-falso.ts`), que executa o script Lua de gravação de verdade (via fengari) e força gravações simultâneas.

Os testes usam uma pasta temporária e nunca mexem em `data/`.

## Como funciona o sigilo

1. Cada participante se cadastra com uma senha que só ele conhece.
2. A senha gera um par de chaves RSA. O JSON guarda a **chave pública** e a **chave privada cifrada com a senha**.
3. No sorteio, o amigo secreto de cada pessoa é cifrado com a chave pública dela. O resultado em texto puro nunca é gravado.
4. Para ver o resultado, a pessoa entra com a senha, que destrava a própria chave privada. Assim só o **seu** amigo é revelado.
5. O cookie de sessão guarda a chave derivada da senha, lacrada com AES-GCM e um segredo do servidor (`SESSION_SECRET`, um valor derivado do token do Upstash ou o arquivo `data/.segredo-sessao`, gerado automaticamente). O cookie também guarda qual senha abriu a sessão: depois de uma troca de senha, sessões antigas deixam de valer.

### Esqueci minha senha (com aprovação do organizador)

1. Além da cópia protegida pela senha, a chave privada de cada pessoa tem uma **cópia de custódia**, cifrada com uma chave derivada do segredo do servidor. Quem se cadastrou antes desse recurso ganha a cópia no próximo login.
2. Em "Esqueci minha senha", a pessoa informa o nome e a senha nova. O servidor usa a cópia de custódia para preparar a chave privada já protegida pela senha nova e guarda só isso e o hash da senha, **nunca a senha em texto**. Nada muda ainda: a senha antiga continua valendo.
3. O organizador vê o pedido no painel e aprova ou recusa. Ao aprovar, a senha nova passa a valer, a pessoa continua vendo **o mesmo amigo secreto** e as sessões abertas com a senha antiga são encerradas.
4. Alarmes: o painel mostra quando cada senha foi trocada, quem tenta entrar com a senha antiga vê que ela foi trocada e o dono da conta vê o aviso se houver um pedido pendente para ela.

> **Troca consciente de segurança:** com a cópia de custódia, quem tiver acesso ao segredo do servidor **e** aos dados do Upstash (na prática, o dono dos painéis da Vercel e do Upstash) conseguiria, com esforço, abrir os resultados. Pelo site, ninguém consegue. Trocar `SESSION_SECRET` ou o token do Upstash invalida as cópias de custódia (e desconecta todo mundo); os sorteios continuam funcionando normalmente com as senhas.

## Regras de negócio

| Regra | Descrição |
| --- | --- |
| RN01–RN03 | O organizador cria o grupo e recebe dois links: um convite (público) e um de organizador (secreto, com o token depois do `#`). |
| RN02 / RN21 | O organizador vê só o status ("já viu o presente?"), nunca os pares. |
| RN04 / RN05 | Cada pessoa se cadastra sozinha. Nomes duplicados não são aceitos (sem diferenciar maiúsculas nem acentos). |
| RN06 | Depois do sorteio ninguém entra nem sai. Para mudar, é preciso reabrir as inscrições, o que cancela o sorteio. |
| RN07 | Mínimo de 3 participantes. |
| RN08 / RN09 | Ninguém tira a si mesmo, e o sorteio forma um único ciclo (A→B→C→…→A). |
| RN10 | Casais cadastrados pelo organizador não se tiram (nos dois sentidos). |
| RN11 / RN12 | O sorteio usa `crypto.randomInt` e o resultado em claro não é guardado. |
| RN16 / RN17 | Nenhuma rota lista pares. Os nomes aparecem sempre em ordem alfabética. |
| RN18 | 5 senhas erradas bloqueiam o acesso por 15 minutos. |
| RN19 | Senha esquecida: a pessoa pede uma nova senha e o organizador aprova. O resultado do sorteio é preservado. Para contas antigas (sem recuperação ativada) depois do sorteio, o amigo é deduzido pelo círculo do sorteio, desde que no máximo mais uma pessoa esteja sem recuperação; senão, o site diz quem precisa entrar no site uma vez. |
| RN20 | A lista de desejos só aparece para quem tirou a pessoa. |
