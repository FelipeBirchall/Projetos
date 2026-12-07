import { atualizarGrupo, criarGrupo, lerGrupo } from "./armazenamento";
import {
  cifrarPara,
  credenciaisDeSenha,
  criarCredenciais,
  decifrarCom,
  derivarChave,
  hashToken,
  iguaisSemVazarTempo,
  novoId,
  novoToken,
  reembrulharChavePrivada,
  senhaConfere,
} from "./cripto";
import { chaveCustodia, type Sessao } from "./sessao";
import { sortearCiclo } from "./sorteio";
import { ErroNegocio, type Grupo, type Participante, type PedidoNovaSenha } from "./tipos";

export const MIN_PARTICIPANTES = 3;
export const MAX_PARTICIPANTES = 100;
export const MAX_TENTATIVAS = 5;
export const BLOQUEIO_MINUTOS = 15;
export const MAX_ITENS_LISTA = 15;
export const MAX_TAMANHO_ITEM = 200;

const DATA = /^\d{4}-\d{2}-\d{2}$/;

export function normalizarNome(nome: string) {
  return nome
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function hoje() {
  return new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD no fuso do servidor
}

function prazoEncerrado(g: Grupo) {
  return !!g.prazoCadastro && hoje() > g.prazoCadastro;
}

const porNome = (a: { nome: string }, b: { nome: string }) => a.nome.localeCompare(b.nome, "pt-BR");

// ---------------------------------------------------------------- grupo

export const VALOR_MAXIMO_PERMITIDO = 100_000; // R$ 100 mil: trava contra digitação errada

/**
 * Converte o valor digitado em centavos. Aceita número ou texto como "50", "50,90",
 * "R$ 1.000,00". Vazio = sem limite (null).
 */
export function paraCentavos(valor: unknown, rotulo: string): number | null {
  if (valor === null || valor === undefined) return null;
  let n: number;
  if (typeof valor === "number") {
    n = valor;
  } else if (typeof valor === "string") {
    let t = valor.replace(/R\$/i, "").replace(/\s/g, "");
    if (!t) return null;
    if (t.includes(",")) t = t.replace(/\./g, "").replace(",", "."); // "1.000,50" → "1000.50"
    else if (/^-?\d{1,3}(\.\d{3})+$/.test(t)) t = t.replace(/\./g, ""); // "1.000" → mil reais
    n = /^-?\d+(\.\d{1,2})?$/.test(t) ? Number(t) : NaN;
  } else {
    n = NaN;
  }
  if (!Number.isFinite(n)) throw new ErroNegocio(400, `${rotulo} inválido. Use só números, como 50 ou 49,90.`);
  if (n < 0) throw new ErroNegocio(400, `${rotulo} não pode ser negativo.`);
  if (n > VALOR_MAXIMO_PERMITIDO) throw new ErroNegocio(400, `${rotulo} está alto demais.`);
  return Math.round(n * 100);
}

export async function criarNovoGrupo(dados: {
  nome: string;
  dataTroca: string;
  valorMinimo: unknown;
  valorMaximo: unknown;
  prazoCadastro: string;
}) {
  if (dados.nome.length < 2 || dados.nome.length > 60) {
    throw new ErroNegocio(400, "O nome do grupo deve ter entre 2 e 60 caracteres.");
  }
  if (!DATA.test(dados.dataTroca)) throw new ErroNegocio(400, "Informe a data da troca de presentes.");
  if (dados.prazoCadastro && !DATA.test(dados.prazoCadastro)) {
    throw new ErroNegocio(400, "Data limite de cadastro inválida.");
  }
  if (dados.prazoCadastro && dados.prazoCadastro > dados.dataTroca) {
    throw new ErroNegocio(400, "O prazo de cadastro precisa ser antes da data da troca.");
  }
  const valorMinimo = paraCentavos(dados.valorMinimo, "Valor mínimo");
  const valorMaximo = paraCentavos(dados.valorMaximo, "Valor máximo");
  if (valorMinimo !== null && valorMaximo !== null && valorMinimo > valorMaximo) {
    throw new ErroNegocio(400, "O valor mínimo não pode ser maior que o valor máximo.");
  }

  const adminToken = novoToken();
  const grupo: Grupo = {
    id: novoId(),
    nome: dados.nome,
    dataTroca: dados.dataTroca,
    valorMinimo,
    valorMaximo,
    prazoCadastro: dados.prazoCadastro || null,
    criadoEm: new Date().toISOString(),
    adminTokenHash: hashToken(adminToken), // RN03 — só guardamos o hash do link do organizador
    status: "aberto",
    sorteadoEm: null,
    participantes: [],
    exclusoes: [],
  };
  await criarGrupo(grupo);
  return { id: grupo.id, adminToken };
}

/** Só informações públicas. Nomes em ordem alfabética (RN17). */
export function infoPublica(g: Grupo) {
  return {
    id: g.id,
    nome: g.nome,
    dataTroca: g.dataTroca,
    valorMinimo: g.valorMinimo ?? null,
    valorMaximo: g.valorMaximo ?? null,
    valorSugerido: g.valorSugerido ?? "", // grupos antigos
    prazoCadastro: g.prazoCadastro,
    status: g.status,
    cadastroAberto: g.status === "aberto" && !prazoEncerrado(g),
    participantes: g.participantes.map((p) => ({ nome: p.nome })).sort(porNome),
  };
}

export async function obterInfoPublica(id: string) {
  return infoPublica(await lerGrupo(id));
}

// ---------------------------------------------------------------- participante

function validarSenha(senha: string) {
  if (senha.length < 4 || senha.length > 100) {
    throw new ErroNegocio(400, "A senha precisa ter pelo menos 4 caracteres.");
  }
}

/** RN04–RN07 — cadastro feito pela própria pessoa, com senha que só ela conhece. */
export async function cadastrar(grupoId: string, nome: string, senha: string) {
  nome = nome.replace(/\s+/g, " ");
  if (nome.length < 2 || nome.length > 40) {
    throw new ErroNegocio(400, "O nome deve ter entre 2 e 40 caracteres.");
  }
  validarSenha(senha);

  // As chaves são geradas fora da fila (é a parte lenta).
  const credenciais = await criarCredenciais(senha);

  return atualizarGrupo(grupoId, (g) => {
    if (g.status !== "aberto") throw new ErroNegocio(409, "O sorteio já foi feito. Fale com o organizador.");
    if (prazoEncerrado(g)) throw new ErroNegocio(409, "O prazo de cadastro terminou.");
    if (g.participantes.length >= MAX_PARTICIPANTES) throw new ErroNegocio(409, "O grupo está cheio.");
    const chaveNome = normalizarNome(nome);
    if (g.participantes.some((p) => normalizarNome(p.nome) === chaveNome)) {
      throw new ErroNegocio(409, "Já existe alguém com esse nome no grupo. Use um sobrenome ou apelido.");
    }
    const participante: Participante = {
      id: novoId(),
      nome,
      criadoEm: new Date().toISOString(),
      senhaHash: credenciais.senhaHash,
      saltSenha: credenciais.saltSenha,
      saltChave: credenciais.saltChave,
      chavePublica: credenciais.chavePublica,
      chavePrivadaCifrada: credenciais.chavePrivadaCifrada,
      amigoCifrado: null,
      visualizou: false,
      listaDesejos: [],
      tentativasFalhas: 0,
      bloqueadoAte: null,
      chavePrivadaServidor: reembrulharChavePrivada(credenciais.chavePrivadaCifrada, credenciais.chave, chaveCustodia()),
      senhaRedefinidaEm: null,
      pedidoNovaSenha: null,
    };
    g.participantes.push(participante);
    return { participanteId: participante.id, chave: credenciais.chave, versaoChave: credenciais.saltChave };
  });
}

/** RN15 / RN18 — login com limite de tentativas. */
export async function entrar(grupoId: string, nome: string, senha: string) {
  const resultado = await atualizarGrupo(grupoId, async (g) => {
    const p = g.participantes.find((x) => normalizarNome(x.nome) === normalizarNome(nome));
    if (!p) return { erro: new ErroNegocio(401, "Nome ou senha inválidos.") };

    if (p.bloqueadoAte && new Date(p.bloqueadoAte).getTime() > Date.now()) {
      const minutos = Math.ceil((new Date(p.bloqueadoAte).getTime() - Date.now()) / 60000);
      return { erro: new ErroNegocio(429, `Muitas tentativas erradas. Tente de novo em ${minutos} min.`) };
    }

    if (!(await senhaConfere(p, senha))) {
      p.tentativasFalhas += 1;
      if (p.tentativasFalhas >= MAX_TENTATIVAS) {
        p.tentativasFalhas = 0;
        p.bloqueadoAte = new Date(Date.now() + BLOQUEIO_MINUTOS * 60000).toISOString();
        return {
          erro: new ErroNegocio(429, `Muitas tentativas erradas. Acesso bloqueado por ${BLOQUEIO_MINUTOS} min.`),
        };
      }
      const restam = MAX_TENTATIVAS - p.tentativasFalhas;
      // Alarme: se a senha foi trocada por um "esqueci minha senha", o dono da conta fica sabendo.
      const aviso = p.senhaRedefinidaEm
        ? ` Atenção: a senha desta pessoa foi trocada em ${dataHora(p.senhaRedefinidaEm)}. Se não foi você, fale com o organizador.`
        : "";
      return { erro: new ErroNegocio(401, `Nome ou senha inválidos. Restam ${restam} tentativa(s).${aviso}`) };
    }

    p.tentativasFalhas = 0;
    p.bloqueadoAte = null;
    const chave = await derivarChave(p, senha);
    garantirCustodia(p, chave);
    return { participanteId: p.id, chave, versaoChave: p.saltChave };
  });
  // O erro é lançado só depois de gravar o contador de tentativas.
  if ("erro" in resultado && resultado.erro) throw resultado.erro;
  return resultado as { participanteId: string; chave: string; versaoChave: string };
}

function dataHora(iso: string) {
  return new Date(iso).toLocaleString("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Quem se cadastrou antes do "esqueci minha senha" ainda não tem a cópia de custódia:
 * ela é criada no próximo login (ou ao abrir o presente), quando temos a chave da senha.
 */
function garantirCustodia(p: Participante, chave: string) {
  if (p.chavePrivadaServidor) return;
  try {
    p.chavePrivadaServidor = reembrulharChavePrivada(p.chavePrivadaCifrada, chave, chaveCustodia());
  } catch {
    /* chave inválida: não cria a cópia */
  }
}

function participanteDaSessao(g: Grupo, s: Sessao | null) {
  const p = s && g.participantes.find((x) => x.id === s.participanteId);
  if (!p) throw new ErroNegocio(401, "Sua sessão expirou. Entre novamente.");
  // Sessão aberta com uma senha que já foi trocada: não vale mais.
  if (s.versaoChave && s.versaoChave !== p.saltChave) {
    throw new ErroNegocio(401, "Sua senha foi trocada. Entre novamente com a senha nova.");
  }
  return p;
}

export async function meusDados(grupoId: string, s: Sessao | null) {
  const g = await lerGrupo(grupoId);
  const p = participanteDaSessao(g, s);
  return {
    grupo: infoPublica(g),
    eu: {
      nome: p.nome,
      listaDesejos: p.listaDesejos,
      visualizou: p.visualizou,
      // Alarme para o dono da conta: alguém pediu para trocar a senha dele.
      pedidoNovaSenhaPendente: !!p.pedidoNovaSenha,
    },
  };
}

/** RN15 / RN16 / RN20 — devolve só o amigo de quem está logado e a lista DELE. */
export async function revelarAmigo(grupoId: string, s: Sessao | null) {
  return atualizarGrupo(grupoId, (g) => {
    const p = participanteDaSessao(g, s);
    if (g.status !== "sorteado" || !p.amigoCifrado) {
      throw new ErroNegocio(409, "O sorteio ainda não aconteceu.");
    }
    let amigoId: string;
    try {
      amigoId = decifrarCom(p, s!.chave, p.amigoCifrado);
    } catch {
      throw new ErroNegocio(401, "Sua sessão expirou. Entre novamente.");
    }
    const amigo = g.participantes.find((x) => x.id === amigoId);
    if (!amigo) throw new ErroNegocio(500, "Resultado inválido. Peça ao organizador para refazer o sorteio.");
    p.visualizou = true;
    garantirCustodia(p, s!.chave);
    return { nome: amigo.nome, listaDesejos: amigo.listaDesejos };
  });
}

export async function salvarLista(grupoId: string, s: Sessao | null, itens: unknown) {
  if (!Array.isArray(itens)) throw new ErroNegocio(400, "Lista inválida.");
  const limpos = itens
    .filter((i): i is string => typeof i === "string")
    .map((i) => i.trim())
    .filter(Boolean);
  if (limpos.length > MAX_ITENS_LISTA) {
    throw new ErroNegocio(400, `A lista pode ter no máximo ${MAX_ITENS_LISTA} itens.`);
  }
  if (limpos.some((i) => i.length > MAX_TAMANHO_ITEM)) {
    throw new ErroNegocio(400, `Cada item pode ter no máximo ${MAX_TAMANHO_ITEM} caracteres.`);
  }
  return atualizarGrupo(grupoId, (g) => {
    const p = participanteDaSessao(g, s);
    p.listaDesejos = limpos;
    return { listaDesejos: limpos };
  });
}

// ---------------------------------------------------------------- organizador

function exigirAdmin(g: Grupo, token: string | null) {
  if (!token || !iguaisSemVazarTempo(hashToken(token), g.adminTokenHash)) {
    throw new ErroNegocio(403, "Link de organizador inválido.");
  }
}

/** RN02 / RN21 — o organizador vê status, nunca os pares. */
function visaoAdmin(g: Grupo) {
  return {
    grupo: infoPublica(g),
    sorteadoEm: g.sorteadoEm,
    participantes: g.participantes
      .map((p) => ({
        id: p.id,
        nome: p.nome,
        criadoEm: p.criadoEm,
        visualizou: p.visualizou,
        senhaRedefinidaEm: p.senhaRedefinidaEm ?? null,
        // Já entrou no site depois do "esqueci minha senha" existir (tem cópia de custódia)?
        recuperacaoAtiva: !!p.chavePrivadaServidor,
      }))
      .sort(porNome),
    exclusoes: g.exclusoes,
    pedidosNovaSenha: g.participantes
      .filter((p) => p.pedidoNovaSenha)
      .map((p) => ({ id: p.id, nome: p.nome, criadoEm: p.pedidoNovaSenha!.criadoEm }))
      .sort((a, b) => a.criadoEm.localeCompare(b.criadoEm)),
  };
}

export async function painelAdmin(grupoId: string, token: string | null) {
  const g = await lerGrupo(grupoId);
  exigirAdmin(g, token);
  return visaoAdmin(g);
}

function exigirAberto(g: Grupo, acao: string) {
  if (g.status !== "aberto") {
    throw new ErroNegocio(409, `Para ${acao}, reabra as inscrições (isso cancela o sorteio atual).`);
  }
}

export async function adicionarExclusao(grupoId: string, token: string | null, a: string, b: string) {
  return atualizarGrupo(grupoId, (g) => {
    exigirAdmin(g, token);
    exigirAberto(g, "alterar os casais");
    if (a === b) throw new ErroNegocio(400, "Escolha duas pessoas diferentes.");
    const ids = new Set(g.participantes.map((p) => p.id));
    if (!ids.has(a) || !ids.has(b)) throw new ErroNegocio(400, "Participante não encontrado.");
    if (g.exclusoes.some(([x, y]) => (x === a && y === b) || (x === b && y === a))) {
      throw new ErroNegocio(409, "Esse par já está cadastrado.");
    }
    g.exclusoes.push([a, b]);
    return visaoAdmin(g);
  });
}

export async function removerExclusao(grupoId: string, token: string | null, a: string, b: string) {
  return atualizarGrupo(grupoId, (g) => {
    exigirAdmin(g, token);
    exigirAberto(g, "alterar os casais");
    g.exclusoes = g.exclusoes.filter(([x, y]) => !((x === a && y === b) || (x === b && y === a)));
    return visaoAdmin(g);
  });
}

export async function removerParticipante(grupoId: string, token: string | null, participanteId: string) {
  return atualizarGrupo(grupoId, (g) => {
    exigirAdmin(g, token);
    exigirAberto(g, "remover alguém"); // RN06
    if (!g.participantes.some((p) => p.id === participanteId)) {
      throw new ErroNegocio(404, "Participante não encontrado.");
    }
    g.participantes = g.participantes.filter((p) => p.id !== participanteId);
    g.exclusoes = g.exclusoes.filter(([x, y]) => x !== participanteId && y !== participanteId);
    return visaoAdmin(g);
  });
}

/** RN08–RN12 / RN14 — sorteia (ou refaz) e grava somente resultados cifrados. */
export async function sortear(grupoId: string, token: string | null) {
  return atualizarGrupo(grupoId, (g) => {
    exigirAdmin(g, token);
    if (g.participantes.length < MIN_PARTICIPANTES) {
      throw new ErroNegocio(409, `São necessários pelo menos ${MIN_PARTICIPANTES} participantes.`);
    }
    let ciclo: Map<string, string> | null = sortearCiclo(
      g.participantes.map((p) => p.id),
      g.exclusoes,
    );
    if (!ciclo) {
      throw new ErroNegocio(
        409,
        "Não existe sorteio possível com essas restrições de casais. Remova algum par ou chame mais gente.",
      );
    }
    for (const p of g.participantes) {
      p.amigoCifrado = cifrarPara(p.chavePublica, ciclo.get(p.id)!);
      p.visualizou = false;
    }
    ciclo.clear();
    ciclo = null; // RN12 — o resultado em claro não fica guardado em lugar nenhum
    g.status = "sorteado";
    g.sorteadoEm = new Date().toISOString();
    return visaoAdmin(g);
  });
}

/** RN06 — cancela o sorteio para permitir mudanças na lista. */
export async function reabrir(grupoId: string, token: string | null) {
  return atualizarGrupo(grupoId, (g) => {
    exigirAdmin(g, token);
    for (const p of g.participantes) {
      p.amigoCifrado = null;
      p.visualizou = false;
    }
    g.status = "aberto";
    g.sorteadoEm = null;
    // Se o prazo já passou, reabrir também libera novos cadastros (ex.: quem esqueceu a senha).
    if (prazoEncerrado(g)) g.prazoCadastro = null;
    return visaoAdmin(g);
  });
}

// ---------------------------------------------------------------- esqueci minha senha

/** Tempo mínimo entre dois pedidos de nova senha para a mesma pessoa. */
export const ESPERA_ENTRE_PEDIDOS_MS = 30_000;

/**
 * "Esqueci minha senha": a pessoa informa o nome e a senha nova. Nada muda até o organizador
 * aprovar — a senha antiga continua valendo. A senha nova não é guardada: guardamos só o hash
 * e a chave privada já cifrada com ela, prontos para entrar em vigor na aprovação.
 */
export async function pedirNovaSenha(grupoId: string, nome: string, novaSenha: string) {
  validarSenha(novaSenha);
  const g0 = await lerGrupo(grupoId);
  const p0 = g0.participantes.find((x) => normalizarNome(x.nome) === normalizarNome(nome));
  if (!p0) throw new ErroNegocio(404, "Não encontramos ninguém com esse nome no grupo.");

  // Gera as credenciais fora da fila (é a parte lenta). Sem cópia de custódia, precisa de um par novo.
  const cred: Awaited<ReturnType<typeof credenciaisDeSenha>> & { chavePublica?: string; chavePrivadaCifrada?: string } =
    p0.chavePrivadaServidor ? await credenciaisDeSenha(novaSenha) : await criarCredenciais(novaSenha);

  return atualizarGrupo(grupoId, (g) => {
    const p = g.participantes.find((x) => x.id === p0.id);
    if (!p) throw new ErroNegocio(404, "Não encontramos ninguém com esse nome no grupo.");
    if (p.pedidoNovaSenha && Date.now() - Date.parse(p.pedidoNovaSenha.criadoEm) < ESPERA_ENTRE_PEDIDOS_MS) {
      throw new ErroNegocio(429, "Já existe um pedido recente para essa pessoa. Aguarde o organizador aprovar.");
    }
    const base = {
      criadoEm: new Date().toISOString(),
      saltSenha: cred.saltSenha,
      senhaHash: cred.senhaHash,
      saltChave: cred.saltChave,
    };
    let pedido: PedidoNovaSenha;
    if (p.chavePrivadaServidor) {
      // Caminho normal: mesma chave privada, só que agora protegida pela senha nova.
      let chavePrivadaCifrada: string;
      try {
        chavePrivadaCifrada = reembrulharChavePrivada(p.chavePrivadaServidor, chaveCustodia(), cred.chave);
      } catch {
        throw new ErroNegocio(500, "Não foi possível recuperar esta conta. Fale com o organizador.");
      }
      pedido = { ...base, chavePrivadaCifrada };
    } else {
      // Conta antiga, sem cópia de custódia: gera um par de chaves novo. Se o sorteio já aconteceu,
      // o amigo dela é deduzido na aprovação (veja deduzirAmigo).
      if (!cred.chavePublica || !cred.chavePrivadaCifrada) throw new ErroNegocio(503, "Tente de novo em instantes.");
      pedido = {
        ...base,
        chavePrivadaCifrada: cred.chavePrivadaCifrada,
        chavePublica: cred.chavePublica,
        chavePrivadaServidor: reembrulharChavePrivada(cred.chavePrivadaCifrada, cred.chave, chaveCustodia()),
      };
    }
    p.pedidoNovaSenha = pedido;
    return { ok: true };
  });
}

/**
 * Recupera quem uma pessoa tirou sem a chave dela, usando as cópias de custódia dos OUTROS
 * participantes (só em memória: nada é gravado nem mostrado).
 *
 * O sorteio é um círculo único em que cada pessoa é tirada por exatamente uma outra:
 * - Se todos os outros têm a recuperação ativa, sobra exatamente um nome: é o amigo dela.
 * - Se mais UMA pessoa não tem (Y), sobram dois nomes. Seguindo o círculo a partir de cada um,
 *   um dos caminhos termina na própria pessoa e fecharia um "círculo menor" — o que o sorteio
 *   nunca gera. O outro caminho termina em Y: esse é o amigo dela.
 * - Com duas ou mais pessoas além dela sem recuperação, há mais de uma resposta possível:
 *   o site não chuta e pede que elas entrem no site uma vez.
 */
function deduzirAmigo(g: Grupo, alvo: Participante): string {
  const outros = g.participantes.filter((q) => q.id !== alvo.id);
  const semRecuperacao = outros.filter((q) => !q.chavePrivadaServidor || !q.amigoCifrado);
  if (semRecuperacao.length > 1) {
    throw new ErroNegocio(
      409,
      `Para recuperar a conta de ${alvo.nome} sem refazer o sorteio, no máximo mais uma pessoa pode estar sem a recuperação de senha ativada. Ainda não ativaram: ${semRecuperacao.map((q) => q.nome).join(", ")}. Peça para pelo menos ${semRecuperacao.length - 1} delas entrar(em) no site uma vez com a senha. Depois disso, aprove de novo (o pedido continua aqui).`,
    );
  }

  const falha = () => new ErroNegocio(500, "Não foi possível recuperar o resultado. Será preciso refazer o sorteio.");
  const custodia = chaveCustodia();
  const tirouQuem = new Map<string, string>(); // quem dá → quem recebe (só dos que têm recuperação)
  try {
    for (const q of outros) {
      if (!q.chavePrivadaServidor || !q.amigoCifrado) continue;
      tirouQuem.set(q.id, decifrarCom({ ...q, chavePrivadaCifrada: q.chavePrivadaServidor }, custodia, q.amigoCifrado));
    }
  } catch {
    throw falha();
  }
  const recebidos = new Set(tirouQuem.values());
  if (recebidos.size !== tirouQuem.size) throw falha();
  const naoTirados = g.participantes.map((q) => q.id).filter((idq) => !recebidos.has(idq));

  if (semRecuperacao.length === 0) {
    if (naoTirados.length !== 1 || naoTirados[0] === alvo.id) throw falha();
    return naoTirados[0];
  }

  // Mais uma pessoa (Y) sem recuperação: escolhe o candidato cujo caminho no círculo termina em Y.
  const y = semRecuperacao[0];
  if (naoTirados.length !== 2) throw falha();
  const fimDoCaminho = (inicio: string) => {
    let atual = inicio;
    for (let i = 0; i <= g.participantes.length; i++) {
      const proximo = tirouQuem.get(atual);
      if (!proximo) return atual; // chegou em quem não tem resultado conhecido (alvo ou Y)
      atual = proximo;
    }
    return null;
  };
  const candidatos = naoTirados.filter((r) => r !== alvo.id && fimDoCaminho(r) === y.id);
  if (candidatos.length !== 1) throw falha();
  return candidatos[0];
}

/** O organizador aprova (a senha nova passa a valer) ou recusa (o pedido é descartado). */
export async function responderPedidoNovaSenha(
  grupoId: string,
  token: string | null,
  participanteId: string,
  aprovar: boolean,
) {
  return atualizarGrupo(grupoId, (g) => {
    exigirAdmin(g, token);
    const p = g.participantes.find((x) => x.id === participanteId);
    if (!p) throw new ErroNegocio(404, "Participante não encontrado.");
    const pedido = p.pedidoNovaSenha;
    if (!pedido) throw new ErroNegocio(404, "Não há pedido de nova senha para essa pessoa.");

    if (aprovar) {
      // Par de chaves novo depois do sorteio (conta antiga): o resultado foi cifrado para o par antigo.
      // Deduzimos o amigo e o ciframos de novo para o par novo. Se não der, o erro mantém o pedido.
      let novoAmigoCifrado: string | null = null;
      if (pedido.chavePublica && p.amigoCifrado) {
        novoAmigoCifrado = cifrarPara(pedido.chavePublica, deduzirAmigo(g, p));
      }
      p.senhaHash = pedido.senhaHash;
      p.saltSenha = pedido.saltSenha;
      p.saltChave = pedido.saltChave;
      p.chavePrivadaCifrada = pedido.chavePrivadaCifrada;
      if (pedido.chavePublica) {
        p.chavePublica = pedido.chavePublica;
        p.chavePrivadaServidor = pedido.chavePrivadaServidor;
      }
      if (novoAmigoCifrado) p.amigoCifrado = novoAmigoCifrado;
      p.tentativasFalhas = 0;
      p.bloqueadoAte = null;
      p.senhaRedefinidaEm = new Date().toISOString();
    }
    p.pedidoNovaSenha = null;
    return visaoAdmin(g);
  });
}
