import { promises as fs } from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import * as rotaEsqueci from "@/app/api/grupos/[id]/esqueci-senha/route";
import * as rotaLogin from "@/app/api/grupos/[id]/login/route";
import * as rotaRevelar from "@/app/api/grupos/[id]/revelar/route";
import * as rotaSenhas from "@/app/api/grupos/[id]/admin/senhas/route";
import { atualizarGrupo, lerGrupo, PASTA_DADOS } from "@/lib/armazenamento";
import {
  adicionarExclusao,
  cadastrar,
  criarNovoGrupo,
  entrar,
  ESPERA_ENTRE_PEDIDOS_MS,
  meusDados,
  painelAdmin,
  pedirNovaSenha,
  reabrir,
  responderPedidoNovaSenha,
  revelarAmigo,
  sortear,
} from "@/lib/regras";
import type { Sessao } from "@/lib/sessao";
import { ErroNegocio } from "@/lib/tipos";

async function esperaErro(promessa: Promise<unknown>, status: number, trecho?: string) {
  const erro = await promessa.then(
    () => null,
    (e) => e,
  );
  expect(erro, "deveria ter dado erro").toBeInstanceOf(ErroNegocio);
  expect(erro.status).toBe(status);
  if (trecho) expect(erro.message).toContain(trecho);
}

/** Grupo com N pessoas; cada uma com a senha "senha-<nome>". */
async function grupoCom(nomes: string[]) {
  const { id, adminToken } = await criarNovoGrupo({
    nome: "Grupo senhas",
    dataTroca: "2099-12-24",
    valorMinimo: "",
    valorMaximo: "",
    prazoCadastro: "",
  });
  const sessoes: Record<string, Sessao> = {};
  for (const nome of nomes) {
    const r = await cadastrar(id, nome, `senha-${nome}`);
    sessoes[nome] = { grupoId: id, participanteId: r.participanteId, chave: r.chave, versaoChave: r.versaoChave };
  }
  const g = await lerGrupo(id);
  const ids = Object.fromEntries(g.participantes.map((p) => [p.nome, p.id]));
  return { id, adminToken, sessoes, ids };
}

/** Faz o pedido "agora" contornar a espera mínima entre pedidos (para testes de repetição). */
async function envelhecerPedido(id: string, participanteId: string) {
  await atualizarGrupo(id, (g) => {
    const p = g.participantes.find((x) => x.id === participanteId)!;
    p.pedidoNovaSenha!.criadoEm = new Date(Date.now() - ESPERA_ENTRE_PEDIDOS_MS - 1000).toISOString();
  });
}

const sessaoDeLogin = (id: string, r: { participanteId: string; chave: string; versaoChave: string }): Sessao => ({
  grupoId: id,
  ...r,
});

describe("esqueci minha senha — depois do sorteio (o caso principal)", () => {
  it("com a aprovação do organizador, a pessoa entra com a senha nova e continua vendo o MESMO amigo", async () => {
    const { id, adminToken, sessoes, ids } = await grupoCom(["Ana", "Bruno", "Carla", "Diego"]);
    await sortear(id, adminToken);
    const antes = await revelarAmigo(id, sessoes.Bruno);

    await pedirNovaSenha(id, "bruno", "nova-do-bruno");
    // Antes da aprovação: nada muda.
    await esperaErro(entrar(id, "Bruno", "nova-do-bruno"), 401);
    await expect(entrar(id, "Bruno", "senha-Bruno")).resolves.toHaveProperty("participanteId");

    const painel = await responderPedidoNovaSenha(id, adminToken, ids.Bruno, true);
    expect(painel.pedidosNovaSenha).toEqual([]);
    expect(painel.participantes.find((p) => p.nome === "Bruno")!.senhaRedefinidaEm).toBeTruthy();

    const login = await entrar(id, "Bruno", "nova-do-bruno");
    const depois = await revelarAmigo(id, sessaoDeLogin(id, login));
    expect(depois).toEqual(antes);
    // Os outros não foram afetados.
    await expect(revelarAmigo(id, sessoes.Ana)).resolves.toHaveProperty("nome");
  });

  it("a senha antiga para de funcionar e avisa que foi trocada (alarme para o dono da conta)", async () => {
    const { id, adminToken, ids } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await sortear(id, adminToken);
    await pedirNovaSenha(id, "Carla", "carla-nova");
    await responderPedidoNovaSenha(id, adminToken, ids.Carla, true);
    await esperaErro(entrar(id, "Carla", "senha-Carla"), 401, "a senha desta pessoa foi trocada em");
  });

  it("sessões abertas com a senha antiga são encerradas depois da troca", async () => {
    const { id, adminToken, sessoes, ids } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await sortear(id, adminToken);
    await pedirNovaSenha(id, "Ana", "ana-nova");
    await responderPedidoNovaSenha(id, adminToken, ids.Ana, true);
    await esperaErro(revelarAmigo(id, sessoes.Ana), 401, "Sua senha foi trocada");
    await esperaErro(meusDados(id, sessoes.Ana), 401);
  });

  it("recusar descarta o pedido e a senha antiga continua valendo", async () => {
    const { id, adminToken, ids } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await sortear(id, adminToken);
    await pedirNovaSenha(id, "Ana", "tentativa-de-espiar");
    const painel = await responderPedidoNovaSenha(id, adminToken, ids.Ana, false);
    expect(painel.pedidosNovaSenha).toEqual([]);
    expect(painel.participantes.find((p) => p.nome === "Ana")!.senhaRedefinidaEm).toBeNull();
    await esperaErro(entrar(id, "Ana", "tentativa-de-espiar"), 401);
    await expect(entrar(id, "Ana", "senha-Ana")).resolves.toHaveProperty("participanteId");
  });
});

describe("proteções contra abuso", () => {
  it("sem aprovação, ninguém consegue espiar: o pedido sozinho não dá acesso a nada", async () => {
    const { id, adminToken, sessoes } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await sortear(id, adminToken);
    await pedirNovaSenha(id, "Bruno", "senha-do-espiao");
    await esperaErro(entrar(id, "Bruno", "senha-do-espiao"), 401);
    // O dono da conta é avisado do pedido pendente.
    const dados = await meusDados(id, sessoes.Bruno);
    expect(dados.eu.pedidoNovaSenhaPendente).toBe(true);
  });

  it("só o organizador aprova (token errado é recusado)", async () => {
    const { id, ids } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await pedirNovaSenha(id, "Ana", "ana-nova");
    for (const t of [null, "", "token-falso"]) {
      await esperaErro(responderPedidoNovaSenha(id, t, ids.Ana, true), 403);
    }
  });

  it("a senha nova nunca é guardada em texto, nem enquanto aguarda", async () => {
    const { id } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await pedirNovaSenha(id, "Ana", "SenhaSuperSecreta123");
    const bruto = await fs.readFile(path.join(PASTA_DADOS, "grupos", `${id}.json`), "utf8");
    expect(bruto).not.toContain("SenhaSuperSecreta123");
  });

  it("o painel lista os pedidos sem expor nada secreto", async () => {
    const { id, adminToken } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await pedirNovaSenha(id, "Carla", "carla-nova");
    const painel = await painelAdmin(id, adminToken);
    expect(painel.pedidosNovaSenha.map((p) => p.nome)).toEqual(["Carla"]);
    expect(Object.keys(painel.pedidosNovaSenha[0]).sort()).toEqual(["criadoEm", "id", "nome"]);
    expect(JSON.stringify(painel)).not.toMatch(/senhaHash|saltSenha|saltChave|chavePrivada|chavePublica/);
  });

  it("valida o pedido: nome inexistente, senha curta e pedidos repetidos em sequência", async () => {
    const { id, ids } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await esperaErro(pedirNovaSenha(id, "Fantasma", "1234"), 404);
    await esperaErro(pedirNovaSenha(id, "Ana", "123"), 400);
    await pedirNovaSenha(id, "Ana", "primeira");
    await esperaErro(pedirNovaSenha(id, "Ana", "segunda"), 429, "Aguarde");
    await envelhecerPedido(id, ids.Ana);
    await expect(pedirNovaSenha(id, "Ana", "segunda")).resolves.toEqual({ ok: true });
  });

  it("aprovar sem pedido pendente dá 404", async () => {
    const { id, adminToken, ids } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await esperaErro(responderPedidoNovaSenha(id, adminToken, ids.Ana, true), 404);
  });
});

describe("contas antigas (criadas antes do recurso, sem cópia de custódia)", () => {
  async function tirarCustodia(id: string) {
    await atualizarGrupo(id, (g) => {
      for (const p of g.participantes) delete p.chavePrivadaServidor;
    });
  }

  it("ganham a cópia de custódia no próximo login", async () => {
    const { id } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await tirarCustodia(id);
    await entrar(id, "Ana", "senha-Ana");
    const g = await lerGrupo(id);
    expect(g.participantes.find((p) => p.nome === "Ana")!.chavePrivadaServidor).toBeTruthy();
    expect(g.participantes.find((p) => p.nome === "Bruno")!.chavePrivadaServidor).toBeUndefined();
  });

  it("antes do sorteio: a troca funciona (gera um par de chaves novo) e o sorteio segue normal", async () => {
    const { id, adminToken, ids } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await tirarCustodia(id);
    await pedirNovaSenha(id, "Bruno", "bruno-novo");
    await responderPedidoNovaSenha(id, adminToken, ids.Bruno, true);
    await sortear(id, adminToken);
    const login = await entrar(id, "Bruno", "bruno-novo");
    await expect(revelarAmigo(id, sessaoDeLogin(id, login))).resolves.toHaveProperty("nome");
  });

  it("depois do sorteio, com os outros ativados: recupera o MESMO amigo (dedução pelo círculo)", async () => {
    const { id, adminToken, sessoes, ids } = await grupoCom(["Ana", "Bruno", "Carla", "Diego", "Elisa"]);
    await sortear(id, adminToken);
    const original = await revelarAmigo(id, sessoes.Carla);
    // Carla é uma conta antiga (sem custódia) e esqueceu a senha; os outros já entraram depois do recurso.
    await atualizarGrupo(id, (g) => {
      delete g.participantes.find((p) => p.nome === "Carla")!.chavePrivadaServidor;
    });
    await pedirNovaSenha(id, "Carla", "carla-nova");
    await responderPedidoNovaSenha(id, adminToken, ids.Carla, true);
    const login = await entrar(id, "Carla", "carla-nova");
    expect(await revelarAmigo(id, sessaoDeLogin(id, login))).toEqual(original);
    // Ninguém mais foi afetado.
    for (const nome of ["Ana", "Bruno", "Diego", "Elisa"]) {
      await expect(revelarAmigo(id, sessoes[nome])).resolves.toHaveProperty("nome");
    }
  });

  it("a dedução acerta sempre: um sorteio de cada tamanho, de 3 a 8 pessoas, com casais, recuperando uma pessoa aleatória", async () => {
    for (let rodada = 0; rodada < 6; rodada++) {
      const n = 3 + (rodada % 6);
      const nomes = Array.from({ length: n }, (_, i) => `P${i}`);
      const { id, adminToken, sessoes, ids } = await grupoCom(nomes);
      if (n >= 4) await adicionarExclusao(id, adminToken, ids.P0, ids.P1);
      await sortear(id, adminToken);
      const alvo = nomes[Math.floor(Math.random() * n)];
      const original = await revelarAmigo(id, sessoes[alvo]);
      await atualizarGrupo(id, (g) => {
        delete g.participantes.find((p) => p.nome === alvo)!.chavePrivadaServidor;
      });
      await pedirNovaSenha(id, alvo, "nova-senha");
      await responderPedidoNovaSenha(id, adminToken, ids[alvo], true);
      const login = await entrar(id, alvo, "nova-senha");
      expect(await revelarAmigo(id, sessaoDeLogin(id, login))).toEqual(original);
    }
  }, 240_000);

  it("com 2+ outras pessoas sem recuperação, diz quem falta e o pedido continua; depois funciona", async () => {
    const { id, adminToken, sessoes, ids } = await grupoCom(["Ana", "Bruno", "Carla", "Diego"]);
    await sortear(id, adminToken);
    const original = await revelarAmigo(id, sessoes.Diego);
    await tirarCustodia(id); // grupo inteiro criado antes do recurso
    await pedirNovaSenha(id, "Diego", "diego-novo");
    await esperaErro(responderPedidoNovaSenha(id, adminToken, ids.Diego, true), 409, "Ana, Bruno, Carla");
    expect((await painelAdmin(id, adminToken)).pedidosNovaSenha.map((p) => p.nome)).toEqual(["Diego"]);
    await esperaErro(entrar(id, "Diego", "diego-novo"), 401); // nada mudou ainda

    await entrar(id, "Ana", "senha-Ana"); // ainda faltam Bruno e Carla (2)
    await esperaErro(responderPedidoNovaSenha(id, adminToken, ids.Diego, true), 409, "Bruno, Carla");
    await entrar(id, "Bruno", "senha-Bruno"); // falta só a Carla (1): já dá para deduzir
    await responderPedidoNovaSenha(id, adminToken, ids.Diego, true);
    const login = await entrar(id, "Diego", "diego-novo");
    expect(await revelarAmigo(id, sessaoDeLogin(id, login))).toEqual(original);
  });

  it("duas pessoas sem recuperação e AS DUAS esqueceram: recupera uma, depois a outra, ambas com o mesmo amigo", async () => {
    const { id, adminToken, sessoes, ids } = await grupoCom(["Ana", "Bruno", "Carla", "Diego", "Elisa"]);
    await sortear(id, adminToken);
    const originalCarla = await revelarAmigo(id, sessoes.Carla);
    const originalDiego = await revelarAmigo(id, sessoes.Diego);
    await atualizarGrupo(id, (g) => {
      for (const p of g.participantes) if (p.nome === "Carla" || p.nome === "Diego") delete p.chavePrivadaServidor;
    });
    await pedirNovaSenha(id, "Carla", "carla-nova");
    await pedirNovaSenha(id, "Diego", "diego-novo");
    await responderPedidoNovaSenha(id, adminToken, ids.Carla, true); // Diego ainda sem recuperação: usa o círculo
    await responderPedidoNovaSenha(id, adminToken, ids.Diego, true); // agora a Carla já tem recuperação
    const carla = await entrar(id, "Carla", "carla-nova");
    const diego = await entrar(id, "Diego", "diego-novo");
    expect(await revelarAmigo(id, sessaoDeLogin(id, carla))).toEqual(originalCarla);
    expect(await revelarAmigo(id, sessaoDeLogin(id, diego))).toEqual(originalDiego);
  });

  it("três pessoas sem recuperação (contando quem esqueceu): não chuta", async () => {
    const { id, adminToken, ids } = await grupoCom(["Ana", "Bruno", "Carla", "Diego", "Elisa"]);
    await sortear(id, adminToken);
    await atualizarGrupo(id, (g) => {
      for (const p of g.participantes) if (["Carla", "Diego", "Elisa"].includes(p.nome)) delete p.chavePrivadaServidor;
    });
    await pedirNovaSenha(id, "Carla", "carla-nova");
    await esperaErro(responderPedidoNovaSenha(id, adminToken, ids.Carla, true), 409, "Diego, Elisa");
  });

  it("dedução com uma segunda pessoa sem recuperação acerta sempre: um sorteio de cada tamanho, de 3 a 9 pessoas, com casais", async () => {
    for (let rodada = 0; rodada < 7; rodada++) {
      const n = 3 + (rodada % 7);
      const nomes = Array.from({ length: n }, (_, i) => `P${i}`);
      const { id, adminToken, sessoes, ids } = await grupoCom(nomes);
      if (n >= 4) await adicionarExclusao(id, adminToken, ids.P0, ids.P1);
      await sortear(id, adminToken);
      const embaralhados = [...nomes].sort(() => Math.random() - 0.5);
      const [alvo, outro] = embaralhados;
      const original = await revelarAmigo(id, sessoes[alvo]);
      await atualizarGrupo(id, (g) => {
        for (const p of g.participantes) if (p.nome === alvo || p.nome === outro) delete p.chavePrivadaServidor;
      });
      await pedirNovaSenha(id, alvo, "nova-senha");
      await responderPedidoNovaSenha(id, adminToken, ids[alvo], true);
      const login = await entrar(id, alvo, "nova-senha");
      expect(await revelarAmigo(id, sessaoDeLogin(id, login))).toEqual(original);
    }
  }, 240_000);

  it("o painel mostra quem ainda não ativou a recuperação", async () => {
    const { id, adminToken } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await tirarCustodia(id);
    await entrar(id, "Bruno", "senha-Bruno");
    const painel = await painelAdmin(id, adminToken);
    const ativos = Object.fromEntries(painel.participantes.map((p) => [p.nome, p.recuperacaoAtiva]));
    expect(ativos).toEqual({ Ana: false, Bruno: true, Carla: false });
  });

  it("pedido feito antes do sorteio e aprovado depois dele também recupera o mesmo amigo", async () => {
    const { id, adminToken, ids } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await tirarCustodia(id);
    await pedirNovaSenha(id, "Ana", "ana-nova"); // gera par novo (não havia resultado)
    await sortear(id, adminToken); // o resultado da Ana é cifrado para o par ANTIGO
    const antigo = await entrar(id, "Ana", "senha-Ana");
    const original = await revelarAmigo(id, sessaoDeLogin(id, antigo));
    await entrar(id, "Bruno", "senha-Bruno");
    await entrar(id, "Carla", "senha-Carla");
    await responderPedidoNovaSenha(id, adminToken, ids.Ana, true);
    const login = await entrar(id, "Ana", "ana-nova");
    expect(await revelarAmigo(id, sessaoDeLogin(id, login))).toEqual(original);
  });

  it("reabrir as inscrições não atrapalha um pedido pendente", async () => {
    const { id, adminToken, ids } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await sortear(id, adminToken);
    await pedirNovaSenha(id, "Carla", "carla-nova");
    await reabrir(id, adminToken);
    await responderPedidoNovaSenha(id, adminToken, ids.Carla, true);
    await sortear(id, adminToken);
    const login = await entrar(id, "Carla", "carla-nova");
    await expect(revelarAmigo(id, sessaoDeLogin(id, login))).resolves.toHaveProperty("nome");
  });
});

describe("pelas rotas HTTP, com cookies reais", () => {
  function req(url: string, corpo: unknown, extra: Record<string, string> = {}) {
    return new NextRequest(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...extra },
      body: JSON.stringify(corpo),
    });
  }
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

  it("pedido → aprovação → login com a senha nova; o cookie antigo deixa de valer", async () => {
    const { id, adminToken, ids } = await grupoCom(["Ana", "Bruno", "Carla"]);
    await sortear(id, adminToken);

    const login = await rotaLogin.POST(req("http://localhost/api", { nome: "Ana", senha: "senha-Ana" }), ctx(id));
    const cookieAntigo = login.headers.getSetCookie()[0].split(";")[0];
    const revelarAntes = await rotaRevelar.POST(
      new NextRequest("http://localhost/api", { method: "POST", headers: { cookie: cookieAntigo } }),
      ctx(id),
    );
    const amigo = (await revelarAntes.json()).nome;

    const pedido = await rotaEsqueci.POST(req("http://localhost/api", { nome: "Ana", novaSenha: "ana-nova" }), ctx(id));
    expect(pedido.status).toBe(201);
    const aprov = await rotaSenhas.POST(
      req("http://localhost/api", { participanteId: ids.Ana, aprovar: true }, { "x-admin-token": adminToken }),
      ctx(id),
    );
    expect(aprov.status).toBe(200);

    const comCookieAntigo = await rotaRevelar.POST(
      new NextRequest("http://localhost/api", { method: "POST", headers: { cookie: cookieAntigo } }),
      ctx(id),
    );
    expect(comCookieAntigo.status).toBe(401);

    const novoLogin = await rotaLogin.POST(req("http://localhost/api", { nome: "Ana", senha: "ana-nova" }), ctx(id));
    expect(novoLogin.status).toBe(200);
    const cookieNovo = novoLogin.headers.getSetCookie()[0].split(";")[0];
    const revelarDepois = await rotaRevelar.POST(
      new NextRequest("http://localhost/api", { method: "POST", headers: { cookie: cookieNovo } }),
      ctx(id),
    );
    expect((await revelarDepois.json()).nome).toBe(amigo);
  });
});
